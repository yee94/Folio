#include "folio_consumer.h"

#include <stdlib.h>
#include <string.h>

#define FOLIO_DEFAULT_CHUNK_SIZE 65536u

static void set_error(folio_call_error_t *err, int32_t status, int32_t trap_code, const char *trap_msg) {
    if (err != NULL) {
        err->status = status;
        err->trap_code = trap_code;
        err->trap_msg = trap_msg;
    }
}

static bool check_trap(folio_call_error_t *err) {
    int32_t code = blood_last_trap_code();
    if (code != 0) {
        set_error(err, FOLIO_ERR_INTERNAL, code, blood_last_trap_msg());
        return true;
    }
    return false;
}

void folio_buf_free(folio_buf_t *buf) {
    if (buf != NULL) {
        free(buf->data);
        buf->data = NULL;
        buf->len = 0;
    }
}

const char *folio_status_name(int32_t status) {
    switch (status) {
        case FOLIO_OK: return "FOLIO_OK";
        case FOLIO_ERR_INVALID_ARG: return "FOLIO_ERR_INVALID_ARG";
        case FOLIO_ERR_BUFFER_TOO_SMALL: return "FOLIO_ERR_BUFFER_TOO_SMALL";
        case FOLIO_ERR_INVALID_HANDLE: return "FOLIO_ERR_INVALID_HANDLE";
        case FOLIO_ERR_BUSY: return "FOLIO_ERR_BUSY";
        case FOLIO_ERR_MALFORMED_JSON: return "FOLIO_ERR_MALFORMED_JSON";
        case FOLIO_ERR_SCOPE_MISMATCH: return "FOLIO_ERR_SCOPE_MISMATCH";
        case FOLIO_ERR_MISSING_DEPS: return "FOLIO_ERR_MISSING_DEPS";
        case FOLIO_ERR_INVALID_STATE: return "FOLIO_ERR_INVALID_STATE";
        case FOLIO_ERR_NO_PENDING: return "FOLIO_ERR_NO_PENDING";
        case FOLIO_ERR_PENDING_EXISTS: return "FOLIO_ERR_PENDING_EXISTS";
        case FOLIO_ERR_CONFLICT_DUP: return "FOLIO_ERR_CONFLICT_DUP";
        case FOLIO_ERR_INTERNAL: return "FOLIO_ERR_INTERNAL";
        case FOLIO_ERR_UNSUPPORTED: return "FOLIO_ERR_UNSUPPORTED";
        case FOLIO_ERR_STALE_BASE: return "FOLIO_ERR_STALE_BASE";
        case FOLIO_ERR_PRUNED_HISTORY: return "FOLIO_ERR_PRUNED_HISTORY";
        case FOLIO_ERR_UNAUTHORIZED: return "FOLIO_ERR_UNAUTHORIZED";
        case FOLIO_ERR_CORRUPT_CHECKPOINT: return "FOLIO_ERR_CORRUPT_CHECKPOINT";
        case FOLIO_ERR_INCOMPARABLE: return "FOLIO_ERR_INCOMPARABLE";
        case FOLIO_ERR_CANCELLED: return "FOLIO_ERR_CANCELLED";
        case FOLIO_ERR_FRAME_TOO_LARGE: return "FOLIO_ERR_FRAME_TOO_LARGE";
        default: return "FOLIO_ERR_UNKNOWN";
    }
}

int32_t folio_c_verify_abi(uint64_t required_caps, folio_call_error_t *err) {
    set_error(err, FOLIO_OK, 0, NULL);

    uint32_t major = folio_abi_major();
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (major != FOLIO_ABI_MAJOR) {
        set_error(err, FOLIO_ERR_INVALID_STATE, 0, "incompatible Folio ABI major version");
        return FOLIO_ERR_INVALID_STATE;
    }

    (void)folio_abi_minor();
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }

    uint64_t caps = folio_capabilities();
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if ((caps & required_caps) != required_caps) {
        set_error(err, FOLIO_ERR_INVALID_STATE, 0, "missing required Folio ABI capabilities");
        return FOLIO_ERR_INVALID_STATE;
    }

    return FOLIO_OK;
}

