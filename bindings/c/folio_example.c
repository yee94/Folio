#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "folio_consumer.h"

int main(void) {
    folio_call_error_t err = {0};
    folio_client_t client = {0};

    int32_t rc = folio_c_open("notes-demo", &client, &err);
    if (rc != FOLIO_OK) {
        fprintf(stderr, "open failed: %s (trap=%d %s)\n",
                folio_status_name(rc), err.trap_code, err.trap_msg ? err.trap_msg : "");
        return 1;
    }

    const char *ops =
        "[{\"scope\":\"notes-demo\",\"actor\":\"mac\",\"seq\":1,\"deps\":{},"
        "\"key\":\"hello.md\",\"kind\":\"put\",\"value\":\"Hello from C consumer\"}]";

    uint64_t total_len = 0;
    rc = folio_c_submit_batch(&client, (const uint8_t *)ops, strlen(ops), &total_len, &err);
    if (rc != FOLIO_OK) {
        fprintf(stderr, "submit failed: %s\n", folio_status_name(rc));
        folio_c_close(&client, &err);
        return 1;
    }

    folio_buf_t result = {0};
    rc = folio_c_read_result(&client, 64u, &result, &err);
    if (rc != FOLIO_OK) {
        fprintf(stderr, "read_result failed: %s\n", folio_status_name(rc));
        folio_c_close(&client, &err);
        return 1;
    }
    printf("staged result (%zu bytes): %.*s\n", result.len, (int)result.len, (const char *)result.data);
    folio_buf_free(&result);

    rc = folio_c_commit(&client, &err);
    if (rc != FOLIO_OK) {
        fprintf(stderr, "commit failed: %s\n", folio_status_name(rc));
        folio_c_close(&client, &err);
        return 1;
    }

    folio_buf_t progress = {0};
    rc = folio_c_read_progress(&client, 64u, &progress, &err);
    if (rc != FOLIO_OK) {
        fprintf(stderr, "read_progress failed: %s\n", folio_status_name(rc));
        folio_c_close(&client, &err);
        return 1;
    }
    printf("progress: %.*s\n", (int)progress.len, (const char *)progress.data);
    folio_buf_free(&progress);

    folio_c_close(&client, &err);
    return 0;
}
