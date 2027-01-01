#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "folio_consumer.h"

static void require_contains(const folio_buf_t *buf, const char *needle) {
    assert(buf != NULL && buf->data != NULL);
    if (strstr((const char *)buf->data, needle) == NULL) {
        fprintf(stderr, "expected substring '%s' in: %.*s\n",
                needle, (int)buf->len, (const char *)buf->data);
        abort();
    }
}

static void test_abi_negotiation(void) {
    folio_call_error_t err = {0};
    assert(folio_abi_major() == FOLIO_ABI_MAJOR);
    assert(blood_last_trap_code() == 0);
    assert(folio_abi_minor() >= FOLIO_ABI_MINOR);
    assert(blood_last_trap_code() == 0);

    uint64_t required = FOLIO_CAP_JSON_REDUCE | FOLIO_CAP_INSTANCE_TX | FOLIO_CAP_CHUNKED_READ;
    assert(folio_c_verify_abi(required, &err) == FOLIO_OK);
    assert(err.trap_code == 0);

    /* Unimplemented capability bit must be rejected clearly (ABI02). */
    assert(folio_c_verify_abi(1ULL << 62, &err) == FOLIO_ERR_INVALID_STATE);
    printf("[PASS] C ABI version & capability negotiation\n");
}

static void test_stateless_reduce_and_resize(void) {
    const char *req =
        "{\"state\":{\"scope\":\"s1\",\"vector\":{},\"heads\":{}},"
        "\"ops\":["
        "{\"scope\":\"s1\",\"actor\":\"a\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"v1\"},"
        "{\"scope\":\"s1\",\"actor\":\"b\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"v2\"},"
        "{\"scope\":\"s1\",\"actor\":\"a\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"v1\"}"
        "]}";

    /* Probe with (NULL, 0) first (ABI03). */
    uint64_t needed = 0;
    int32_t probe_rc = folio_reduce_json((const uint8_t *)req, strlen(req), NULL, 0, &needed);
    assert(blood_last_trap_code() == 0);
    assert(probe_rc == FOLIO_ERR_BUFFER_TOO_SMALL);
    assert(needed > 0);

    /* Auto-grow from tiny initial buffer (4 bytes). */
    folio_buf_t out = {0};
    folio_call_error_t err = {0};
    int32_t rc = folio_c_reduce_json((const uint8_t *)req, strlen(req), 4u, &out, &err);
    assert(rc == FOLIO_OK);
    assert(err.trap_code == 0);
    assert(out.len == (size_t)needed);
    require_contains(&out, "\"scope\":\"s1\"");
    require_contains(&out, "\"v1\"");
    require_contains(&out, "\"v2\"");
    folio_buf_free(&out);

    /* Cross-scope rejection returns JSON error without trapping. */
    const char *bad_scope =
        "{\"state\":{\"scope\":\"s1\",\"vector\":{},\"heads\":{}},"
        "\"ops\":[{\"scope\":\"s2\",\"actor\":\"a\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"v1\"}]}";
    rc = folio_c_reduce_json((const uint8_t *)bad_scope, strlen(bad_scope), 0u, &out, &err);
    assert(rc == FOLIO_OK);
    assert(err.trap_code == 0);
    require_contains(&out, "\"error\"");
    folio_buf_free(&out);

    printf("[PASS] C stateless reduce + buffer-too-small resize + cross-scope rejection\n");
}