int32_t folio_c_reduce_json(
    const uint8_t *input_ptr,
    size_t input_len,
    size_t initial_cap,
    folio_buf_t *out_buf,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (out_buf == NULL) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    out_buf->data = NULL;
    out_buf->len = 0;

    if (input_ptr == NULL && input_len > 0) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }

    size_t cap = initial_cap;
    uint8_t *buf = NULL;
    if (cap > 0) {
        buf = (uint8_t *)malloc(cap + 1u);
        if (buf == NULL) {
            set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
            return FOLIO_ERR_INTERNAL;
        }
    }

    for (int attempt = 0; attempt < 4; ++attempt) {
        uint64_t needed = 0;
        int32_t rc = folio_reduce_json(input_ptr, input_len, buf, cap, &needed);
        if (check_trap(err)) {
            free(buf);
            return FOLIO_ERR_INTERNAL;
        }
        if (rc == FOLIO_OK) {
            if (buf == NULL && needed == 0) {
                buf = (uint8_t *)malloc(1u);
                if (buf == NULL) {
                    set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
                    return FOLIO_ERR_INTERNAL;
                }
            }
            buf[needed] = '\0';
            out_buf->data = buf;
            out_buf->len = (size_t)needed;
            return FOLIO_OK;
        }
        if (rc == FOLIO_ERR_BUFFER_TOO_SMALL) {
            size_t next_cap = (size_t)needed;
            if (next_cap < 1u) {
                next_cap = 1u;
            }
            uint8_t *grown = (uint8_t *)realloc(buf, next_cap + 1u);
            if (grown == NULL) {
                free(buf);
                set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
                return FOLIO_ERR_INTERNAL;
            }
            buf = grown;
            cap = next_cap;
            continue;
        }
        free(buf);
        set_error(err, rc, 0, NULL);
        return rc;
    }

    free(buf);
    set_error(err, FOLIO_ERR_BUFFER_TOO_SMALL, 0, "output buffer did not converge");
    return FOLIO_ERR_BUFFER_TOO_SMALL;
}

int32_t folio_c_open(
    const char *scope,
    folio_client_t *out_client,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (scope == NULL || out_client == NULL) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    out_client->handle = 0;
    out_client->closed = true;

    int32_t abi_rc = folio_c_verify_abi(
        FOLIO_CAP_JSON_REDUCE | FOLIO_CAP_INSTANCE_TX | FOLIO_CAP_CHUNKED_READ,
        err
    );
    if (abi_rc != FOLIO_OK) {
        return abi_rc;
    }

    folio_handle_t h = 0;
    int32_t rc = folio_open((const uint8_t *)scope, strlen(scope), &h);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
        return rc;
    }
    out_client->handle = h;
    out_client->closed = false;
    return FOLIO_OK;
}

int32_t folio_c_open_with_state(
    const uint8_t *state_json,
    size_t state_json_len,
    folio_client_t *out_client,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (out_client == NULL || (state_json == NULL && state_json_len > 0)) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    out_client->handle = 0;
    out_client->closed = true;

    int32_t abi_rc = folio_c_verify_abi(
        FOLIO_CAP_JSON_REDUCE | FOLIO_CAP_INSTANCE_TX | FOLIO_CAP_CHUNKED_READ,
        err
    );
    if (abi_rc != FOLIO_OK) {
        return abi_rc;
    }

    folio_handle_t h = 0;
    int32_t rc = folio_open_with_state(state_json, state_json_len, &h);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
        return rc;
    }
    out_client->handle = h;
    out_client->closed = false;
    return FOLIO_OK;
}

