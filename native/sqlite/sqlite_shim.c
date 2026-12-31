#include <limits.h>
#ifdef _WIN32
#include <winsqlite/winsqlite3.h>
#else
#include <sqlite3.h>
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static const char FOLIO_SQLITE_EMPTY[1] = {0};

static int32_t open_with_flags(const uint8_t *path, size_t path_len, int flags, uint64_t *out_db) {
    if (out_db == NULL) {
        return SQLITE_MISUSE;
    }
    *out_db = 0;
    if (path == NULL || path_len == 0) {
        return SQLITE_MISUSE;
    }
    if (memchr(path, 0, path_len) != NULL) {
        return SQLITE_MISUSE;
    }
    char *cpath = (char *)malloc(path_len + 1);
    if (cpath == NULL) {
        return SQLITE_NOMEM;
    }
    memcpy(cpath, path, path_len);
    cpath[path_len] = '\0';

    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(cpath, &db, flags, NULL);
    free(cpath);
    if (rc != SQLITE_OK) {
        int ext = db != NULL ? sqlite3_extended_errcode(db) : rc;
        if (db != NULL) {
            sqlite3_close_v2(db);
        }
        return (int32_t)ext;
    }
    sqlite3_extended_result_codes(db, 1);
    *out_db = (uint64_t)(uintptr_t)db;
    return SQLITE_OK;
}

int32_t folio_sqlite_open_existing(const uint8_t *path, size_t path_len, uint64_t *out_db) {
    return open_with_flags(path, path_len, SQLITE_OPEN_READWRITE, out_db);
}

int32_t folio_sqlite_open_create(const uint8_t *path, size_t path_len, uint64_t *out_db) {
    return open_with_flags(path, path_len, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, out_db);
}