static void test_instance_lifecycle_chunked_and_reopen(void) {
    folio_call_error_t err = {0};
    folio_client_t client = {0};

    assert(folio_c_open("workspace-a", &client, &err) == FOLIO_OK);
    folio_handle_t raw_handle = client.handle;
    assert(raw_handle != 0);

    /* Submit batch 1 with concurrent conflict + duplicate delivery (ABI01). */
    const char *batch1 =
        "["
        "{\"scope\":\"workspace-a\",\"actor\":\"dev-a\",\"seq\":1,\"deps\":{},\"key\":\"doc\",\"kind\":\"put\",\"value\":\"alpha\"},"
        "{\"scope\":\"workspace-a\",\"actor\":\"dev-b\",\"seq\":1,\"deps\":{},\"key\":\"doc\",\"kind\":\"put\",\"value\":\"beta\"},"
        "{\"scope\":\"workspace-a\",\"actor\":\"dev-a\",\"seq\":1,\"deps\":{},\"key\":\"doc\",\"kind\":\"put\",\"value\":\"alpha\"}"
        "]";

    uint64_t total_len = 0;
    assert(folio_c_submit_batch(&client, (const uint8_t *)batch1, strlen(batch1), &total_len, &err) == FOLIO_OK);
    assert(total_len > 0);

    /* Submitting a second batch while pending exists must return FOLIO_ERR_PENDING_EXISTS. */
    uint64_t dummy_len = 0;
    assert(folio_c_submit_batch(&client, (const uint8_t *)batch1, strlen(batch1), &dummy_len, &err) == FOLIO_ERR_PENDING_EXISTS);

    /* Read result in tiny 13-byte chunks AND full read; must match byte-for-byte without re-executing (ABI03). */
    folio_buf_t chunked = {0};
    assert(folio_c_read_result(&client, 13u, &chunked, &err) == FOLIO_OK);
    assert(chunked.len == (size_t)total_len);
    require_contains(&chunked, "\"alpha\"");
    require_contains(&chunked, "\"beta\"");

    folio_buf_t full = {0};
    assert(folio_c_read_result(&client, 4096u, &full, &err) == FOLIO_OK);
    assert(full.len == chunked.len);
    assert(memcmp(full.data, chunked.data, full.len) == 0);
    folio_buf_free(&chunked);
    folio_buf_free(&full);

    /* Commit once, verify progress shows committedBatches=1 and conflictKeys=1. */
    assert(folio_c_commit(&client, &err) == FOLIO_OK);
    assert(folio_c_commit(&client, &err) == FOLIO_ERR_NO_PENDING);

    folio_buf_t progress = {0};
    assert(folio_c_read_progress(&client, 17u, &progress, &err) == FOLIO_OK);
    require_contains(&progress, "\"committedBatches\":1");
    require_contains(&progress, "\"conflictKeys\":1");
    require_contains(&progress, "\"pending\":false");
    folio_buf_free(&progress);

    /* Submit and abort a candidate batch; committed state must not change. */
    const char *batch_abort =
        "[{\"scope\":\"workspace-a\",\"actor\":\"dev-a\",\"seq\":2,\"deps\":{\"dev-a\":1,\"dev-b\":1},\"key\":\"tmp\",\"kind\":\"put\",\"value\":\"discarded\"}]";
    assert(folio_c_submit_batch(&client, (const uint8_t *)batch_abort, strlen(batch_abort), &total_len, &err) == FOLIO_OK);
    assert(folio_c_abort(&client, &err) == FOLIO_OK);

    /* Persist committed state JSON before closing. */
    folio_buf_t persisted = {0};
    assert(folio_c_read_state(&client, 19u, &persisted, &err) == FOLIO_OK);
    require_contains(&persisted, "\"alpha\"");
    require_contains(&persisted, "\"beta\"");
    assert(strstr((const char *)persisted.data, "discarded") == NULL);

    /* Close instance and verify raw stale handle is rejected by core (ABI04). */
    assert(folio_c_close(&client, &err) == FOLIO_OK);
    uint64_t stale_written = 0, stale_total = 0;
    uint8_t tiny[8];
    int32_t stale_rc = folio_read_progress(raw_handle, 0, tiny, sizeof(tiny), &stale_written, &stale_total);
    assert(blood_last_trap_code() == 0);
    assert(stale_rc == FOLIO_ERR_INVALID_HANDLE);
    assert(folio_close(raw_handle) == FOLIO_ERR_INVALID_HANDLE);
    assert(blood_last_trap_code() == 0);

    /* Reopen from persisted state and resolve conflict. */
    folio_client_t reopened = {0};
    assert(folio_c_open_with_state(persisted.data, persisted.len, &reopened, &err) == FOLIO_OK);
    folio_buf_free(&persisted);

    const char *resolve_batch =
        "[{\"scope\":\"workspace-a\",\"actor\":\"dev-a\",\"seq\":2,\"deps\":{\"dev-a\":1,\"dev-b\":1},\"key\":\"doc\",\"kind\":\"resolve\",\"value\":\"merged\"}]";
    assert(folio_c_submit_batch(&reopened, (const uint8_t *)resolve_batch, strlen(resolve_batch), &total_len, &err) == FOLIO_OK);
    assert(folio_c_commit(&reopened, &err) == FOLIO_OK);

    folio_buf_t resolved_progress = {0};
    assert(folio_c_read_progress(&reopened, 32u, &resolved_progress, &err) == FOLIO_OK);
    require_contains(&resolved_progress, "\"conflictKeys\":0");
    require_contains(&resolved_progress, "\"committedBatches\":1");
    folio_buf_free(&resolved_progress);

    assert(folio_c_close(&reopened, &err) == FOLIO_OK);
    printf("[PASS] C instance tx, chunked reads, abort, stale-handle rejection, and reopen\n");
}