int32_t folio_c_submit_batch(
    folio_client_t *client,
    const uint8_t *ops_json,
    size_t ops_json_len,
    uint64_t *out_total_len,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (client == NULL || (ops_json == NULL && ops_json_len > 0)) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    if (client->closed || client->handle == 0) {
        set_error(err, FOLIO_ERR_INVALID_HANDLE, 0, NULL);
        return FOLIO_ERR_INVALID_HANDLE;
    }

    uint64_t total_len = 0;
    int32_t rc = folio_submit_batch(client->handle, ops_json, ops_json_len, &total_len);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (out_total_len != NULL) {
        *out_total_len = total_len;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
    }
    return rc;
}

typedef int32_t (*folio_chunk_reader_fn)(
    folio_handle_t handle,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

static int32_t read_all_chunks(
    folio_client_t *client,
    folio_chunk_reader_fn reader,
    size_t chunk_size,
    folio_buf_t *out_buf,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (client == NULL || out_buf == NULL) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    out_buf->data = NULL;
    out_buf->len = 0;

    if (client->closed || client->handle == 0) {
        set_error(err, FOLIO_ERR_INVALID_HANDLE, 0, NULL);
        return FOLIO_ERR_INVALID_HANDLE;
    }

    size_t step = (chunk_size == 0) ? FOLIO_DEFAULT_CHUNK_SIZE : chunk_size;
    uint8_t *scratch = (uint8_t *)malloc(step);
    if (scratch == NULL) {
        set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
        return FOLIO_ERR_INTERNAL;
    }

    uint8_t *acc = NULL;
    size_t acc_cap = 0;
    uint64_t offset = 0;

    for (;;) {
        uint64_t written = 0;
        uint64_t total = 0;
        int32_t rc = reader(client->handle, offset, scratch, step, &written, &total);
        if (check_trap(err)) {
            free(scratch);
            free(acc);
            return FOLIO_ERR_INTERNAL;
        }
        if (rc != FOLIO_OK && rc != FOLIO_ERR_BUFFER_TOO_SMALL) {
            free(scratch);
            free(acc);
            set_error(err, rc, 0, NULL);
            return rc;
        }

        if (acc == NULL) {
            acc_cap = (size_t)total;
            acc = (uint8_t *)malloc(acc_cap + 1u);
            if (acc == NULL) {
                free(scratch);
                set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
                return FOLIO_ERR_INTERNAL;
            }
        } else if ((size_t)total > acc_cap) {
            uint8_t *grown = (uint8_t *)realloc(acc, (size_t)total + 1u);
            if (grown == NULL) {
                free(scratch);
                free(acc);
                set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
                return FOLIO_ERR_INTERNAL;
            }
            acc = grown;
            acc_cap = (size_t)total;
        }

        if (written > 0) {
            if (offset + written > (uint64_t)acc_cap) {
                free(scratch);
                free(acc);
                set_error(err, FOLIO_ERR_INTERNAL, 0, "chunk overflow");
                return FOLIO_ERR_INTERNAL;
            }
            memcpy(acc + offset, scratch, (size_t)written);
            offset += written;
        }

        if (rc == FOLIO_OK) {
            acc[offset] = '\0';
            free(scratch);
            out_buf->data = acc;
            out_buf->len = (size_t)offset;
            return FOLIO_OK;
        }

        if (written == 0) {
            free(scratch);
            free(acc);
            set_error(err, FOLIO_ERR_INTERNAL, 0, "zero-progress chunked read");
            return FOLIO_ERR_INTERNAL;
        }
    }
}

int32_t folio_c_planner_open(const uint8_t *config, size_t len, folio_client_t *plan, folio_call_error_t *err) {
    if (!plan || !config) return FOLIO_ERR_INVALID_ARG;
    plan->handle = 0;
    plan->closed = true;
    if (folio_c_verify_abi(FOLIO_CAP_PLANNER, err) != FOLIO_OK) {
        set_error(err, FOLIO_ERR_UNSUPPORTED, 0, "missing planner/1");
        return FOLIO_ERR_UNSUPPORTED;
    }
    int32_t rc = folio_planner_open(config, len, &plan->handle);
    if (check_trap(err)) return FOLIO_ERR_INTERNAL;
    plan->closed = rc != FOLIO_OK;
    set_error(err, rc, 0, NULL);
    return rc;
}

int32_t folio_c_planner_command(folio_client_t *plan, const uint8_t *json, size_t len, folio_buf_t *result, folio_call_error_t *err) {
    if (!plan || !json || !result) return FOLIO_ERR_INVALID_ARG;
    result->data = NULL;
    result->len = 0;
    if (plan->closed) return FOLIO_ERR_INVALID_HANDLE;
    uint64_t total = 0;
    int32_t rc = folio_planner_submit(plan->handle, json, len, &total);
    if (check_trap(err)) return FOLIO_ERR_INTERNAL;
    set_error(err, rc, 0, NULL);
    if (rc != FOLIO_OK || !total) return rc;
    return read_all_chunks(plan, folio_planner_read, 0, result, err);
}

int32_t folio_c_planner_close(folio_client_t *plan, folio_call_error_t *err) {
    if (!plan) return FOLIO_ERR_INVALID_ARG;
    if (plan->closed) return FOLIO_OK;
    int32_t rc = folio_planner_close(plan->handle);
    if (check_trap(err)) return FOLIO_ERR_INTERNAL;
    if (rc == FOLIO_OK) { plan->closed = true; plan->handle = 0; }
    set_error(err, rc, 0, NULL);
    return rc;
}

int32_t folio_c_read_result(
    folio_client_t *client,
    size_t chunk_size,
    folio_buf_t *out_buf,
    folio_call_error_t *err
) {
    return read_all_chunks(client, folio_read_result, chunk_size, out_buf, err);
}

int32_t folio_c_commit(folio_client_t *client, folio_call_error_t *err) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (client == NULL) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    if (client->closed || client->handle == 0) {
        set_error(err, FOLIO_ERR_INVALID_HANDLE, 0, NULL);
        return FOLIO_ERR_INVALID_HANDLE;
    }
    int32_t rc = folio_commit(client->handle);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
    }
    return rc;
}

