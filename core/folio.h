/*
 * Folio Core C ABI (v1.0)
 *
 * Cross-language native interface exported by the Blood Folio core library
 * (libfolio.dylib / libfolio.so / folio.dll / libfolio.a).
 *
 * Pointer aliasing contract (enforced by Blood @export entry wrappers):
 *   - Input (`const uint8_t *`, `size_t`) slices are borrowed only for the
 *     duration of the call. Passing `(NULL, 0)` represents an empty slice;
 *     passing `(NULL, len > 0)` traps.
 *   - Output (`uint8_t *`, `size_t`) slices and out-parameter pointers must
 *     not overlap each other or any input buffer, and scalar out-pointers
 *     must be non-NULL.
 *   - After every native call, check `blood_last_trap_code() == 0` on the
 *     same thread before interpreting the business status code.
 */
#ifndef FOLIO_H
#define FOLIO_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ABI versioning */
#define FOLIO_ABI_MAJOR 1u
#define FOLIO_ABI_MINOR 2u

/* Capability bitmask returned by folio_capabilities() */
#define FOLIO_CAP_JSON_REDUCE       (1ULL << 0)
#define FOLIO_CAP_INSTANCE_TX       (1ULL << 1)
#define FOLIO_CAP_CHUNKED_READ      (1ULL << 2)
#define FOLIO_CAP_DELTA_TX          (1ULL << 3)
#define FOLIO_CAP_CHECKPOINT_STREAM (1ULL << 4)
#define FOLIO_CAP_REPLICATION       (1ULL << 5)
#define FOLIO_CAP_PLANNER           (1ULL << 6)
#define FOLIO_CAP_PART_READ         (1ULL << 7)

/* Fixed-width status codes (int32_t) */
#define FOLIO_OK                      0
#define FOLIO_ERR_INVALID_ARG        -1
#define FOLIO_ERR_BUFFER_TOO_SMALL   -2
#define FOLIO_ERR_INVALID_HANDLE     -3
#define FOLIO_ERR_BUSY               -4
#define FOLIO_ERR_MALFORMED_JSON     -5
#define FOLIO_ERR_SCOPE_MISMATCH     -6
#define FOLIO_ERR_MISSING_DEPS       -7
#define FOLIO_ERR_INVALID_STATE      -8
#define FOLIO_ERR_NO_PENDING         -9
#define FOLIO_ERR_PENDING_EXISTS    -10
#define FOLIO_ERR_CONFLICT_DUP      -11
#define FOLIO_ERR_INTERNAL          -12
#define FOLIO_ERR_UNSUPPORTED       -13
#define FOLIO_ERR_STALE_BASE        -14
#define FOLIO_ERR_PRUNED_HISTORY    -15
#define FOLIO_ERR_UNAUTHORIZED      -16
#define FOLIO_ERR_CORRUPT_CHECKPOINT -17
#define FOLIO_ERR_INCOMPARABLE      -18
#define FOLIO_ERR_CANCELLED         -19
#define FOLIO_ERR_FRAME_TOO_LARGE   -20

/* Opaque instance handle (0 is always invalid) */
typedef uint64_t folio_handle_t;

/* --------------------------------------------------------------------------
 * Version & capability negotiation
 *
 * Host bindings MUST check folio_abi_major() == FOLIO_ABI_MAJOR and required
 * capability bits on load before opening any instance or reducing data.
 * -------------------------------------------------------------------------- */

extern uint32_t folio_abi_major(void);
extern uint32_t folio_abi_minor(void);
extern uint64_t folio_capabilities(void);

/* --------------------------------------------------------------------------
 * Stateless one-shot JSON causal MV-register reducer
 *
 * Input:  UTF-8 JSON `{"state":State,"ops":Op[]}`
 * Output: UTF-8 JSON `{"state":State}` on acceptance, or `{"error":"..."}`
 *         on rejection (malformed input, cross-scope, missing deps, invalid
 *         own dep, equivocation, etc.).
 *
 * Passing (NULL, 0) for out_ptr/out_cap probes the required byte length into
 * *out_needed and returns FOLIO_ERR_BUFFER_TOO_SMALL.
 *
 * Returns:
 *   FOLIO_OK                   - full result JSON written to out_ptr[0..*out_needed]
 *   FOLIO_ERR_BUFFER_TOO_SMALL - *out_needed holds required byte count
 *   FOLIO_ERR_INTERNAL         - unexpected internal error
 * -------------------------------------------------------------------------- */

extern int32_t folio_reduce_json(
    const uint8_t *input_ptr,
    size_t input_len,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_needed
);