static void test_delta_and_covers(void) {
    folio_call_error_t err = {0};
    uint64_t repl_caps = FOLIO_CAP_DELTA_TX | FOLIO_CAP_CHECKPOINT_STREAM | FOLIO_CAP_REPLICATION;
    assert(folio_c_verify_abi(repl_caps, &err) == FOLIO_OK);

    folio_client_t client = {0};
    const char *restore_req = "{\"scope\":\"c-delta\",\"formatEpoch\":1}";
    assert(folio_c_restore_delta((const uint8_t *)restore_req, strlen(restore_req), &client, &err) == FOLIO_OK);

    const char *delta1 =
        "{\"batchId\":\"cb1\",\"expectedVector\":{},\"ops\":["
        "{\"scope\":\"c-delta\",\"actor\":\"a\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"v1\"},"
        "{\"scope\":\"c-delta\",\"actor\":\"a\",\"seq\":2,\"deps\":{\"a\":1},\"key\":\"k2\",\"kind\":\"put\",\"value\":\"v2\"}"
        "]}";
    uint64_t tot = 0;
    assert(folio_c_submit_delta(&client, (const uint8_t *)delta1, strlen(delta1), &tot, &err) == FOLIO_OK);
    folio_buf_t cand1 = {0};
    assert(folio_c_read_result(&client, 32u, &cand1, &err) == FOLIO_OK);
    require_contains(&cand1, "\"batchId\":\"cb1\"");
    require_contains(&cand1, "\"k1\"");
    folio_buf_free(&cand1);
    assert(folio_c_commit(&client, &err) == FOLIO_OK);

    const char *delta2 =
        "{\"batchId\":\"cb2\",\"expectedVector\":{\"a\":2},\"ops\":["
        "{\"scope\":\"c-delta\",\"actor\":\"a\",\"seq\":3,\"deps\":{\"a\":2},\"key\":\"k2\",\"kind\":\"put\",\"value\":\"v2-next\"}"
        "]}";
    assert(folio_c_submit_delta(&client, (const uint8_t *)delta2, strlen(delta2), &tot, &err) == FOLIO_OK);
    folio_buf_t cand2 = {0};
    assert(folio_c_read_result(&client, 32u, &cand2, &err) == FOLIO_OK);
    assert(strstr((const char *)cand2.data, "\"k1\"") == NULL);
    require_contains(&cand2, "\"k2\"");
    folio_buf_free(&cand2);
    assert(folio_c_commit(&client, &err) == FOLIO_OK);

    const char *cov_req =
        "{\"have\":{\"scope\":\"c-delta\",\"formatEpoch\":1,\"vector\":{\"a\":3}},"
        "\"need\":{\"scope\":\"c-delta\",\"formatEpoch\":1,\"vector\":{\"a\":2}}}";
    folio_buf_t cov_out = {0};
    assert(folio_c_covers((const uint8_t *)cov_req, strlen(cov_req), &cov_out, &err) == FOLIO_OK);
    require_contains(&cov_out, "\"covers\":true");
    folio_buf_free(&cov_out);

    assert(folio_c_close(&client, &err) == FOLIO_OK);
    printf("[PASS] C v1.1 delta tx, changed-only output, and covers()\n");
}