int32_t folio_c_abort(folio_client_t *client, folio_call_error_t *err) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (client == NULL) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    if (client->closed || client->handle == 0) {
        set_error(err, FOLIO_ERR_INVALID_HANDLE, 0, NULL);
        return FOLIO_ERR_INVALID_HANDLE;
    }
    int32_t rc = folio_abort(client->handle);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
    }
    return rc;
}

int32_t folio_c_read_state(
    folio_client_t *client,
    size_t chunk_size,
    folio_buf_t *out_buf,
    folio_call_error_t *err
) {
    return read_all_chunks(client, folio_read_state, chunk_size, out_buf, err);
}

int32_t folio_c_read_progress(
    folio_client_t *client,
    size_t chunk_size,
    folio_buf_t *out_buf,
    folio_call_error_t *err
) {
    return read_all_chunks(client, folio_read_progress, chunk_size, out_buf, err);
}

int32_t folio_c_close(folio_client_t *client, folio_call_error_t *err) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (client == NULL) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    if (client->closed || client->handle == 0) {
        return FOLIO_OK;
    }
    folio_handle_t h = client->handle;
    client->closed = true;
    int32_t rc = folio_close(h);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
    }
    return rc;
}

int32_t folio_c_restore_delta(
    const uint8_t *req_json,
    size_t req_json_len,
    folio_client_t *out_client,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (out_client == NULL || (req_json == NULL && req_json_len > 0)) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    out_client->handle = 0;
    out_client->closed = true;
    int32_t abi_rc = folio_c_verify_abi(FOLIO_CAP_DELTA_TX, err);
    if (abi_rc != FOLIO_OK) {
        set_error(err, FOLIO_ERR_UNSUPPORTED, 0, "missing FOLIO_CAP_DELTA_TX");
        return FOLIO_ERR_UNSUPPORTED;
    }
    folio_handle_t h = 0;
    int32_t rc = folio_restore_delta(req_json, req_json_len, &h);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
        return rc;
    }
    out_client->handle = h;
    out_client->closed = false;
    return FOLIO_OK;
}

