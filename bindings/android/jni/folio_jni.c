#include <jni.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "folio.h"

#define FOLIO_JNI_DEFAULT_CHUNK 65536u

static void write_status(JNIEnv *env, jintArray status_out, int32_t code) {
    if (status_out != NULL) {
        jint v = (jint)code;
        (*env)->SetIntArrayRegion(env, status_out, 0, 1, &v);
    }
}

static void throw_java_exception(JNIEnv *env, const char *cls_name, const char *msg) {
    if ((*env)->ExceptionCheck(env)) {
        return;
    }
    jclass cls = (*env)->FindClass(env, cls_name);
    if (cls != NULL) {
        (*env)->ThrowNew(env, cls, msg != NULL ? msg : "Folio native error");
        (*env)->DeleteLocalRef(env, cls);
    }
}

/* Check Blood runtime trap immediately on the calling thread (Spec 004). */
static bool check_blood_trap(JNIEnv *env) {
    int32_t code = blood_last_trap_code();
    if (code == 0) {
        return false;
    }
    const char *msg = blood_last_trap_msg();
    char buf[512];
    snprintf(buf, sizeof(buf), "Folio Blood runtime trap (code=%d): %s",
             code, (msg != NULL && msg[0] != '\0') ? msg : "unknown trap");
    throw_java_exception(env, "java/lang/IllegalStateException", buf);
    return true;
}

/* Copy a Java byte[] into an owned C heap buffer (disjoint from any output buffer).
 * Returns false if allocation or JNI copy fails (exception thrown). */
static bool copy_jbytes_in(JNIEnv *env, jbyteArray arr, uint8_t **out_ptr, size_t *out_len) {
    *out_ptr = NULL;
    *out_len = 0;
    if (arr == NULL) {
        return true;
    }
    jsize n = (*env)->GetArrayLength(env, arr);
    if (n <= 0) {
        return true;
    }
    uint8_t *buf = (uint8_t *)malloc((size_t)n);
    if (buf == NULL) {
        throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI input alloc failed");
        return false;
    }
    (*env)->GetByteArrayRegion(env, arr, 0, n, (jbyte *)buf);
    if ((*env)->ExceptionCheck(env)) {
        free(buf);
        return false;
    }
    *out_ptr = buf;
    *out_len = (size_t)n;
    return true;
}

static jbyteArray make_jbytes_out(JNIEnv *env, const uint8_t *data, size_t len) {
    if (len > (size_t)INT32_MAX) {
        throw_java_exception(env, "java/lang/IllegalStateException", "Folio output exceeds Java array size");
        return NULL;
    }
    jbyteArray arr = (*env)->NewByteArray(env, (jsize)len);
    if (arr == NULL) {
        return NULL;
    }
    if (len > 0 && data != NULL) {
        (*env)->SetByteArrayRegion(env, arr, 0, (jsize)len, (const jbyte *)data);
    }
    return arr;
}