/* --------------------------------------------------------------------------
 * Stateful instance lifecycle & transactional batch API (Spec 004)
 *
 * Each instance holds a committed State and at most one staged pending batch.
 * Handles are generation-checked opaque uint64_t values; calls on a closed or
 * unknown handle return FOLIO_ERR_INVALID_HANDLE without trapping.
 * -------------------------------------------------------------------------- */

/* Open a new empty instance bound to `scope` (nonempty UTF-8 string). */
extern int32_t folio_open(
    const uint8_t *scope_ptr,
    size_t scope_len,
    folio_handle_t *out_handle
);

/* Open a new instance initialized from persisted State JSON `{scope,vector,heads}`. */
extern int32_t folio_open_with_state(
    const uint8_t *state_json_ptr,
    size_t state_json_len,
    folio_handle_t *out_handle
);

/* Submit a batch of Ops (`Op[]` UTF-8 JSON array) against the instance's
 * committed state.
 *
 * Atomically validates and reduces the entire batch into a staged pending
 * candidate without modifying committed state until folio_commit() is called.
 *
 * On FOLIO_OK:
 *   - Candidate is staged; result JSON `{"state":State}` is buffered on the
 *     instance and its exact byte length is written to *out_total_len.
 *   - Retrieve via folio_read_result() (resize or chunked; never re-executes).
 *   - Finalize with folio_commit() or discard with folio_abort().
 *
 * On rejection (FOLIO_ERR_MALFORMED_JSON / FOLIO_ERR_SCOPE_MISMATCH /
 * FOLIO_ERR_MISSING_DEPS / FOLIO_ERR_INVALID_STATE / FOLIO_ERR_CONFLICT_DUP):
 *   - Committed state is unchanged and no candidate is staged.
 *   - Error JSON `{"error":"..."}` is buffered and its length is written to
 *     *out_total_len (readable via folio_read_result()).
 *
 * If a pending candidate already exists, returns FOLIO_ERR_PENDING_EXISTS. */
extern int32_t folio_submit_batch(
    folio_handle_t handle,
    const uint8_t *ops_json_ptr,
    size_t ops_json_len,
    uint64_t *out_total_len
);

/* Read buffered output from the last folio_submit_batch() starting at byte
 * `offset`. Never re-executes the batch.
 *
 * Writes min(out_cap, total - offset) bytes to out_ptr, sets *out_written and
 * *out_total_len.
 *
 * Returns:
 *   FOLIO_OK                   - reached end of buffer (offset + *out_written == *out_total_len)
 *   FOLIO_ERR_BUFFER_TOO_SMALL - more bytes remain; either resize and retry from
 *                                offset=0, or continue chunked read from offset + *out_written
 *   FOLIO_ERR_NO_PENDING       - no buffered result available
 *   FOLIO_ERR_INVALID_ARG      - offset > total length
 *   FOLIO_ERR_INVALID_HANDLE   - closed or unknown handle */