int32_t folio_c_submit_delta(
    folio_client_t *client,
    const uint8_t *req_json,
    size_t req_json_len,
    uint64_t *out_total_len,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (client == NULL || (req_json == NULL && req_json_len > 0)) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    if (client->closed || client->handle == 0) {
        set_error(err, FOLIO_ERR_INVALID_HANDLE, 0, NULL);
        return FOLIO_ERR_INVALID_HANDLE;
    }
    if (folio_c_verify_abi(FOLIO_CAP_DELTA_TX, err) != FOLIO_OK) {
        set_error(err, FOLIO_ERR_UNSUPPORTED, 0, "missing FOLIO_CAP_DELTA_TX");
        return FOLIO_ERR_UNSUPPORTED;
    }
    uint64_t total_len = 0;
    int32_t rc = folio_submit_delta(client->handle, req_json, req_json_len, &total_len);
    if (check_trap(err)) {
        return FOLIO_ERR_INTERNAL;
    }
    if (out_total_len != NULL) {
        *out_total_len = total_len;
    }
    if (rc != FOLIO_OK) {
        set_error(err, rc, 0, NULL);
    }
    return rc;
}

int32_t folio_c_covers(
    const uint8_t *req_json,
    size_t req_json_len,
    folio_buf_t *out_buf,
    folio_call_error_t *err
) {
    set_error(err, FOLIO_OK, 0, NULL);
    if (out_buf == NULL || (req_json == NULL && req_json_len > 0)) {
        set_error(err, FOLIO_ERR_INVALID_ARG, 0, NULL);
        return FOLIO_ERR_INVALID_ARG;
    }
    out_buf->data = NULL;
    out_buf->len = 0;
    if (folio_c_verify_abi(FOLIO_CAP_REPLICATION, err) != FOLIO_OK) {
        set_error(err, FOLIO_ERR_UNSUPPORTED, 0, "missing FOLIO_CAP_REPLICATION");
        return FOLIO_ERR_UNSUPPORTED;
    }
    size_t cap = 512u;
    uint8_t *buf = (uint8_t *)malloc(cap + 1u);
    if (buf == NULL) {
        set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
        return FOLIO_ERR_INTERNAL;
    }
    for (int attempt = 0; attempt < 4; ++attempt) {
        uint64_t needed = 0;
        int32_t rc = folio_covers(req_json, req_json_len, buf, cap, &needed);
        if (check_trap(err)) {
            free(buf);
            return FOLIO_ERR_INTERNAL;
        }
        if (rc == FOLIO_OK) {
            buf[needed] = '\0';
            out_buf->data = buf;
            out_buf->len = (size_t)needed;
            return FOLIO_OK;
        }
        if (rc == FOLIO_ERR_BUFFER_TOO_SMALL) {
            size_t next_cap = (size_t)(needed > 0 ? needed : 1);
            uint8_t *grown = (uint8_t *)realloc(buf, next_cap + 1u);
            if (grown == NULL) {
                free(buf);
                set_error(err, FOLIO_ERR_INTERNAL, 0, "out of memory");
                return FOLIO_ERR_INTERNAL;
            }
            buf = grown;
            cap = next_cap;
            continue;
        }
        free(buf);
        set_error(err, rc, 0, NULL);
        return rc;
    }
    free(buf);
    set_error(err, FOLIO_ERR_BUFFER_TOO_SMALL, 0, "output buffer did not converge");
    return FOLIO_ERR_BUFFER_TOO_SMALL;
}