typedef int32_t (*folio_chunk_fn)(
    folio_handle_t handle,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

static jbyteArray jni_read_chunk(
    JNIEnv *env,
    folio_chunk_fn reader,
    jlong handle,
    jlong offset,
    jint max_len,
    jlongArray meta_out,
    jintArray status_out
) {
    if (offset < 0 || max_len < 0) {
        write_status(env, status_out, FOLIO_ERR_INVALID_ARG);
        return NULL;
    }
    size_t cap = (size_t)max_len;
    uint8_t *buf = NULL;
    if (cap > 0) {
        buf = (uint8_t *)malloc(cap);
        if (buf == NULL) {
            throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI chunk alloc failed");
            return NULL;
        }
    }

    uint64_t written = 0;
    uint64_t total = 0;
    int32_t rc = reader((folio_handle_t)handle, (uint64_t)offset, buf, cap, &written, &total);
    if (check_blood_trap(env)) {
        free(buf);
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return NULL;
    }
    write_status(env, status_out, rc);

    if (meta_out != NULL && (*env)->GetArrayLength(env, meta_out) >= 2) {
        jlong meta[2] = { (jlong)written, (jlong)total };
        (*env)->SetLongArrayRegion(env, meta_out, 0, 2, meta);
    }

    if (rc != FOLIO_OK && rc != FOLIO_ERR_BUFFER_TOO_SMALL) {
        free(buf);
        return NULL;
    }

    jbyteArray out = make_jbytes_out(env, buf, (size_t)written);
    free(buf);
    return out;
}

static jbyteArray jni_read_all(
    JNIEnv *env,
    folio_chunk_fn reader,
    jlong handle,
    jint chunk_size,
    jintArray status_out
) {
    size_t step = (chunk_size > 0) ? (size_t)chunk_size : FOLIO_JNI_DEFAULT_CHUNK;
    uint8_t *scratch = (uint8_t *)malloc(step);
    if (scratch == NULL) {
        throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI scratch alloc failed");
        return NULL;
    }

    uint8_t *acc = NULL;
    size_t acc_cap = 0;
    uint64_t offset = 0;

    for (;;) {
        uint64_t written = 0;
        uint64_t total = 0;
        int32_t rc = reader((folio_handle_t)handle, offset, scratch, step, &written, &total);
        if (check_blood_trap(env)) {
            free(scratch);
            free(acc);
            write_status(env, status_out, FOLIO_ERR_INTERNAL);
            return NULL;
        }
        if (rc != FOLIO_OK && rc != FOLIO_ERR_BUFFER_TOO_SMALL) {
            free(scratch);
            free(acc);
            write_status(env, status_out, rc);
            return NULL;
        }

        if (total > (uint64_t)INT32_MAX) {
            free(scratch);
            free(acc);
            write_status(env, status_out, FOLIO_ERR_INTERNAL);
            throw_java_exception(env, "java/lang/IllegalStateException", "Folio payload exceeds 2 GiB");
            return NULL;
        }

        if (acc == NULL) {
            acc_cap = (size_t)total;
            if (acc_cap > 0) {
                acc = (uint8_t *)malloc(acc_cap);
                if (acc == NULL) {
                    free(scratch);
                    throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI acc alloc failed");
                    return NULL;
                }
            }
        } else if ((size_t)total > acc_cap) {
            uint8_t *grown = (uint8_t *)realloc(acc, (size_t)total);
            if (grown == NULL) {
                free(scratch);
                free(acc);
                throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI acc realloc failed");
                return NULL;
            }
            acc = grown;
            acc_cap = (size_t)total;
        }

        if (written > 0) {
            if (offset + written > (uint64_t)acc_cap) {
                free(scratch);
                free(acc);
                write_status(env, status_out, FOLIO_ERR_INTERNAL);
                return NULL;
            }
            memcpy(acc + offset, scratch, (size_t)written);
            offset += written;
        }

        if (rc == FOLIO_OK) {
            write_status(env, status_out, FOLIO_OK);
            jbyteArray out = make_jbytes_out(env, acc, (size_t)offset);
            free(scratch);
            free(acc);
            return out;
        }

        if (written == 0) {
            free(scratch);
            free(acc);
            write_status(env, status_out, FOLIO_ERR_INTERNAL);
            return NULL;
        }
    }
}

JNIEXPORT jlong JNICALL Java_dev_yee94_folio_FolioNative_plannerOpen(JNIEnv *env, jclass cls, jbyteArray json, jintArray status) {
    (void)cls;
    uint64_t caps = folio_capabilities();
    if (check_blood_trap(env)) return 0;
    if (!(caps & FOLIO_CAP_PLANNER)) { write_status(env, status, FOLIO_ERR_UNSUPPORTED); return 0; }
    uint8_t *buf; size_t len; uint64_t handle = 0;
    if (!copy_jbytes_in(env, json, &buf, &len)) return 0;
    int32_t rc = folio_planner_open(buf, len, &handle);
    free(buf);
    if (check_blood_trap(env)) return 0;
    write_status(env, status, rc);
    return (jlong)handle;
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_plannerCommand(JNIEnv *env, jclass cls, jlong h, jbyteArray json, jintArray status) {
    (void)cls;
    uint8_t *buf; size_t len; uint64_t total = 0;
    if (!copy_jbytes_in(env, json, &buf, &len)) return NULL;
    int32_t rc = folio_planner_submit((uint64_t)h, buf, len, &total);
    free(buf);
    if (check_blood_trap(env)) return NULL;
    write_status(env, status, rc);
    if (rc != FOLIO_OK) return NULL;
    if (!total) return make_jbytes_out(env, NULL, 0);
    return jni_read_all(env, folio_planner_read, h, 0, status);
}

JNIEXPORT jint JNICALL Java_dev_yee94_folio_FolioNative_plannerClose(JNIEnv *env, jclass cls, jlong h) {
    (void)cls;
    int32_t rc = folio_planner_close((uint64_t)h);
    return check_blood_trap(env) ? FOLIO_ERR_INTERNAL : rc;
}

JNIEXPORT jint JNICALL Java_dev_yee94_folio_FolioNative_abiMajor(JNIEnv *env, jclass cls) {
    (void)cls;
    uint32_t v = folio_abi_major();
    if (check_blood_trap(env)) {
        return 0;
    }
    return (jint)v;
}

JNIEXPORT jint JNICALL Java_dev_yee94_folio_FolioNative_abiMinor(JNIEnv *env, jclass cls) {
    (void)cls;
    uint32_t v = folio_abi_minor();
    if (check_blood_trap(env)) {
        return 0;
    }
    return (jint)v;
}

JNIEXPORT jlong JNICALL Java_dev_yee94_folio_FolioNative_capabilities(JNIEnv *env, jclass cls) {
    (void)cls;
    uint64_t v = folio_capabilities();
    if (check_blood_trap(env)) {
        return 0;
    }
    return (jlong)v;
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_reduceJson(
    JNIEnv *env,
    jclass cls,
    jbyteArray input,
    jint initial_cap,
    jintArray status_out
) {
    (void)cls;
    uint8_t *in_ptr = NULL;
    size_t in_len = 0;
    if (!copy_jbytes_in(env, input, &in_ptr, &in_len)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return NULL;
    }

    size_t cap = (initial_cap > 0) ? (size_t)initial_cap : 0u;
    uint8_t *out_ptr = NULL;
    if (cap > 0) {
        out_ptr = (uint8_t *)malloc(cap);
        if (out_ptr == NULL) {
            free(in_ptr);
            throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI output alloc failed");
            return NULL;
        }
    }

    for (int attempt = 0; attempt < 4; ++attempt) {
        uint64_t needed = 0;
        int32_t rc = folio_reduce_json(in_ptr, in_len, out_ptr, cap, &needed);
        if (check_blood_trap(env)) {
            free(in_ptr);
            free(out_ptr);
            write_status(env, status_out, FOLIO_ERR_INTERNAL);
            return NULL;
        }
        if (rc == FOLIO_OK) {
            write_status(env, status_out, FOLIO_OK);
            jbyteArray res = make_jbytes_out(env, out_ptr, (size_t)needed);
            free(in_ptr);
            free(out_ptr);
            return res;
        }
        if (rc == FOLIO_ERR_BUFFER_TOO_SMALL) {
            if (needed > (uint64_t)INT32_MAX) {
                free(in_ptr);
                free(out_ptr);
                write_status(env, status_out, FOLIO_ERR_INTERNAL);
                throw_java_exception(env, "java/lang/IllegalStateException", "Folio output exceeds 2 GiB");
                return NULL;
            }
            size_t next_cap = (needed > 0) ? (size_t)needed : 1u;
            uint8_t *grown = (uint8_t *)realloc(out_ptr, next_cap);
            if (grown == NULL) {
                free(in_ptr);
                free(out_ptr);
                throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI output realloc failed");
                return NULL;
            }
            out_ptr = grown;
            cap = next_cap;
            continue;
        }
        free(in_ptr);
        free(out_ptr);
        write_status(env, status_out, rc);
        return NULL;
    }

    free(in_ptr);
    free(out_ptr);
    write_status(env, status_out, FOLIO_ERR_BUFFER_TOO_SMALL);
    return NULL;
}

JNIEXPORT jlong JNICALL Java_dev_yee94_folio_FolioNative_open(
    JNIEnv *env,
    jclass cls,
    jbyteArray scope_utf8,
    jintArray status_out
) {
    (void)cls;
    uint8_t *ptr = NULL;
    size_t len = 0;
    if (!copy_jbytes_in(env, scope_utf8, &ptr, &len)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    folio_handle_t h = 0;
    int32_t rc = folio_open(ptr, len, &h);
    free(ptr);
    if (check_blood_trap(env)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    write_status(env, status_out, rc);
    return (jlong)h;
}

JNIEXPORT jlong JNICALL Java_dev_yee94_folio_FolioNative_openWithState(
    JNIEnv *env,
    jclass cls,
    jbyteArray state_json,
    jintArray status_out
) {
    (void)cls;
    uint8_t *ptr = NULL;
    size_t len = 0;
    if (!copy_jbytes_in(env, state_json, &ptr, &len)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    folio_handle_t h = 0;
    int32_t rc = folio_open_with_state(ptr, len, &h);
    free(ptr);
    if (check_blood_trap(env)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    write_status(env, status_out, rc);
    return (jlong)h;
}

JNIEXPORT jlong JNICALL Java_dev_yee94_folio_FolioNative_submitBatch(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jbyteArray ops_json,
    jintArray status_out
) {
    (void)cls;
    uint8_t *ptr = NULL;
    size_t len = 0;
    if (!copy_jbytes_in(env, ops_json, &ptr, &len)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    uint64_t total_len = 0;
    int32_t rc = folio_submit_batch((folio_handle_t)handle, ptr, len, &total_len);
    free(ptr);
    if (check_blood_trap(env)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    write_status(env, status_out, rc);
    return (jlong)total_len;
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_readResultChunk(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jlong offset,
    jint max_len,
    jlongArray meta_out,
    jintArray status_out
) {
    (void)cls;
    return jni_read_chunk(env, folio_read_result, handle, offset, max_len, meta_out, status_out);
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_readResultAll(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jint chunk_size,
    jintArray status_out
) {
    (void)cls;
    return jni_read_all(env, folio_read_result, handle, chunk_size, status_out);
}

JNIEXPORT jint JNICALL Java_dev_yee94_folio_FolioNative_commit(
    JNIEnv *env,
    jclass cls,
    jlong handle
) {
    (void)cls;
    int32_t rc = folio_commit((folio_handle_t)handle);
    if (check_blood_trap(env)) {
        return FOLIO_ERR_INTERNAL;
    }
    return (jint)rc;
}

JNIEXPORT jint JNICALL Java_dev_yee94_folio_FolioNative_abort(
    JNIEnv *env,
    jclass cls,
    jlong handle
) {
    (void)cls;
    int32_t rc = folio_abort((folio_handle_t)handle);
    if (check_blood_trap(env)) {
        return FOLIO_ERR_INTERNAL;
    }
    return (jint)rc;
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_readStateChunk(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jlong offset,
    jint max_len,
    jlongArray meta_out,
    jintArray status_out
) {
    (void)cls;
    return jni_read_chunk(env, folio_read_state, handle, offset, max_len, meta_out, status_out);
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_readStateAll(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jint chunk_size,
    jintArray status_out
) {
    (void)cls;
    return jni_read_all(env, folio_read_state, handle, chunk_size, status_out);
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_readProgressChunk(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jlong offset,
    jint max_len,
    jlongArray meta_out,
    jintArray status_out
) {
    (void)cls;
    return jni_read_chunk(env, folio_read_progress, handle, offset, max_len, meta_out, status_out);
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_readProgressAll(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jint chunk_size,
    jintArray status_out
) {
    (void)cls;
    return jni_read_all(env, folio_read_progress, handle, chunk_size, status_out);
}

JNIEXPORT jint JNICALL Java_dev_yee94_folio_FolioNative_close(
    JNIEnv *env,
    jclass cls,
    jlong handle
) {
    (void)cls;
    int32_t rc = folio_close((folio_handle_t)handle);
    if (check_blood_trap(env)) {
        return FOLIO_ERR_INTERNAL;
    }
    return (jint)rc;
}

JNIEXPORT jlong JNICALL Java_dev_yee94_folio_FolioNative_restoreDelta(
    JNIEnv *env,
    jclass cls,
    jbyteArray req_json,
    jintArray status_out
) {
    (void)cls;
    uint8_t *ptr = NULL;
    size_t len = 0;
    if (!copy_jbytes_in(env, req_json, &ptr, &len)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    folio_handle_t h = 0;
    int32_t rc = folio_restore_delta(ptr, len, &h);
    free(ptr);
    if (check_blood_trap(env)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    write_status(env, status_out, rc);
    return (jlong)h;
}

JNIEXPORT jlong JNICALL Java_dev_yee94_folio_FolioNative_submitDelta(
    JNIEnv *env,
    jclass cls,
    jlong handle,
    jbyteArray req_json,
    jintArray status_out
) {
    (void)cls;
    uint8_t *ptr = NULL;
    size_t len = 0;
    if (!copy_jbytes_in(env, req_json, &ptr, &len)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    uint64_t total_len = 0;
    int32_t rc = folio_submit_delta((folio_handle_t)handle, ptr, len, &total_len);
    free(ptr);
    if (check_blood_trap(env)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return 0;
    }
    write_status(env, status_out, rc);
    return (jlong)total_len;
}

JNIEXPORT jbyteArray JNICALL Java_dev_yee94_folio_FolioNative_coversJson(
    JNIEnv *env,
    jclass cls,
    jbyteArray req_json,
    jintArray status_out
) {
    (void)cls;
    uint8_t *in_ptr = NULL;
    size_t in_len = 0;
    if (!copy_jbytes_in(env, req_json, &in_ptr, &in_len)) {
        write_status(env, status_out, FOLIO_ERR_INTERNAL);
        return NULL;
    }
    size_t cap = 1024u;
    uint8_t *out_ptr = (uint8_t *)malloc(cap);
    if (out_ptr == NULL) {
        free(in_ptr);
        throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI covers alloc failed");
        return NULL;
    }
    for (int attempt = 0; attempt < 4; ++attempt) {
        uint64_t needed = 0;
        int32_t rc = folio_covers(in_ptr, in_len, out_ptr, cap, &needed);
        if (check_blood_trap(env)) {
            free(in_ptr);
            free(out_ptr);
            write_status(env, status_out, FOLIO_ERR_INTERNAL);
            return NULL;
        }
        if (rc == FOLIO_OK) {
            write_status(env, status_out, FOLIO_OK);
            jbyteArray res = make_jbytes_out(env, out_ptr, (size_t)needed);
            free(in_ptr);
            free(out_ptr);
            return res;
        }
        if (rc == FOLIO_ERR_BUFFER_TOO_SMALL) {
            size_t next_cap = (needed > 0) ? (size_t)needed : 1u;
            uint8_t *grown = (uint8_t *)realloc(out_ptr, next_cap);
            if (grown == NULL) {
                free(in_ptr);
                free(out_ptr);
                throw_java_exception(env, "java/lang/OutOfMemoryError", "Folio JNI covers realloc failed");
                return NULL;
            }
            out_ptr = grown;
            cap = next_cap;
            continue;
        }
        free(in_ptr);
        free(out_ptr);
        write_status(env, status_out, rc);
        return NULL;
    }
    free(in_ptr);
    free(out_ptr);
    write_status(env, status_out, FOLIO_ERR_BUFFER_TOO_SMALL);
    return NULL;
}