static int run_parity(const char *scope, const char *ops_path) {
    FILE *fp = fopen(ops_path, "rb");
    if (fp == NULL) {
        fprintf(stderr, "cannot open ops file: %s\n", ops_path);
        return 2;
    }
    if (fseek(fp, 0, SEEK_END) != 0) {
        fclose(fp);
        return 2;
    }
    long fsize = ftell(fp);
    if (fsize < 0 || fseek(fp, 0, SEEK_SET) != 0) {
        fclose(fp);
        return 2;
    }
    uint8_t *ops = (uint8_t *)malloc((size_t)fsize + 1u);
    if (ops == NULL) {
        fclose(fp);
        return 2;
    }
    size_t nread = fread(ops, 1u, (size_t)fsize, fp);
    fclose(fp);
    if (nread != (size_t)fsize) {
        free(ops);
        return 2;
    }

    folio_call_error_t err = {0};
    folio_client_t client = {0};
    int32_t rc = folio_c_open(scope, &client, &err);
    if (rc != FOLIO_OK) {
        free(ops);
        fprintf(stderr, "open failed: %s\n", folio_status_name(rc));
        return 1;
    }

    uint64_t total_len = 0;
    rc = folio_c_submit_batch(&client, ops, nread, &total_len, &err);
    free(ops);
    if (rc != FOLIO_OK) {
        folio_c_close(&client, &err);
        fprintf(stderr, "submit failed: %s\n", folio_status_name(rc));
        return 1;
    }

    folio_buf_t res = {0};
    rc = folio_c_read_result(&client, 64u, &res, &err);
    if (rc != FOLIO_OK || res.len != (size_t)total_len) {
        folio_buf_free(&res);
        folio_c_close(&client, &err);
        fprintf(stderr, "read_result failed: %s\n", folio_status_name(rc));
        return 1;
    }
    folio_buf_free(&res);

    rc = folio_c_commit(&client, &err);
    if (rc != FOLIO_OK) {
        folio_c_close(&client, &err);
        fprintf(stderr, "commit failed: %s\n", folio_status_name(rc));
        return 1;
    }

    folio_buf_t state = {0};
    folio_buf_t progress = {0};
    rc = folio_c_read_state(&client, 64u, &state, &err);
    if (rc != FOLIO_OK) {
        folio_buf_free(&state);
        folio_c_close(&client, &err);
        return 1;
    }
    rc = folio_c_read_progress(&client, 64u, &progress, &err);
    if (rc != FOLIO_OK) {
        folio_buf_free(&state);
        folio_buf_free(&progress);
        folio_c_close(&client, &err);
        return 1;
    }

    printf("{\"state\":%.*s,\"progress\":%.*s}\n",
           (int)state.len, (const char *)state.data,
           (int)progress.len, (const char *)progress.data);
    folio_buf_free(&state);
    folio_buf_free(&progress);
    folio_c_close(&client, &err);
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 4 && strcmp(argv[1], "--parity") == 0) {
        return run_parity(argv[2], argv[3]);
    }
    test_abi_negotiation();
    test_stateless_reduce_and_resize();
    test_instance_lifecycle_chunked_and_reopen();
    test_delta_and_covers();
    const char *cfg = "{\"binding\":\"test\",\"policyEpoch\":1,\"targets\":[{\"scope\":\"P\",\"required\":null}],\"durableState\":[],\"budget\":{\"maxBatchBytes\":512,\"maxStagedBytes\":512,\"maxInFlightBytes\":512}}";
    const char *next = "{\"kind\":\"next\",\"now\":0}";
    folio_client_t planner;
    folio_buf_t result;
    assert(folio_c_planner_open((const uint8_t *)cfg, strlen(cfg), &planner, NULL) == FOLIO_OK);
    assert(folio_c_planner_command(&planner, (const uint8_t *)next, strlen(next), &result, NULL) == FOLIO_OK);
    require_contains(&result, "unknown_target");
    folio_buf_free(&result);
    assert(folio_c_planner_close(&planner, NULL) == FOLIO_OK);
    assert(folio_c_planner_close(&planner, NULL) == FOLIO_OK);
    printf("[PASS] C planner/1 unknown target and close\n");
    printf("ALL C ABI TESTS PASSED\n");
    return 0;
}