extern int32_t folio_read_result(
    folio_handle_t handle,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

/* Commit the staged pending candidate into the instance's committed state.
 * Clears pending candidate and buffered result, and increments committedBatches.
 * Returns FOLIO_ERR_NO_PENDING if no candidate is staged. */
extern int32_t folio_commit(folio_handle_t handle);

/* Discard any staged pending candidate and buffered result. Committed state is
 * preserved. Safe to call when no pending candidate exists. */
extern int32_t folio_abort(folio_handle_t handle);

/* Read the instance's committed State JSON (`{scope,vector,heads}`) starting at
 * byte `offset`. Serialized snapshot bytes are cached until the next commit so
 * multi-chunk reads are consistent and never re-serialize.
 *
 * Same chunked return semantics as folio_read_result(). */
extern int32_t folio_read_state(
    folio_handle_t handle,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

/* Read the instance's committed progress JSON:
 *   {"scope":string,"vector":{...},"headKeys":u64,"conflictKeys":u64,"pending":bool,"committedBatches":u64}
 * starting at byte `offset`.
 *
 * Same chunked return semantics as folio_read_result(). */
extern int32_t folio_read_progress(
    folio_handle_t handle,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

/* Close and release the instance handle. Any subsequent call with this handle
 * returns FOLIO_ERR_INVALID_HANDLE. */
extern int32_t folio_close(folio_handle_t handle);

/* --------------------------------------------------------------------------
 * Spec 006 F1: Incremental delta transactions (FOLIO_CAP_DELTA_TX)
 *
 * Hosts MUST verify (folio_capabilities() & FOLIO_CAP_DELTA_TX) != 0 before
 * resolving or calling these symbols.
 * -------------------------------------------------------------------------- */

/* Restore a replica from optional checkpoint state, prunedFloor, and contiguous
 * op tail JSON `{scope, formatEpoch?, state?, prunedFloor?, tail?}`. */
extern int32_t folio_restore_delta(
    const uint8_t *req_json_ptr,
    size_t req_json_len,
    folio_handle_t *out_handle
);

/* Submit an incremental delta batch JSON `{batchId?, expectedVector?, ops}`.
 * Stages an O(|changed|) overlay without cloning untouched keys or encoding
 * full state. Reuses folio_read_result / folio_commit / folio_abort / folio_close. */
extern int32_t folio_submit_delta(
    folio_handle_t handle,
    const uint8_t *req_json_ptr,
    size_t req_json_len,
    uint64_t *out_total_len
);

/* Read a single key's committed heads in O(1) without full-state serialization. */
extern int32_t folio_read_key(
    folio_handle_t handle,
    const uint8_t *key_ptr,
    size_t key_len,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

/* --------------------------------------------------------------------------
 * Spec 006 F3/F4: Coverage, Host Auth & Sans-I/O Partition Exchange
 * (FOLIO_CAP_REPLICATION)
 * -------------------------------------------------------------------------- */

extern int32_t folio_covers(
    const uint8_t *req_json_ptr,
    size_t req_json_len,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_needed
);

extern int32_t folio_auth_sign(
    const uint8_t *req_json_ptr,
    size_t req_json_len,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_needed
);

extern int32_t folio_auth_verify(
    const uint8_t *req_json_ptr,
    size_t req_json_len,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_needed
);

extern int32_t folio_exchange_open(
    const uint8_t *cfg_json_ptr,
    size_t cfg_json_len,
    folio_handle_t *out_handle
);

extern int32_t folio_exchange_receive(
    folio_handle_t handle,
    const uint8_t *bytes_ptr,
    size_t bytes_len
);

extern int32_t folio_exchange_next(
    folio_handle_t handle,
    uint64_t max_bytes,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

extern int32_t folio_exchange_provide(
    folio_handle_t handle,
    const uint8_t *input_json_ptr,
    size_t input_json_len
);

extern int32_t folio_exchange_cancel(
    folio_handle_t handle,
    const uint8_t *reason_ptr,
    size_t reason_len
);

extern int32_t folio_exchange_progress(
    folio_handle_t handle,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

extern int32_t folio_exchange_close(folio_handle_t handle);

/* planner/1. Submit one UTF-8 JSON command. Read the buffered JSON response
 * before the next submit. Reads may be repeated without dispatching work. */
extern int32_t folio_planner_open(const uint8_t *config, size_t len, folio_handle_t *handle);
extern int32_t folio_planner_submit(folio_handle_t handle, const uint8_t *command, size_t len, uint64_t *total);
extern int32_t folio_planner_read(folio_handle_t handle, uint64_t offset, uint8_t *out, size_t cap, uint64_t *written, uint64_t *total);
extern int32_t folio_planner_close(folio_handle_t handle);

/* --------------------------------------------------------------------------
 * Spec 006 F5: Streaming Checkpoints (FOLIO_CAP_CHECKPOINT_STREAM)
 * -------------------------------------------------------------------------- */

extern int32_t folio_checkpoint_export_begin(
    folio_handle_t replica_handle,
    const uint8_t *opts_json_ptr,
    size_t opts_json_len,
    folio_handle_t *out_stream_handle,
    uint64_t *out_manifest_len
);

extern int32_t folio_checkpoint_export_manifest(
    folio_handle_t stream_handle,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

extern int32_t folio_checkpoint_export_part(
    folio_handle_t stream_handle,
    uint64_t part_index,
    uint64_t offset,
    uint8_t *out_ptr,
    size_t out_cap,
    uint64_t *out_written,
    uint64_t *out_total_len
);

extern int32_t folio_checkpoint_import_begin(
    const uint8_t *manifest_json_ptr,
    size_t manifest_json_len,
    const uint8_t *opts_json_ptr,
    size_t opts_json_len,
    folio_handle_t *out_stream_handle
);

extern int32_t folio_checkpoint_import_part(
    folio_handle_t stream_handle,
    uint64_t part_index,
    const uint8_t *part_id_ptr,
    size_t part_id_len,
    const uint8_t *data_ptr,
    size_t data_len
);

extern int32_t folio_checkpoint_import_finish(
    folio_handle_t stream_handle,
    folio_handle_t *out_replica_handle
);

extern int32_t folio_checkpoint_close(folio_handle_t stream_handle);

/* --------------------------------------------------------------------------
 * Blood embedding runtime hooks (exported by libfolio cdylib / staticlib)
 * -------------------------------------------------------------------------- */

extern int32_t blood_thread_enter(void);
extern void blood_thread_leave(void);
extern int32_t blood_last_trap_code(void);
extern const char *blood_last_trap_msg(void);
extern int32_t blood_cdylib_last_trap(void);

#ifdef __cplusplus
}
#endif

#endif /* FOLIO_H */
