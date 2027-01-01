#ifndef FOLIO_CONSUMER_H
#define FOLIO_CONSUMER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "folio.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Owned heap byte buffer returned by C consumer helpers. */
typedef struct {
    uint8_t *data;
    size_t len;
} folio_buf_t;

/* Diagnostic error details captured from status codes or Blood traps. */
typedef struct {
    int32_t status;      /* FOLIO_OK or FOLIO_ERR_* */
    int32_t trap_code;   /* blood_last_trap_code() (0 if no trap) */
    const char *trap_msg;/* static/runtime string if trapped, else NULL */
} folio_call_error_t;

/* Safe wrapper holding an opaque instance handle. */
typedef struct {
    folio_handle_t handle;
    bool closed;
} folio_client_t;

/* Free a buffer allocated by folio_c_* helpers. Safe on empty/NULL buffers. */
void folio_buf_free(folio_buf_t *buf);

/* Human-readable name for a FOLIO_* status code. */
const char *folio_status_name(int32_t status);

/* Validate ABI major version and required capability bits.
 * Returns FOLIO_OK on compatibility, FOLIO_ERR_INVALID_STATE otherwise. */
int32_t folio_c_verify_abi(uint64_t required_caps, folio_call_error_t *err);

/* planner/1 is serial. JSON commands match CONTRACT.md. Free each result with folio_buf_free. */
int32_t folio_c_planner_open(const uint8_t *config, size_t len, folio_client_t *plan, folio_call_error_t *err);
int32_t folio_c_planner_command(folio_client_t *plan, const uint8_t *json, size_t len, folio_buf_t *result, folio_call_error_t *err);
int32_t folio_c_planner_close(folio_client_t *plan, folio_call_error_t *err);

/* Stateless JSON reduce with automatic buffer-too-small resize & retry.
 * Always checks blood_last_trap_code() on the calling thread. */
int32_t folio_c_reduce_json(
    const uint8_t *input_ptr,
    size_t input_len,
    size_t initial_cap,
    folio_buf_t *out_buf,
    folio_call_error_t *err
);

/* Open a new empty instance bound to scope. */
int32_t folio_c_open(
    const char *scope,
    folio_client_t *out_client,
    folio_call_error_t *err
);

/* Open an instance restored from persisted State JSON. */
int32_t folio_c_open_with_state(
    const uint8_t *state_json,
    size_t state_json_len,
    folio_client_t *out_client,
    folio_call_error_t *err
);

/* Submit an Op[] JSON batch. On both FOLIO_OK and validation errors,
 * *out_total_len receives the length of the buffered JSON response. */
int32_t folio_c_submit_batch(
    folio_client_t *client,
    const uint8_t *ops_json,
    size_t ops_json_len,
    uint64_t *out_total_len,
    folio_call_error_t *err
);

/* Read buffered submit result using chunked reads of `chunk_size` bytes
 * (default 65536 when chunk_size == 0). Never re-executes the batch. */
int32_t folio_c_read_result(
    folio_client_t *client,
    size_t chunk_size,
    folio_buf_t *out_buf,
    folio_call_error_t *err
);

/* Commit the staged candidate. */
int32_t folio_c_commit(folio_client_t *client, folio_call_error_t *err);

/* Discard the staged candidate. */
int32_t folio_c_abort(folio_client_t *client, folio_call_error_t *err);

/* Read committed State JSON using chunked reads of `chunk_size` bytes. */
int32_t folio_c_read_state(
    folio_client_t *client,
    size_t chunk_size,
    folio_buf_t *out_buf,
    folio_call_error_t *err
);

/* Read committed progress JSON using chunked reads of `chunk_size` bytes. */
int32_t folio_c_read_progress(
    folio_client_t *client,
    size_t chunk_size,
    folio_buf_t *out_buf,
    folio_call_error_t *err
);

/* Close the instance handle. Subsequent operations fail with FOLIO_ERR_INVALID_HANDLE. */
int32_t folio_c_close(folio_client_t *client, folio_call_error_t *err);

/* Spec 006 v1.1 helpers (guarded by capability checks). */
int32_t folio_c_restore_delta(
    const uint8_t *req_json,
    size_t req_json_len,
    folio_client_t *out_client,
    folio_call_error_t *err
);

int32_t folio_c_submit_delta(
    folio_client_t *client,
    const uint8_t *req_json,
    size_t req_json_len,
    uint64_t *out_total_len,
    folio_call_error_t *err
);

int32_t folio_c_covers(
    const uint8_t *req_json,
    size_t req_json_len,
    folio_buf_t *out_buf,
    folio_call_error_t *err
);

#ifdef __cplusplus
}
#endif

#endif /* FOLIO_CONSUMER_H */