int32_t folio_sqlite_close(uint64_t db_h) {
    if (db_h == 0) {
        return SQLITE_OK;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    return (int32_t)sqlite3_close_v2(db);
}

int32_t folio_sqlite_exec(uint64_t db_h, const uint8_t *sql, size_t sql_len) {
    if (db_h == 0) {
        return SQLITE_MISUSE;
    }
    if (sql_len > 0 && (sql == NULL || memchr(sql, 0, sql_len) != NULL)) {
        return SQLITE_MISUSE;
    }
    char *csql = (char *)malloc(sql_len + 1);
    if (csql == NULL) {
        return SQLITE_NOMEM;
    }
    if (sql_len > 0) {
        memcpy(csql, sql, sql_len);
    }
    csql[sql_len] = '\0';

    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    int rc = sqlite3_exec(db, csql, NULL, NULL, NULL);
    free(csql);
    if (rc != SQLITE_OK) {
        int ext = sqlite3_extended_errcode(db);
        return (int32_t)(ext != SQLITE_OK ? ext : rc);
    }
    return SQLITE_OK;
}

int32_t folio_sqlite_prepare(uint64_t db_h, const uint8_t *sql, size_t sql_len, uint64_t *out_stmt) {
    if (out_stmt == NULL) {
        return SQLITE_MISUSE;
    }
    *out_stmt = 0;
    if (db_h == 0 || sql_len == 0 || sql == NULL || sql_len > (size_t)INT_MAX) {
        return SQLITE_MISUSE;
    }
    if (memchr(sql, 0, sql_len) != NULL) {
        return SQLITE_MISUSE;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2(db, (const char *)sql, (int)sql_len, &stmt, NULL);
    if (rc != SQLITE_OK) {
        if (stmt != NULL) {
            sqlite3_finalize(stmt);
        }
        int ext = sqlite3_extended_errcode(db);
        return (int32_t)(ext != SQLITE_OK ? ext : rc);
    }
    if (stmt == NULL) {
        return SQLITE_ERROR;
    }
    *out_stmt = (uint64_t)(uintptr_t)stmt;
    return SQLITE_OK;
}

int32_t folio_sqlite_finalize(uint64_t stmt_h) {
    if (stmt_h == 0) {
        return SQLITE_OK;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int32_t)sqlite3_finalize(stmt);
}

int32_t folio_sqlite_reset(uint64_t stmt_h) {
    if (stmt_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    int rc = sqlite3_reset(stmt);
    int rc2 = sqlite3_clear_bindings(stmt);
    return (int32_t)(rc != SQLITE_OK ? rc : rc2);
}

int32_t folio_sqlite_step(uint64_t stmt_h) {
    if (stmt_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int32_t)sqlite3_step(stmt);
}

int32_t folio_sqlite_bind_null(uint64_t stmt_h, int32_t idx) {
    if (stmt_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int32_t)sqlite3_bind_null(stmt, idx);
}

int32_t folio_sqlite_bind_int64(uint64_t stmt_h, int32_t idx, int64_t val) {
    if (stmt_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int32_t)sqlite3_bind_int64(stmt, idx, (sqlite3_int64)val);
}

int32_t folio_sqlite_bind_double(uint64_t stmt_h, int32_t idx, double val) {
    if (stmt_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int32_t)sqlite3_bind_double(stmt, idx, val);
}

int32_t folio_sqlite_bind_text(uint64_t stmt_h, int32_t idx, const uint8_t *ptr, size_t len) {
    if (stmt_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    if (len == 0 || ptr == NULL) {
        return (int32_t)sqlite3_bind_text64(stmt, idx, FOLIO_SQLITE_EMPTY, 0, SQLITE_STATIC, SQLITE_UTF8);
    }
    return (int32_t)sqlite3_bind_text64(stmt, idx, (const char *)ptr, (sqlite3_uint64)len, SQLITE_TRANSIENT, SQLITE_UTF8);
}

int32_t folio_sqlite_bind_blob(uint64_t stmt_h, int32_t idx, const uint8_t *ptr, size_t len) {
    if (stmt_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    if (len == 0 || ptr == NULL) {
        return (int32_t)sqlite3_bind_blob64(stmt, idx, FOLIO_SQLITE_EMPTY, 0, SQLITE_STATIC);
    }
    return (int32_t)sqlite3_bind_blob64(stmt, idx, ptr, (sqlite3_uint64)len, SQLITE_TRANSIENT);
}

int32_t folio_sqlite_column_count(uint64_t stmt_h) {
    if (stmt_h == 0) {
        return 0;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int32_t)sqlite3_column_count(stmt);
}

int32_t folio_sqlite_column_type(uint64_t stmt_h, int32_t col) {
    if (stmt_h == 0) {
        return SQLITE_NULL;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int32_t)sqlite3_column_type(stmt, col);
}

int64_t folio_sqlite_column_int64(uint64_t stmt_h, int32_t col) {
    if (stmt_h == 0) {
        return 0;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return (int64_t)sqlite3_column_int64(stmt, col);
}

double folio_sqlite_column_double(uint64_t stmt_h, int32_t col) {
    if (stmt_h == 0) {
        return 0.0;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    return sqlite3_column_double(stmt, col);
}

uint64_t folio_sqlite_column_text_len(uint64_t stmt_h, int32_t col) {
    if (stmt_h == 0) {
        return 0;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    (void)sqlite3_column_text(stmt, col);
    int n = sqlite3_column_bytes(stmt, col);
    return n > 0 ? (uint64_t)n : 0;
}

uint64_t folio_sqlite_column_text_copy(uint64_t stmt_h, int32_t col, uint8_t *dst, size_t dst_len) {
    if (stmt_h == 0 || dst == NULL || dst_len == 0) {
        return 0;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    const unsigned char *p = sqlite3_column_text(stmt, col);
    int n = sqlite3_column_bytes(stmt, col);
    if (p == NULL || n <= 0) {
        return 0;
    }
    size_t to_copy = (size_t)n < dst_len ? (size_t)n : dst_len;
    memcpy(dst, p, to_copy);
    return (uint64_t)to_copy;
}

uint64_t folio_sqlite_column_blob_len(uint64_t stmt_h, int32_t col) {
    if (stmt_h == 0) {
        return 0;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    (void)sqlite3_column_blob(stmt, col);
    int n = sqlite3_column_bytes(stmt, col);
    return n > 0 ? (uint64_t)n : 0;
}

uint64_t folio_sqlite_column_blob_copy(uint64_t stmt_h, int32_t col, uint8_t *dst, size_t dst_len) {
    if (stmt_h == 0 || dst == NULL || dst_len == 0) {
        return 0;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    const void *p = sqlite3_column_blob(stmt, col);
    int n = sqlite3_column_bytes(stmt, col);
    if (p == NULL || n <= 0) {
        return 0;
    }
    size_t to_copy = (size_t)n < dst_len ? (size_t)n : dst_len;
    memcpy(dst, p, to_copy);
    return (uint64_t)to_copy;
}

int64_t folio_sqlite_changes(uint64_t db_h) {
    if (db_h == 0) {
        return 0;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    return (int64_t)sqlite3_changes(db);
}

int32_t folio_sqlite_extended_errcode(uint64_t db_h) {
    if (db_h == 0) {
        return SQLITE_MISUSE;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    return (int32_t)sqlite3_extended_errcode(db);
}

uint64_t folio_sqlite_errmsg_copy(uint64_t db_h, uint8_t *dst, size_t dst_len) {
    if (db_h == 0 || dst == NULL || dst_len == 0) {
        return 0;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    const char *msg = sqlite3_errmsg(db);
    if (msg == NULL) {
        return 0;
    }
    size_t n = strlen(msg);
    size_t to_copy = n < dst_len ? n : dst_len;
    memcpy(dst, msg, to_copy);
    return (uint64_t)to_copy;
}

int32_t folio_sqlite_libversion(void) {
    return (int32_t)sqlite3_libversion_number();
}
