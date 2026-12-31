#!/usr/bin/env python3
"""Standalone black-box E2E test suite for the compiled Folio server (build/folio-server).

Uses Python standard library only. Launches the server as an external process
configured solely via FOLIO_* environment variables (never Bun in-process).
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import http.client
import json
import os
from pathlib import Path
import queue
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from typing import Any, Callable
import urllib.parse


HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
LOOPBACK_URL_RE = re.compile(r"^http://127\.0\.0\.1:\d+$")


def sha256_hex(data: bytes | str) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return hashlib.sha256(raw).hexdigest()


def rand_token() -> str:
    return secrets.token_hex(32)


def default_server_binary() -> Path:
    repo_root = Path(__file__).resolve().parent.parent
    name = "folio-server.exe" if os.name == "nt" else "folio-server"
    return repo_root / "build" / name


@dataclass
class HttpResponse:
    method: str
    url: str
    status: int
    headers: dict[str, str]
    body: bytes

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")

    def json(self) -> Any:
        try:
            return json.loads(self.body.decode("utf-8"))
        except Exception as exc:
            snippet = self.text[:400]
            raise AssertionError(
                f"Expected JSON body from {self.method} {self.url} "
                f"(status {self.status}), got: {snippet!r}"
            ) from exc


def http_request(
    base_url: str,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    json_body: Any = None,
    timeout: float = 15.0,
) -> HttpResponse:
    parsed = urllib.parse.urlsplit(base_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)

    req_headers: dict[str, str] = {"Connection": "close"}
    if headers:
        req_headers.update(headers)

    payload: bytes | None = body
    if json_body is not None:
        payload = json.dumps(json_body).encode("utf-8")
        if not any(k.lower() == "content-type" for k in req_headers):
            req_headers["Content-Type"] = "application/json"

    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        conn.request(method, path, body=payload, headers=req_headers)
        resp = conn.getresponse()
        resp_body = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return HttpResponse(
            method=method,
            url=f"{base_url}{path}",
            status=resp.status,
            headers=resp_headers,
            body=resp_body,
        )
    finally:
        conn.close()


def http_request_chunked(
    base_url: str,
    method: str,
    path: str,
    chunks: list[bytes],
    *,
    headers: dict[str, str] | None = None,
    chunk_delay: float = 0.0,
    timeout: float = 15.0,
) -> HttpResponse:
    """Send an HTTP/1.1 Transfer-Encoding: chunked request without Content-Length."""
    parsed = urllib.parse.urlsplit(base_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 80

    req_headers: dict[str, str] = {
        "Connection": "close",
        "Transfer-Encoding": "chunked",
    }
    if headers:
        for k, v in headers.items():
            if k.lower() != "content-length":
                req_headers[k] = v

    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        conn.putrequest(method, path)
        for k, v in req_headers.items():
            conn.putheader(k, v)
        conn.endheaders()

        aborted_early = False
        try:
            for idx, chunk in enumerate(chunks):
                if idx > 0 and chunk_delay > 0:
                    time.sleep(chunk_delay)
                if not chunk:
                    continue
                frame = f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n"
                conn.send(frame)
            conn.send(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError, OSError):
            # Server may legitimately reject (e.g., 413/507) and close before all chunks finish.
            aborted_early = True

        try:
            resp = conn.getresponse()
            resp_body = resp.read()
        except Exception as exc:
            raise AssertionError(
                f"Chunked {method} {base_url}{path} failed to read response "
                f"(aborted_early={aborted_early}): {exc}"
            ) from exc

        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return HttpResponse(
            method=method,
            url=f"{base_url}{path}",
            status=resp.status,
            headers=resp_headers,
            body=resp_body,
        )
    finally:
        conn.close()


def expect_status(res: HttpResponse, expected: int, label: str = "") -> HttpResponse:
    if res.status != expected:
        prefix = f"[{label}] " if label else ""
        raise AssertionError(
            f"{prefix}{res.method} {res.url}: expected HTTP {expected}, "
            f"got {res.status}; body={res.text[:500]!r}"
        )
    return res


def expect_error(
    res: HttpResponse, expected_status: int, expected_code: str, label: str = ""
) -> dict[str, Any]:
    expect_status(res, expected_status, label)
    data = res.json()
    if not isinstance(data, dict):
        raise AssertionError(f"Expected error JSON object, got {type(data).__name__}: {data!r}")
    actual_code = data.get("error")
    if actual_code != expected_code:
        prefix = f"[{label}] " if label else ""
        raise AssertionError(
            f"{prefix}{res.method} {res.url}: expected error={expected_code!r}, "
            f"got {actual_code!r}; full={data!r}"
        )
    return data


def expect_security_headers(res: HttpResponse, sent_request_id: str | None = None) -> None:
    req_id = res.headers.get("x-request-id")
    if not req_id:
        raise AssertionError(
            f"{res.method} {res.url}: missing x-request-id header; headers={res.headers!r}"
        )
    if sent_request_id is not None and req_id != sent_request_id:
        raise AssertionError(
            f"{res.method} {res.url}: expected echoed x-request-id={sent_request_id!r}, got {req_id!r}"
        )
    nosniff = res.headers.get("x-content-type-options", "").lower()
    if nosniff != "nosniff":
        raise AssertionError(
            f"{res.method} {res.url}: expected x-content-type-options='nosniff', got {nosniff!r}"
        )
    cache_ctrl = res.headers.get("cache-control", "").lower()
    if "no-store" not in cache_ctrl:
        raise AssertionError(
            f"{res.method} {res.url}: expected cache-control containing 'no-store', got {cache_ctrl!r}"
        )


def create_space(
    base_url: str,
    admin_token: str,
    body: dict[str, Any],
    extra_headers: dict[str, str] | None = None,
) -> HttpResponse:
    headers = {"Authorization": f"Bearer {admin_token}"}
    if extra_headers:
        headers.update(extra_headers)
    return http_request(base_url, "POST", "/v1/spaces", headers=headers, json_body=body)


def put_block(
    base_url: str,
    space: str,
    space_token: str,
    data: bytes,
    kind: str | None,
    *,
    id_override: str | None = None,
    extra_headers: dict[str, str] | None = None,
) -> HttpResponse:
    block_id = id_override if id_override is not None else sha256_hex(data)
    headers: dict[str, str] = {"Authorization": f"Bearer {space_token}"}
    if kind is not None:
        headers["x-folio-kind"] = kind
    if extra_headers:
        headers.update(extra_headers)
    return http_request(
        base_url,
        "PUT",
        f"/v1/spaces/{space}/blocks/{block_id}",
        headers=headers,
        body=data,
    )


class ServerProcess:
    """Manages an external Folio server subprocess with clean env and bounded startup."""

    def __init__(
        self,
        server_cmd: list[str],
        data_dir: Path,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        admin_token: str | None = None,
        admin_port: int | None = None,
        admin_host: str = "127.0.0.1",
        require_existing_identity: bool = False,
        strip_path: bool = False,
        startup_timeout: float = 15.0,
    ) -> None:
        self.server_cmd = list(server_cmd)
        self.data_dir = Path(data_dir)
        self.host = host
        self.port = port
        self.admin_token = admin_token
        self.admin_port = admin_port
        self.admin_host = admin_host
        self.require_existing_identity = require_existing_identity
        self.strip_path = strip_path
        self.startup_timeout = startup_timeout

        self._secret_dir: Path | None = None
        self.proc: subprocess.Popen[bytes] | None = None
        self._stdout_queue: queue.Queue[str | None] = queue.Queue()
        self._stderr_lines: list[str] = []
        self._stderr_lock = threading.Lock()

        self.ready_line: str = ""
        self.startup: dict[str, Any] = {}
        self.url: str = ""
        self.admin_url: str | None = None
        self.instance_fingerprint: str = ""

    def _build_env(self) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("FOLIO_")}
        if self.strip_path:
            env["PATH"] = ""
        env["FOLIO_DIR"] = str(self.data_dir)
        env["FOLIO_HOST"] = self.host
        env["FOLIO_PORT"] = str(self.port)
        if self.admin_token is not None:
            self._secret_dir = Path(tempfile.mkdtemp(prefix="folio-secret-"))
            token_file = self._secret_dir / "admin.token"
            token_file.write_text(self.admin_token + "\n", encoding="utf-8")
            if os.name != "nt":
                os.chmod(token_file, 0o600)
            env["FOLIO_ADMIN_TOKEN_FILE"] = str(token_file)
        if self.admin_port is not None:
            env["FOLIO_ADMIN_PORT"] = str(self.admin_port)
            env["FOLIO_ADMIN_HOST"] = self.admin_host
        if self.require_existing_identity:
            env["FOLIO_REQUIRE_EXISTING_IDENTITY"] = "1"
        return env

    def _pump_stdout(self, pipe: Any) -> None:
        try:
            for raw in iter(pipe.readline, b""):
                self._stdout_queue.put(raw.decode("utf-8", errors="replace"))
        finally:
            self._stdout_queue.put(None)

    def _pump_stderr(self, pipe: Any) -> None:
        for raw in iter(pipe.readline, b""):
            with self._stderr_lock:
                self._stderr_lines.append(raw.decode("utf-8", errors="replace"))

    def stderr_text(self) -> str:
        with self._stderr_lock:
            return "".join(self._stderr_lines)

    def start(self) -> "ServerProcess":
        env = self._build_env()
        self.proc = subprocess.Popen(
            self.server_cmd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert self.proc.stdout is not None and self.proc.stderr is not None
        threading.Thread(target=self._pump_stdout, args=(self.proc.stdout,), daemon=True).start()
        threading.Thread(target=self._pump_stderr, args=(self.proc.stderr,), daemon=True).start()

        deadline = time.monotonic() + self.startup_timeout
        line: str | None = None
        while time.monotonic() < deadline:
            remaining = max(0.05, deadline - time.monotonic())
            try:
                item = self._stdout_queue.get(timeout=remaining)
            except queue.Empty:
                break
            if item is None:
                break
            if item.strip():
                line = item
                break

        if line is None:
            rc = self.proc.poll()
            self.stop()
            raise RuntimeError(
                f"Server {self.server_cmd!r} failed to emit startup JSON line "
                f"(exit={rc}, stderr={self.stderr_text()[:600]!r})"
            )

        self.ready_line = line
        if self.admin_token and self.admin_token in line:
            self.stop()
            raise AssertionError("Startup stdout line leaked admin token!")

        try:
            startup = json.loads(line.strip())
        except Exception as exc:
            self.stop()
            raise AssertionError(
                f"Invalid startup JSON line {line!r}; stderr={self.stderr_text()[:400]!r}"
            ) from exc

        if startup.get("event") != "listening":
            self.stop()
            raise AssertionError(f"Expected startup event='listening', got {startup!r}")
        url = startup.get("url", "")
        if not isinstance(url, str) or not LOOPBACK_URL_RE.match(url):
            self.stop()
            raise AssertionError(f"Invalid startup url {url!r} in {startup!r}")
        fp = startup.get("instanceFingerprint", "")
        if not isinstance(fp, str) or not HEX64_RE.match(fp):
            self.stop()
            raise AssertionError(f"Invalid startup instanceFingerprint {fp!r} in {startup!r}")
        if startup.get("adminEnabled") is not bool(self.admin_token):
            self.stop()
            raise AssertionError(
                f"Expected adminEnabled={bool(self.admin_token)}, got {startup.get('adminEnabled')!r}"
            )
        admin_url = startup.get("adminUrl")
        if self.admin_port is not None:
            if not isinstance(admin_url, str) or not LOOPBACK_URL_RE.match(admin_url):
                self.stop()
                raise AssertionError(f"Expected valid adminUrl in {startup!r}")
        else:
            if admin_url is not None:
                self.stop()
                raise AssertionError(f"Unexpected adminUrl={admin_url!r} when adminPort unset")

        self.startup = startup
        self.url = url
        self.admin_url = admin_url
        self.instance_fingerprint = fp
        return self

    def stop(self) -> None:
        if self.proc is not None:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=5.0)
            self.proc = None
        if self._secret_dir is not None:
            shutil.rmtree(self._secret_dir, ignore_errors=True)
            self._secret_dir = None

    def __enter__(self) -> "ServerProcess":
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()


class TestContext:
    def __init__(self, server_cmd: list[str], *, strip_path: bool = False) -> None:
        self.server_cmd = server_cmd
        self.strip_path = strip_path
        self._temp_dirs: list[Path] = []
        self._servers: list[ServerProcess] = []

    def temp_dir(self, prefix: str = "folio-srv-test-") -> Path:
        d = Path(tempfile.mkdtemp(prefix=prefix))
        self._temp_dirs.append(d)
        return d

    def start_server(self, data_dir: Path, **kwargs: Any) -> ServerProcess:
        kwargs.setdefault("strip_path", self.strip_path)
        srv = ServerProcess(self.server_cmd, data_dir, **kwargs)
        srv.start()
        self._servers.append(srv)
        return srv

    def cleanup(self) -> None:
        while self._servers:
            self._servers.pop().stop()
        while self._temp_dirs:
            shutil.rmtree(self._temp_dirs.pop(), ignore_errors=True)


# ---------------------------------------------------------------------------
# Test Cases
# ---------------------------------------------------------------------------


def test_public_endpoints_and_headers(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    req_id = "trace-health-001"
    h = expect_status(
        http_request(srv.url, "GET", "/healthz", headers={"x-request-id": req_id}),
        200,
        "GET /healthz",
    )
    expect_security_headers(h, sent_request_id=req_id)
    hj = h.json()
    assert hj.get("ok") is True and hj.get("status") == "alive", hj

    r = expect_status(http_request(srv.url, "GET", "/readyz"), 200, "GET /readyz")
    expect_security_headers(r)
    rj = r.json()
    assert rj.get("ok") is True and rj.get("ready") is True, rj
    assert rj.get("instanceFingerprint") == srv.instance_fingerprint, rj
    assert rj.get("protocolVersion") == 1, rj
    assert 1 in (rj.get("supportedProtocols") or []), rj
    assert set(rj.get("modes") or []) == {"hosted", "journal", "peer"}, rj

    info = expect_status(http_request(srv.url, "GET", "/v1/info"), 200, "GET /v1/info")
    expect_security_headers(info)
    ij = info.json()
    assert ij.get("instanceFingerprint") == srv.instance_fingerprint, ij
    assert ij.get("protocolVersion") == 1, ij
    assert 1 in (ij.get("supportedProtocols") or []), ij
    assert set(ij.get("modes") or []) == {"hosted", "journal", "peer"}, ij
    assert isinstance(ij.get("version"), str) and len(ij["version"]) > 0, ij

    # Method validation & unknown route
    expect_error(http_request(srv.url, "POST", "/healthz"), 405, "method_not_allowed", "POST /healthz")
    expect_error(http_request(srv.url, "POST", "/readyz"), 405, "method_not_allowed", "POST /readyz")
    expect_error(http_request(srv.url, "DELETE", "/v1/info"), 405, "method_not_allowed", "DELETE /v1/info")
    expect_error(http_request(srv.url, "GET", "/v1/does-not-exist"), 404, "not_found", "unknown route")


def test_core_blob_store_contract(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    space_token = rand_token()
    create_res = expect_status(
        create_space(
            srv.url,
            admin_token,
            {
                "space": "notes_main-01",
                "tokenHash": sha256_hex(space_token),
                "mode": "hosted",
                "maxBytes": 1024 * 1024,
            },
        ),
        201,
        "create hosted space",
    )
    created = create_res.json()
    assert created["space"] == "notes_main-01", created
    assert created["mode"] == "hosted", created
    assert created["maxBytes"] == 1024 * 1024, created
    assert created["policyVersion"] == 1, created
    assert created["status"] == "active", created
    assert created["usedBytes"] == 0, created
    assert created["blockCount"] == 0, created
    assert created["overQuota"] is False, created

    # Upload 3 blocks of different kinds + 1 empty block in deterministic order
    b1 = b"snapshot-ciphertext-payload-1"
    b2 = b"journal-ciphertext-payload-2222"
    b3 = bytes([0, 1, 2, 254, 255, 42])
    b_empty = b""

    expect_status(put_block(srv.url, "notes_main-01", space_token, b1, "snapshot"), 201, "put b1")
    expect_status(put_block(srv.url, "notes_main-01", space_token, b2, "journal"), 201, "put b2")
    expect_status(put_block(srv.url, "notes_main-01", space_token, b3, "blob"), 201, "put b3")
    expect_status(put_block(srv.url, "notes_main-01", space_token, b_empty, "blob"), 201, "put empty")

    # Exact contract response shape and deterministic insertion order
    list_res = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/notes_main-01/blocks",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        200,
        "list blocks",
    )
    expected_blocks = {
        "blocks": [
            {"id": sha256_hex(b1), "kind": "snapshot", "size": len(b1)},
            {"id": sha256_hex(b2), "kind": "journal", "size": len(b2)},
            {"id": sha256_hex(b3), "kind": "blob", "size": len(b3)},
            {"id": sha256_hex(b_empty), "kind": "blob", "size": 0},
        ]
    }
    assert list_res.json() == expected_blocks, f"got {list_res.json()!r}, want {expected_blocks!r}"

    # Read back exact wire bytes (binary + empty)
    get_res = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/notes_main-01/blocks/{sha256_hex(b3)}",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        200,
        "get binary block",
    )
    expect_security_headers(get_res)
    assert get_res.headers.get("x-folio-kind") == "blob", get_res.headers
    assert get_res.headers.get("content-type", "").startswith("application/octet-stream"), get_res.headers
    assert get_res.body == b3, f"binary body mismatch: {get_res.body!r}"

    get_empty = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/notes_main-01/blocks/{sha256_hex(b_empty)}",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        200,
        "get empty block",
    )
    assert get_empty.headers.get("x-folio-kind") == "blob", get_empty.headers
    assert get_empty.body == b"", f"expected empty body, got {get_empty.body!r}"

    # Reject hash mismatch, invalid kind, missing kind, invalid block id
    expect_error(
        put_block(srv.url, "notes_main-01", space_token, b1, "snapshot", id_override=sha256_hex(b2)),
        400,
        "hash_mismatch",
        "hash mismatch",
    )
    expect_error(
        put_block(srv.url, "notes_main-01", space_token, b1, "unknown"),
        400,
        "invalid_kind",
        "invalid kind",
    )
    expect_error(
        put_block(srv.url, "notes_main-01", space_token, b1, None),
        400,
        "invalid_kind",
        "missing kind",
    )
    expect_error(
        put_block(srv.url, "notes_main-01", space_token, b1, "journal", id_override="NOT-A-VALID-SHA256"),
        400,
        "invalid_block_id",
        "invalid block id",
    )

    # Idempotent re-PUT returns 200; conflicting kind returns 409 kind_conflict
    dup_res = expect_status(
        put_block(srv.url, "notes_main-01", space_token, b1, "snapshot"),
        200,
        "idempotent re-PUT",
    )
    assert dup_res.json().get("created") is False, dup_res.json()
    expect_error(
        put_block(srv.url, "notes_main-01", space_token, b1, "journal"),
        409,
        "kind_conflict",
        "kind conflict",
    )

    # Missing block GET / DELETE -> 404 block_not_found
    missing_id = "0" * 64
    expect_error(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/notes_main-01/blocks/{missing_id}",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        404,
        "block_not_found",
        "get missing block",
    )
    expect_error(
        http_request(
            srv.url,
            "DELETE",
            f"/v1/spaces/notes_main-01/blocks/{missing_id}",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        404,
        "block_not_found",
        "delete missing block",
    )

    # Bulk space DELETE with invalid filter -> 400; with filter=all -> clears all blocks
    expect_error(
        http_request(
            srv.url,
            "DELETE",
            "/v1/spaces/notes_main-01/blocks?filter=bogus",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        400,
        "invalid_filter",
        "bulk delete invalid filter",
    )
    bulk_del = expect_status(
        http_request(
            srv.url,
            "DELETE",
            "/v1/spaces/notes_main-01/blocks?filter=all",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        200,
        "bulk delete all",
    ).json()
    assert bulk_del["purgedBlocks"] == 4, bulk_del
    assert bulk_del["usedBytes"] == 0 and bulk_del["blockCount"] == 0, bulk_del
    after_bulk = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/notes_main-01/blocks",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        200,
        "list after bulk delete",
    ).json()
    assert after_bulk == {"blocks": []}, after_bulk


def test_isolation_and_path_security(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    token_a = rand_token()
    token_b = rand_token()
    expect_status(
        create_space(
            srv.url,
            admin_token,
            {"space": "tenantA_notes", "tokenHash": sha256_hex(token_a), "mode": "hosted", "maxBytes": 1000},
        ),
        201,
        "create tenantA",
    )
    expect_status(
        create_space(
            srv.url,
            admin_token,
            {"space": "tenantB_notes", "tokenHash": sha256_hex(token_b), "mode": "hosted", "maxBytes": 1000},
        ),
        201,
        "create tenantB",
    )

    # Missing token -> 401
    expect_error(
        http_request(srv.url, "GET", "/v1/spaces/tenantA_notes/blocks"),
        401,
        "unauthorized",
        "missing space token",
    )

    # Cross-space auth fails with identical 401 as nonexistent space (no existence leak)
    wrong_existing = http_request(
        srv.url,
        "GET",
        "/v1/spaces/tenantB_notes/blocks",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    wrong_missing = http_request(
        srv.url,
        "GET",
        "/v1/spaces/does_not_exist/blocks",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    err_existing = expect_error(wrong_existing, 401, "unauthorized", "cross-space auth")
    err_missing = expect_error(wrong_missing, 401, "unauthorized", "missing-space auth")
    assert err_existing.get("message") == err_missing.get("message"), (
        f"Space existence leak: existing={err_existing!r} vs missing={err_missing!r}"
    )

    # Same block uploaded to both spaces -> independent storage & deletion
    shared_bytes = b"identical-ciphertext-bytes-123456"
    expect_status(put_block(srv.url, "tenantA_notes", token_a, shared_bytes, "journal"), 201, "put A")
    expect_status(put_block(srv.url, "tenantB_notes", token_b, shared_bytes, "journal"), 201, "put B")

    expect_status(
        http_request(
            srv.url,
            "DELETE",
            f"/v1/spaces/tenantA_notes/blocks/{sha256_hex(shared_bytes)}",
            headers={"Authorization": f"Bearer {token_a}"},
        ),
        200,
        "delete A",
    )
    get_b = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/tenantB_notes/blocks/{sha256_hex(shared_bytes)}",
            headers={"Authorization": f"Bearer {token_b}"},
        ),
        200,
        "get B after delete A",
    )
    assert get_b.body == shared_bytes, f"space B bytes corrupted: {get_b.body!r}"

    # Traversal / dot segments must never match a valid space route (400 raw or 404 if normalized)
    for traversal_path in ("/v1/spaces/../blocks", "/v1/spaces/%2e%2e/blocks"):
        res = http_request(
            srv.url,
            "GET",
            traversal_path,
            headers={"Authorization": f"Bearer {token_a}"},
        )
        assert res.status in (400, 404), (
            f"Path traversal {traversal_path!r} must be rejected with 400 or 404, "
            f"got {res.status} ({res.text[:200]!r})"
        )

    # Encoded slash & invalid scope IDs are rejected with 400
    for bad_path in (
        "/v1/spaces/a%2Fb/blocks",
        f"/v1/spaces/{'a' * 97}/blocks",
        "/v1/spaces/bad.space/blocks",
    ):
        res = http_request(
            srv.url,
            "GET",
            bad_path,
            headers={"Authorization": f"Bearer {token_a}"},
        )
        expect_status(res, 400, f"bad space path {bad_path}")


def test_listeners_admin_disabled_and_split(ctx: TestContext) -> None:
    # 1. Admin unconfigured -> all admin endpoints return 404
    d1 = ctx.temp_dir()
    srv_no_admin = ctx.start_server(d1, admin_token=None)
    assert srv_no_admin.startup["adminEnabled"] is False
    expect_status(http_request(srv_no_admin.url, "GET", "/readyz"), 200, "sync-only readyz")
    expect_status(
        http_request(
            srv_no_admin.url,
            "POST",
            "/v1/spaces",
            json_body={"space": "s1", "tokenHash": sha256_hex("x"), "mode": "hosted", "maxBytes": 100},
        ),
        404,
        "admin disabled POST /v1/spaces",
    )
    expect_status(
        http_request(srv_no_admin.url, "GET", "/v1/admin/overview"),
        404,
        "admin disabled GET /v1/admin/overview",
    )
    expect_status(
        http_request(srv_no_admin.url, "POST", "/v1/admin/gc"),
        404,
        "admin disabled POST /v1/admin/gc",
    )

    # 2. Separate admin listener -> strict listener isolation
    d2 = ctx.temp_dir()
    admin_token = rand_token()
    srv_split = ctx.start_server(d2, admin_token=admin_token, admin_port=0, admin_host="127.0.0.1")
    assert srv_split.admin_url is not None and srv_split.admin_url != srv_split.url

    space_token = rand_token()
    # Sync listener refuses admin routes
    expect_status(
        create_space(
            srv_split.url,
            admin_token,
            {"space": "s1", "tokenHash": sha256_hex(space_token), "mode": "hosted", "maxBytes": 1000},
        ),
        404,
        "sync listener rejects POST /v1/spaces",
    )
    expect_status(
        http_request(
            srv_split.url,
            "GET",
            "/v1/admin/overview",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        404,
        "sync listener rejects /v1/admin/overview",
    )

    # Admin listener accepts admin routes
    expect_status(
        create_space(
            srv_split.admin_url,
            admin_token,
            {"space": "s1", "tokenHash": sha256_hex(space_token), "mode": "hosted", "maxBytes": 1000},
        ),
        201,
        "admin listener creates space",
    )
    expect_status(
        http_request(
            srv_split.admin_url,
            "GET",
            "/v1/spaces/s1",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "admin listener gets space",
    )

    # Admin listener rejects sync routes
    expect_status(
        http_request(
            srv_split.admin_url,
            "GET",
            "/v1/spaces/s1/blocks",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        404,
        "admin listener rejects sync list",
    )
    expect_status(
        put_block(srv_split.admin_url, "s1", space_token, b"hello", "journal"),
        404,
        "admin listener rejects sync put",
    )
    expect_status(
        http_request(
            srv_split.admin_url,
            "GET",
            "/v1/spaces/s1/status",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        404,
        "admin listener rejects sync status",
    )

    # Sync listener accepts sync routes
    expect_status(
        put_block(srv_split.url, "s1", space_token, b"hello-split", "journal"),
        201,
        "sync listener put",
    )
    list_pub = expect_status(
        http_request(
            srv_split.url,
            "GET",
            "/v1/spaces/s1/blocks",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        200,
        "sync listener list",
    ).json()
    assert len(list_pub["blocks"]) == 1, list_pub
    st_pub = expect_status(
        http_request(
            srv_split.url,
            "GET",
            "/v1/spaces/s1/status",
            headers={"Authorization": f"Bearer {space_token}"},
        ),
        200,
        "sync listener status",
    ).json()
    assert st_pub["instanceFingerprint"] == srv_split.instance_fingerprint, st_pub

    # Both listeners report health/ready
    expect_status(http_request(srv_split.url, "GET", "/healthz"), 200, "sync healthz")
    expect_status(http_request(srv_split.admin_url, "GET", "/readyz"), 200, "admin readyz")


def test_admin_sessions_protocol_audit_redaction(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_canary = f"CANARY_ADMIN_{rand_token()}"
    space_canary = f"CANARY_SPACE_{rand_token()}"
    srv = ctx.start_server(d, admin_token=admin_canary)
    assert admin_canary not in srv.ready_line

    # Loopback without token rejected (and audited as denied)
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/overview",
            headers={"x-request-id": "req-denied-001"},
        ),
        401,
        "unauthorized",
        "admin overview without token",
    )

    # Create space with root admin + custom request id for audit lookup
    expect_status(
        create_space(
            srv.url,
            admin_canary,
            {
                "space": "sync_ok",
                "tokenHash": sha256_hex(space_canary),
                "mode": "hosted",
                "maxBytes": 4096,
            },
            extra_headers={"x-request-id": "req-create-sync-ok", "x-folio-protocol-version": "1"},
        ),
        201,
        "create sync_ok",
    )

    # Invalid TTL rejected
    expect_error(
        http_request(
            srv.url,
            "POST",
            "/v1/admin/sessions",
            headers={"Authorization": f"Bearer {admin_canary}"},
            json_body={"ttlMs": 0},
        ),
        400,
        "invalid_ttl",
        "invalid session ttlMs=0",
    )

    # Issue short-lived admin session (1200ms) and verify non-sliding expiration
    t0 = time.monotonic()
    sess_res = expect_status(
        http_request(
            srv.url,
            "POST",
            "/v1/admin/sessions",
            headers={"Authorization": f"Bearer {admin_canary}"},
            json_body={"ttlMs": 1200},
        ),
        201,
        "create short session",
    )
    sess = sess_res.json()
    assert isinstance(sess["id"], str) and sess["id"], sess
    assert isinstance(sess["token"], str) and len(sess["token"]) >= 32, sess
    assert sess["expiresAt"] - sess["createdAt"] == 1200, sess

    # Session listing exposes id without leaking token
    sess_list = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/sessions",
            headers={"Authorization": f"Bearer {admin_canary}"},
        ),
        200,
        "list sessions",
    )
    assert any(s["id"] == sess["id"] for s in sess_list.json()["sessions"]), sess_list.json()
    assert sess["token"] not in sess_list.text

    # Read midway (~500ms): succeeds and must NOT extend TTL
    time.sleep(0.5)
    expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/overview",
            headers={"Authorization": f"Bearer {sess['token']}"},
        ),
        200,
        "session valid before expiry",
    )

    # Wait past original 1200ms TTL (still <1200ms since last read) -> must be 401
    remaining_to_expire = (t0 + 1.35) - time.monotonic()
    if remaining_to_expire > 0:
        time.sleep(remaining_to_expire)
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/overview",
            headers={"Authorization": f"Bearer {sess['token']}"},
        ),
        401,
        "unauthorized",
        "session expired without sliding",
    )

    # Create second session and revoke it immediately
    sess2 = expect_status(
        http_request(
            srv.url,
            "POST",
            "/v1/admin/sessions",
            headers={"Authorization": f"Bearer {admin_canary}"},
            json_body={"ttlMs": 60000},
        ),
        201,
        "create session 2",
    ).json()
    expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/overview",
            headers={"Authorization": f"Bearer {sess2['token']}"},
        ),
        200,
        "session 2 valid",
    )
    revoke_res = expect_status(
        http_request(
            srv.url,
            "DELETE",
            f"/v1/admin/sessions/{sess2['id']}",
            headers={"Authorization": f"Bearer {admin_canary}"},
        ),
        200,
        "revoke session 2",
    ).json()
    assert revoke_res.get("revoked") is True and revoke_res.get("id") == sess2["id"], revoke_res
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/overview",
            headers={"Authorization": f"Bearer {sess2['token']}"},
        ),
        401,
        "unauthorized",
        "revoked session rejected",
    )
    # Double revoke -> 404 session_not_found
    expect_error(
        http_request(
            srv.url,
            "DELETE",
            f"/v1/admin/sessions/{sess2['id']}",
            headers={"Authorization": f"Bearer {admin_canary}"},
        ),
        404,
        "session_not_found",
        "double revoke session",
    )

    # Sync continues unaffected after admin session expiration/revocation
    expect_status(
        put_block(srv.url, "sync_ok", space_canary, b"still-syncing-fine", "journal"),
        201,
        "sync unaffected by admin session expiry/revocation",
    )

    # Incompatible protocol version rejected on admin writes (426)
    expect_error(
        create_space(
            srv.url,
            admin_canary,
            {"space": "v2_space", "tokenHash": sha256_hex(rand_token()), "mode": "hosted", "maxBytes": 100},
            extra_headers={"x-folio-protocol-version": "99"},
        ),
        426,
        "incompatible_version",
        "incompatible protocol version",
    )

    # Audit querying & filtering
    audit_all = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/audit?limit=50",
            headers={"Authorization": f"Bearer {admin_canary}"},
        ),
        200,
        "audit all",
    )
    entries = audit_all.json()["entries"]
    assert isinstance(entries, list) and len(entries) >= 3, entries

    audit_space = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/audit?space=sync_ok&action=space.create",
            headers={"Authorization": f"Bearer {admin_canary}"},
        ),
        200,
        "audit filter space+action",
    ).json()["entries"]
    assert len(audit_space) >= 1, audit_space
    assert all(e["space"] == "sync_ok" and e["action"] == "space.create" for e in audit_space), audit_space
    assert any(e["requestId"] == "req-create-sync-ok" for e in audit_space), audit_space

    audit_req = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/audit?requestId=req-denied-001&outcome=denied",
            headers={"Authorization": f"Bearer {admin_canary}"},
        ),
        200,
        "audit filter denied",
    ).json()["entries"]
    assert len(audit_req) == 1 and audit_req[0]["outcome"] == "denied", audit_req

    audit_lim = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/admin/audit?limit=2",
            headers={"Authorization": f"Bearer {admin_canary}"},
        ),
        200,
        "audit limit",
    ).json()["entries"]
    assert len(audit_lim) <= 2, audit_lim

    # Secret redaction across all endpoints & no space/path leak on public endpoints
    health_txt = http_request(srv.url, "GET", "/healthz").text
    ready_txt = http_request(srv.url, "GET", "/readyz").text
    info_txt = http_request(srv.url, "GET", "/v1/info").text
    overview_txt = http_request(
        srv.url, "GET", "/v1/admin/overview", headers={"Authorization": f"Bearer {admin_canary}"}
    ).text
    spaces_txt = http_request(
        srv.url, "GET", "/v1/spaces", headers={"Authorization": f"Bearer {admin_canary}"}
    ).text
    audit_txt = audit_all.text

    for label, txt in [
        ("healthz", health_txt),
        ("readyz", ready_txt),
        ("info", info_txt),
        ("overview", overview_txt),
        ("spaces", spaces_txt),
        ("audit", audit_txt),
    ]:
        for secret in (admin_canary, space_canary, sess["token"], sess2["token"]):
            assert secret not in txt, f"Secret leaked in {label} response!"

    for label, public_txt in [("healthz", health_txt), ("readyz", ready_txt), ("info", info_txt)]:
        assert "sync_ok" not in public_txt, f"Space name leaked in {label}"
        assert str(d) not in public_txt, f"Host path leaked in {label}"


def test_admin_controls_idempotency_policy_tombstones(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    token1 = rand_token()
    body = {"space": "work_space", "tokenHash": sha256_hex(token1), "mode": "hosted", "maxBytes": 200}

    c1 = expect_status(
        create_space(srv.url, admin_token, body, extra_headers={"Idempotency-Key": "req-1"}),
        201,
        "idempotent create #1",
    )
    assert c1.json().get("created") is True

    # Replay same Idempotency-Key with same body (different key ordering) -> replays 201
    reordered_body = {"maxBytes": 200, "mode": "hosted", "tokenHash": sha256_hex(token1), "space": "work_space"}
    c1_replay = expect_status(
        create_space(srv.url, admin_token, reordered_body, extra_headers={"Idempotency-Key": "req-1"}),
        201,
        "idempotent create replay",
    )
    assert c1_replay.json()["space"] == "work_space"

    # Replay same Idempotency-Key with different body -> 409 idempotency_conflict
    expect_error(
        create_space(
            srv.url,
            admin_token,
            {**body, "maxBytes": 999},
            extra_headers={"Idempotency-Key": "req-1"},
        ),
        409,
        "idempotency_conflict",
        "idempotency conflict on POST",
    )

    # Same space + same config without key -> idempotent 200 created=false
    c_same = expect_status(create_space(srv.url, admin_token, body), 200, "same space same config")
    assert c_same.json().get("created") is False, c_same.json()

    # Same space + different tokenHash -> 409 space_conflict
    expect_error(
        create_space(srv.url, admin_token, {**body, "tokenHash": sha256_hex(rand_token())}),
        409,
        "space_conflict",
        "space conflict",
    )

    # Upload 120 + 60 = 180 bytes
    b1 = bytes([7]) * 120
    b2 = bytes([9]) * 60
    expect_status(put_block(srv.url, "work_space", token1, b1, "snapshot"), 201, "put 120B")
    expect_status(put_block(srv.url, "work_space", token1, b2, "journal"), 201, "put 60B")

    # Suspend space -> blocks both reads and writes with 403 space_suspended, preserves data
    expect_status(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}", "Idempotency-Key": "patch-suspend-1"},
            json_body={"status": "suspended"},
        ),
        200,
        "suspend space",
    )
    # Replay same PATCH Idempotency-Key -> 200; conflict -> 409
    expect_status(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}", "Idempotency-Key": "patch-suspend-1"},
            json_body={"status": "suspended"},
        ),
        200,
        "replay PATCH idempotency",
    )
    expect_error(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}", "Idempotency-Key": "patch-suspend-1"},
            json_body={"status": "active"},
        ),
        409,
        "idempotency_conflict",
        "conflict PATCH idempotency",
    )

    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/work_space/blocks",
            headers={"Authorization": f"Bearer {token1}"},
        ),
        403,
        "space_suspended",
        "suspended space blocks list",
    )
    expect_error(
        put_block(srv.url, "work_space", token1, bytes([1]) * 10, "journal"),
        403,
        "space_suspended",
        "suspended space blocks put",
    )
    # Bad token on suspended space still returns 401 (never leaks suspended status)
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/work_space/blocks",
            headers={"Authorization": f"Bearer {rand_token()}"},
        ),
        401,
        "unauthorized",
        "wrong token on suspended space",
    )

    # Resume space -> data intact
    expect_status(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"status": "active"},
        ),
        200,
        "resume space",
    )
    after_resume = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/work_space/blocks",
            headers={"Authorization": f"Bearer {token1}"},
        ),
        200,
        "list after resume",
    ).json()
    assert len(after_resume["blocks"]) == 2, after_resume

    # Lower quota below current usage (180 -> 100)
    lowered = expect_status(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"maxBytes": 100, "expectedPolicyVersion": 1},
        ),
        200,
        "lower quota",
    ).json()
    assert lowered["overQuota"] is True, lowered
    assert lowered["policyVersion"] == 2, lowered

    # Stale expectedPolicyVersion rejected (409)
    expect_status(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"maxBytes": 150, "expectedPolicyVersion": 1},
        ),
        409,
        "stale expectedPolicyVersion",
    )

    # While over quota: new writes rejected (507), reads and deletes still allowed!
    expect_error(
        put_block(srv.url, "work_space", token1, bytes([3]) * 10, "journal"),
        507,
        "quota_exceeded",
        "write while over quota",
    )
    expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/work_space/blocks/{sha256_hex(b1)}",
            headers={"Authorization": f"Bearer {token1}"},
        ),
        200,
        "read while over quota",
    )
    del_b1 = expect_status(
        http_request(
            srv.url,
            "DELETE",
            f"/v1/spaces/work_space/blocks/{sha256_hex(b1)}",
            headers={"Authorization": f"Bearer {token1}"},
        ),
        200,
        "delete while over quota",
    ).json()
    assert del_b1.get("deleted") is True and del_b1.get("freedBytes") == 120, del_b1

    # Usage dropped to 60 <= 100 -> 30-byte write now succeeds!
    expect_status(
        put_block(srv.url, "work_space", token1, bytes([4]) * 30, "journal"),
        201,
        "write after freeing quota",
    )

    # Rotate space token -> old token immediately rejected, new token works
    token2 = rand_token()
    expect_status(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"tokenHash": sha256_hex(token2)},
        ),
        200,
        "rotate token",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/work_space/blocks",
            headers={"Authorization": f"Bearer {token1}"},
        ),
        401,
        "unauthorized",
        "old token after rotation",
    )
    expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/work_space/blocks",
            headers={"Authorization": f"Bearer {token2}"},
        ),
        200,
        "new token after rotation",
    )

    # Admin purge endpoint clears space blocks
    purge_res = expect_status(
        http_request(
            srv.url,
            "POST",
            "/v1/spaces/work_space/purge",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"filter": "all"},
        ),
        200,
        "admin purge all",
    ).json()
    assert purge_res["purgedBlocks"] == 2 and purge_res["usedBytes"] == 0, purge_res

    # Input validation error codes on POST /v1/spaces and missing-space 404s
    expect_error(
        http_request(
            srv.url,
            "POST",
            "/v1/spaces",
            headers={"Authorization": f"Bearer {admin_token}", "Content-Type": "application/json"},
            body=b"{not-json",
        ),
        400,
        "invalid_json",
        "malformed json body",
    )
    expect_error(
        create_space(srv.url, admin_token, {"space": "bad.id", "tokenHash": sha256_hex("x"), "mode": "hosted", "maxBytes": 100}),
        400,
        "invalid_space",
        "invalid space id",
    )
    expect_error(
        create_space(srv.url, admin_token, {"space": "ok_id", "tokenHash": "short", "mode": "hosted", "maxBytes": 100}),
        400,
        "invalid_token_hash",
        "invalid tokenHash",
    )
    expect_error(
        create_space(srv.url, admin_token, {"space": "ok_id", "tokenHash": sha256_hex("x"), "mode": "bogus", "maxBytes": 100}),
        400,
        "invalid_mode",
        "invalid mode",
    )
    expect_error(
        create_space(srv.url, admin_token, {"space": "ok_id", "tokenHash": sha256_hex("x"), "mode": "hosted", "maxBytes": -1}),
        400,
        "invalid_max_bytes",
        "negative maxBytes",
    )
    expect_error(
        http_request(
            srv.url,
            "PATCH",
            "/v1/spaces/no_such_space",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"maxBytes": 100},
        ),
        404,
        "space_not_found",
        "patch missing space",
    )
    expect_error(
        http_request(
            srv.url,
            "DELETE",
            "/v1/spaces/no_such_space",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        404,
        "space_not_found",
        "delete missing space",
    )

    # Space listing includes active space before delete
    spaces_list = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "list spaces",
    ).json()
    assert [s["space"] for s in spaces_list["spaces"]] == ["work_space"], spaces_list

    # Delete space -> token revoked, space ID tombstoned (cannot be reused!)
    del_space = expect_status(
        http_request(
            srv.url,
            "DELETE",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "delete space",
    ).json()
    assert del_space.get("deleted") is True and del_space.get("space") == "work_space", del_space

    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/work_space/blocks",
            headers={"Authorization": f"Bearer {token2}"},
        ),
        401,
        "unauthorized",
        "sync after space delete",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/work_space",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        404,
        "space_not_found",
        "get deleted space",
    )
    expect_error(
        create_space(
            srv.url,
            admin_token,
            {"space": "work_space", "tokenHash": sha256_hex(rand_token()), "mode": "hosted", "maxBytes": 1000},
        ),
        409,
        "space_deleted",
        "recreate tombstoned space",
    )


def test_journal_eviction_ttl_gc_and_chunked(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    j_token = rand_token()
    retention_ms = 2400
    create_res = expect_status(
        create_space(
            srv.url,
            admin_token,
            {
                "space": "runmark_journal",
                "tokenHash": sha256_hex(j_token),
                "mode": "journal",
                "maxBytes": 250,
                "maxBatchBytes": 120,
                "retentionMs": retention_ms,
            },
        ),
        201,
        "create journal space",
    ).json()
    assert create_res["maxBytes"] == 250, create_res
    assert create_res["maxBatchBytes"] == 120, create_res
    assert create_res["retentionMs"] == retention_ms, create_res

    # Disallows snapshot and blob
    expect_error(
        put_block(srv.url, "runmark_journal", j_token, bytes([1]) * 50, "snapshot"),
        403,
        "mode_disallows_kind",
        "journal disallows snapshot",
    )
    expect_error(
        put_block(srv.url, "runmark_journal", j_token, bytes([2]) * 50, "blob"),
        403,
        "mode_disallows_kind",
        "journal disallows blob",
    )

    # Rejects single batch > maxBatchBytes (Content-Length)
    expect_status(
        put_block(srv.url, "runmark_journal", j_token, bytes([3]) * 121, "journal"),
        413,
        "journal batch > maxBatchBytes",
    )

    # Upload 3 journal blocks of 100 bytes each under maxBytes=250:
    # b1 uploaded via chunked streaming (tests valid chunked PUT!),
    # b2 uploaded right after, then wait ~1.0s before b3 so b2 and b3 expire well apart.
    b1 = bytes([11]) * 100
    b2 = bytes([22]) * 100
    b3 = bytes([33]) * 100

    r1 = expect_status(
        http_request_chunked(
            srv.url,
            "PUT",
            f"/v1/spaces/runmark_journal/blocks/{sha256_hex(b1)}",
            [b1[:30], b1[30:75], b1[75:]],
            headers={"Authorization": f"Bearer {j_token}", "x-folio-kind": "journal"},
        ),
        201,
        "chunked put b1",
    )
    assert r1.json()["size"] == 100, r1.json()
    got_b1 = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/runmark_journal/blocks/{sha256_hex(b1)}",
            headers={"Authorization": f"Bearer {j_token}"},
        ),
        200,
        "read chunked b1",
    )
    assert got_b1.body == b1

    t_b2 = time.monotonic()
    r2_json = expect_status(
        put_block(srv.url, "runmark_journal", j_token, b2, "journal"),
        201,
        "put b2",
    ).json()
    b2_expires_at = r2_json["expiresAt"]
    assert isinstance(b2_expires_at, int) and b2_expires_at > 0, r2_json

    # Separate b2 and b3 by ~1.1s so b2 expires well before b3
    time.sleep(1.1)
    t_b3 = time.monotonic()
    r3_json = expect_status(
        put_block(srv.url, "runmark_journal", j_token, b3, "journal"),
        201,
        "put b3 (FIFO evicts b1)",
    ).json()
    assert r3_json["evictedBlocks"] == 1, r3_json

    # b1 is evicted, b2 and b3 remain in deterministic order
    list1 = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/runmark_journal/blocks",
            headers={"Authorization": f"Bearer {j_token}"},
        ),
        200,
        "list after FIFO eviction",
    ).json()
    assert [x["id"] for x in list1["blocks"]] == [sha256_hex(b2), sha256_hex(b3)], list1
    expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/runmark_journal/blocks/{sha256_hex(b1)}",
            headers={"Authorization": f"Bearer {j_token}"},
        ),
        404,
        "evicted b1 returns 404",
    )

    # Re-uploading b2 while still alive must NOT extend its expiry or double-count quota
    time.sleep(0.25)
    dup2 = expect_status(
        put_block(srv.url, "runmark_journal", j_token, b2, "journal"),
        200,
        "re-PUT b2",
    ).json()
    assert dup2["created"] is False, dup2
    assert dup2["expiresAt"] == b2_expires_at, (
        f"re-PUT extended b2 expiresAt: got {dup2['expiresAt']}, expected {b2_expires_at}"
    )

    # Chunked stream without Content-Length exceeding maxBatchBytes is rejected cleanly (413)
    huge_chunked = bytes([55]) * 130
    chunked_413 = http_request_chunked(
        srv.url,
        "PUT",
        f"/v1/spaces/runmark_journal/blocks/{sha256_hex(huge_chunked)}",
        [huge_chunked[:70], huge_chunked[70:]],
        headers={"Authorization": f"Bearer {j_token}", "x-folio-kind": "journal"},
    )
    expect_status(chunked_413, 413, "chunked exceeding maxBatchBytes")

    # Chunked stream with wrong hash -> 400 hash_mismatch
    bad_chunk_payload = b"chunked-hash-mismatch-payload"
    chunked_400 = http_request_chunked(
        srv.url,
        "PUT",
        f"/v1/spaces/runmark_journal/blocks/{'a' * 64}",
        [bad_chunk_payload[:10], bad_chunk_payload[10:]],
        headers={"Authorization": f"Bearer {j_token}", "x-folio-kind": "journal"},
    )
    expect_error(chunked_400, 400, "hash_mismatch", "chunked hash mismatch")

    # Wait until b2 expires (~2.4s after t_b2) while b3 still has ~1s left
    sleep_until_b2_exp = (t_b2 + (retention_ms / 1000.0) + 0.15) - time.monotonic()
    if sleep_until_b2_exp > 0:
        time.sleep(sleep_until_b2_exp)

    expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v1/spaces/runmark_journal/blocks/{sha256_hex(b2)}",
            headers={"Authorization": f"Bearer {j_token}"},
        ),
        404,
        "expired b2 immediately 404",
    )
    list2 = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/runmark_journal/blocks",
            headers={"Authorization": f"Bearer {j_token}"},
        ),
        200,
        "list after b2 expired",
    ).json()
    assert [x["id"] for x in list2["blocks"]] == [sha256_hex(b3)], list2

    st = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/runmark_journal/status",
            headers={"Authorization": f"Bearer {j_token}"},
        ),
        200,
        "journal status eviction stats",
    ).json()
    assert st["evictedCount"] == 2, st
    assert st["evictedBytes"] == 200, st
    assert st["usedBytes"] == 100, st

    # Locate b3 blob file on disk to verify GC removes it without prior space traffic
    b3_id = sha256_hex(b3)
    b3_blobs = list((d / "spaces").glob(f"*/blobs/{b3_id}"))
    assert len(b3_blobs) == 1, f"Expected b3 blob file on disk, found {b3_blobs!r}"
    b3_blob_path = b3_blobs[0]

    # Wait until b3 expires and verify POST /v1/admin/gc sweeps it
    sleep_until_b3_exp = (t_b3 + (retention_ms / 1000.0) + 0.15) - time.monotonic()
    if sleep_until_b3_exp > 0:
        time.sleep(sleep_until_b3_exp)

    existed_before_gc = b3_blob_path.exists()
    gc_res = expect_status(
        http_request(
            srv.url,
            "POST",
            "/v1/admin/gc",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "POST /v1/admin/gc",
    ).json()
    assert isinstance(gc_res.get("evictedBlocks"), int) and isinstance(gc_res.get("evictedBytes"), int), gc_res
    if existed_before_gc:
        assert gc_res["evictedBlocks"] >= 1 and gc_res["evictedBytes"] >= 100, gc_res
    assert not b3_blob_path.exists(), f"Expired b3 blob still on disk after /v1/admin/gc: {b3_blob_path}"

    st_after_gc = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/runmark_journal/status",
            headers={"Authorization": f"Bearer {j_token}"},
        ),
        200,
        "journal status after gc",
    ).json()
    assert st_after_gc["usedBytes"] == 0 and st_after_gc["blockCount"] == 0, st_after_gc
    assert st_after_gc["evictedCount"] == 3 and st_after_gc["evictedBytes"] == 300, st_after_gc

    # Chunked streaming exceeding hosted space maxBytes (without Content-Length) -> 507
    h_token = rand_token()
    expect_status(
        create_space(
            srv.url,
            admin_token,
            {
                "space": "hosted_chunk_cap",
                "tokenHash": sha256_hex(h_token),
                "mode": "hosted",
                "maxBytes": 150,
                "maxBatchBytes": 500,
            },
        ),
        201,
        "create hosted_chunk_cap",
    )
    expect_status(put_block(srv.url, "hosted_chunk_cap", h_token, bytes([1]) * 100, "blob"), 201, "fill 100B")
    over_chunk = bytes([2]) * 80
    chunked_507 = http_request_chunked(
        srv.url,
        "PUT",
        f"/v1/spaces/hosted_chunk_cap/blocks/{sha256_hex(over_chunk)}",
        [over_chunk[:40], over_chunk[40:]],
        headers={"Authorization": f"Bearer {h_token}", "x-folio-kind": "blob"},
    )
    expect_error(chunked_507, 507, "quota_exceeded", "chunked exceeding hosted maxBytes")
    st_h = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/hosted_chunk_cap/status",
            headers={"Authorization": f"Bearer {h_token}"},
        ),
        200,
        "hosted_chunk_cap status unchanged",
    ).json()
    assert st_h["usedBytes"] == 100 and st_h["blockCount"] == 1, st_h


def test_peer_mode_zero_storage(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    p_token = rand_token()
    created = expect_status(
        create_space(
            srv.url,
            admin_token,
            {"space": "nas_videos", "tokenHash": sha256_hex(p_token), "mode": "peer", "maxBytes": 0},
        ),
        201,
        "create peer space",
    ).json()
    assert created["maxBatchBytes"] == 0, created

    for kind in ("journal", "snapshot", "blob"):
        expect_error(
            put_block(srv.url, "nas_videos", p_token, bytes([1]) * 16, kind),
            403,
            "mode_disallows_storage",
            f"peer put {kind}",
        )

    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/nas_videos/blocks",
            headers={"Authorization": f"Bearer {p_token}"},
        ),
        403,
        "mode_disallows_storage",
        "peer list blocks",
    )

    st = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/nas_videos/status",
            headers={"Authorization": f"Bearer {p_token}"},
        ),
        200,
        "peer status",
    ).json()
    assert st["mode"] == "peer" and st["usedBytes"] == 0 and st["blockCount"] == 0, st


def test_mode_transitions_policy_and_resumable_cleanup(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv1 = ctx.start_server(d, admin_token=admin_token)

    token = rand_token()
    expect_status(
        create_space(
            srv1.url,
            admin_token,
            {"space": "migrating", "tokenHash": sha256_hex(token), "mode": "hosted", "maxBytes": 4096},
        ),
        201,
        "create migrating space",
    )

    snap = b"snapshot-bytes"
    blob = b"blob-bytes"
    jrn = b"journal-bytes"
    expect_status(
        put_block(srv1.url, "migrating", token, snap, "snapshot", extra_headers={"x-folio-policy-version": "1"}),
        201,
        "put snap v1",
    )
    expect_status(
        put_block(srv1.url, "migrating", token, blob, "blob", extra_headers={"x-folio-policy-version": "1"}),
        201,
        "put blob v1",
    )
    expect_status(
        put_block(srv1.url, "migrating", token, jrn, "journal", extra_headers={"x-folio-policy-version": "1"}),
        201,
        "put journal v1",
    )

    # Downgrade hosted -> journal with purge=true: bumps policyVersion to 2, removes snapshot & blob, keeps journal
    down = expect_status(
        http_request(
            srv1.url,
            "PATCH",
            "/v1/spaces/migrating",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"mode": "journal", "retentionMs": 60000, "purge": True},
        ),
        200,
        "downgrade hosted->journal purge",
    ).json()
    assert down["mode"] == "journal", down
    assert down["policyVersion"] == 2, down
    assert down["purgedBlocks"] == 2, down
    assert down["blockCount"] == 1, down

    # Invalid policy version header -> 400; old policy version -> 409; current -> 201
    expect_error(
        put_block(srv1.url, "migrating", token, b"bad-pv", "journal", extra_headers={"x-folio-policy-version": "abc"}),
        400,
        "invalid_policy_version",
        "invalid policy version header",
    )
    expect_error(
        put_block(srv1.url, "migrating", token, b"new-j-stale", "journal", extra_headers={"x-folio-policy-version": "1"}),
        409,
        "stale_policy_version",
        "stale policy version write",
    )
    expect_status(
        put_block(srv1.url, "migrating", token, b"new-j-ok", "journal", extra_headers={"x-folio-policy-version": "2"}),
        201,
        "current policy version write",
    )

    # Secondary space: downgrade hosted->journal with purge=false, then purge disallowed, then downgrade->peer auto-purges
    token_m2 = rand_token()
    expect_status(
        create_space(
            srv1.url,
            admin_token,
            {"space": "migrating_manual", "tokenHash": sha256_hex(token_m2), "mode": "hosted", "maxBytes": 4096},
        ),
        201,
        "create migrating_manual",
    )
    expect_status(put_block(srv1.url, "migrating_manual", token_m2, snap, "snapshot"), 201, "m2 snap")
    expect_status(put_block(srv1.url, "migrating_manual", token_m2, jrn, "journal"), 201, "m2 jrn")
    no_purge = expect_status(
        http_request(
            srv1.url,
            "PATCH",
            "/v1/spaces/migrating_manual",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"mode": "journal", "retentionMs": 60000, "purge": False},
        ),
        200,
        "downgrade without purge",
    ).json()
    assert no_purge["purgedBlocks"] == 0 and no_purge["blockCount"] == 2, no_purge
    purge_dis = expect_status(
        http_request(
            srv1.url,
            "POST",
            "/v1/spaces/migrating_manual/purge",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"filter": "disallowed"},
        ),
        200,
        "purge disallowed",
    ).json()
    assert purge_dis["purgedBlocks"] == 1 and purge_dis["blockCount"] == 1, purge_dis
    to_peer = expect_status(
        http_request(
            srv1.url,
            "PATCH",
            "/v1/spaces/migrating_manual",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"mode": "peer"},
        ),
        200,
        "downgrade to peer auto-purges",
    ).json()
    assert to_peer["mode"] == "peer" and to_peer["purgedBlocks"] == 1 and to_peer["blockCount"] == 0, to_peer

    # Simulate interrupted cleanup before restart via SQLite cleanup_pending='all'
    srv1.stop()
    db_path = d / "meta.sqlite"
    assert db_path.exists(), f"Expected meta.sqlite at {db_path}"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "UPDATE spaces SET cleanup_pending = 'all', updated_at = ? WHERE space = ?",
            (int(time.time() * 1000), "migrating"),
        )
        conn.commit()
    finally:
        conn.close()

    # Restarting server automatically finishes pending cleanup
    srv2 = ctx.start_server(d, admin_token=admin_token)
    after_restart = expect_status(
        http_request(
            srv2.url,
            "GET",
            "/v1/spaces/migrating/blocks",
            headers={"Authorization": f"Bearer {token}"},
        ),
        200,
        "blocks after resumable cleanup restart",
    ).json()
    assert after_restart["blocks"] == [], after_restart

    st = expect_status(
        http_request(
            srv2.url,
            "GET",
            "/v1/spaces/migrating/status",
            headers={"Authorization": f"Bearer {token}"},
        ),
        200,
        "status after resumable cleanup",
    ).json()
    assert st["blockCount"] == 0 and st["usedBytes"] == 0, st
    assert st["cleanupPending"] is None, st


def test_concurrent_hosted_quota(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    token = rand_token()
    expect_status(
        create_space(
            srv.url,
            admin_token,
            {"space": "tight_quota", "tokenHash": sha256_hex(token), "mode": "hosted", "maxBytes": 250},
        ),
        201,
        "create tight_quota",
    )

    blocks = [bytes([n]) * 100 for n in (1, 2, 3, 4)]
    barrier = threading.Barrier(len(blocks))

    def upload(payload: bytes) -> HttpResponse:
        barrier.wait(timeout=5.0)
        return put_block(srv.url, "tight_quota", token, payload, "journal")

    with ThreadPoolExecutor(max_workers=len(blocks)) as pool:
        results = list(pool.map(upload, blocks))

    statuses = [r.status for r in results]
    ok_count = statuses.count(201)
    fail_count = statuses.count(507)
    assert ok_count == 2 and fail_count == 2, (
        f"Expected 2x 201 and 2x 507 under concurrent quota, got statuses={statuses}"
    )

    st = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/tight_quota/status",
            headers={"Authorization": f"Bearer {token}"},
        ),
        200,
        "status after concurrent uploads",
    ).json()
    assert st["usedBytes"] == 200 and st["usedBytes"] <= st["maxBytes"], st

    # Idempotent re-PUT of an existing block succeeds (200) even when <100 bytes remain
    first_ok_idx = statuses.index(201)
    expect_status(
        put_block(srv.url, "tight_quota", token, blocks[first_ok_idx], "journal"),
        200,
        "idempotent re-PUT when space full",
    )


def test_persistence_restart_orphans_and_identity(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = f"ENV_SECRET_{rand_token()}"
    token = rand_token()

    srv1 = ctx.start_server(d, admin_token=admin_token)
    fp1 = srv1.instance_fingerprint
    assert HEX64_RE.match(fp1), fp1

    expect_status(
        create_space(
            srv1.url,
            admin_token,
            {"space": "persist_space", "tokenHash": sha256_hex(token), "mode": "hosted", "maxBytes": 4096},
        ),
        201,
        "create persist_space",
    )
    expect_status(
        create_space(
            srv1.url,
            admin_token,
            {"space": "tomb_space", "tokenHash": sha256_hex(rand_token()), "mode": "peer", "maxBytes": 0},
        ),
        201,
        "create tomb_space",
    )
    expect_status(
        http_request(
            srv1.url,
            "DELETE",
            "/v1/spaces/tomb_space",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "delete tomb_space",
    )

    b1 = b"first-persisted-block"
    b2 = b"second-persisted-block"
    expect_status(put_block(srv1.url, "persist_space", token, b1, "snapshot"), 201, "put b1")
    expect_status(put_block(srv1.url, "persist_space", token, b2, "journal"), 201, "put b2")

    # Verify overview before restart
    ov = expect_status(
        http_request(
            srv1.url,
            "GET",
            "/v1/admin/overview",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "overview before restart",
    ).json()
    assert ov["instanceFingerprint"] == fp1, ov
    assert ov["ready"] is True, ov
    assert ov["spaceCount"] == 1, ov
    assert ov["totalUsedBytes"] == len(b1) + len(b2), ov
    assert ov["spacesByMode"] == {"hosted": 1, "journal": 0, "peer": 0}, ov

    srv1.stop()

    # Plant orphan tmp file, orphan blob file, and orphan space directory
    spaces_dir = d / "spaces"
    internal_dirs = [p for p in spaces_dir.iterdir() if p.is_dir()]
    assert len(internal_dirs) == 1, f"Expected 1 active space dir, found {internal_dirs!r}"
    orphan_tmp = internal_dirs[0] / "tmp" / "orphan.tmp"
    orphan_blob = internal_dirs[0] / "blobs" / ("f" * 64)
    orphan_space_dir = spaces_dir / ("e" * 32)
    orphan_tmp.write_bytes(b"junk")
    orphan_blob.write_bytes(b"junk")
    orphan_space_dir.mkdir(parents=True, exist_ok=True)
    (orphan_space_dir / "stale").write_bytes(b"junk")

    # Restart on same dir with FOLIO_REQUIRE_EXISTING_IDENTITY=1
    srv2 = ctx.start_server(d, admin_token=admin_token, require_existing_identity=True)
    assert srv2.instance_fingerprint == fp1, f"Fingerprint changed: {srv2.instance_fingerprint} != {fp1}"
    assert not orphan_tmp.exists(), "Orphan tmp file was not cleaned on startup"
    assert not orphan_blob.exists(), "Orphan blob file was not cleaned on startup"
    assert not orphan_space_dir.exists(), "Orphan space directory was not cleaned on startup"

    list_res = expect_status(
        http_request(
            srv2.url,
            "GET",
            "/v1/spaces/persist_space/blocks",
            headers={"Authorization": f"Bearer {token}"},
        ),
        200,
        "list persisted blocks",
    ).json()
    assert list_res == {
        "blocks": [
            {"id": sha256_hex(b1), "kind": "snapshot", "size": len(b1)},
            {"id": sha256_hex(b2), "kind": "journal", "size": len(b2)},
        ]
    }, list_res

    got2 = expect_status(
        http_request(
            srv2.url,
            "GET",
            f"/v1/spaces/persist_space/blocks/{sha256_hex(b2)}",
            headers={"Authorization": f"Bearer {token}"},
        ),
        200,
        "read persisted b2",
    )
    assert got2.body == b2

    # Tombstone persisted across restart
    expect_error(
        create_space(
            srv2.url,
            admin_token,
            {"space": "tomb_space", "tokenHash": sha256_hex(rand_token()), "mode": "hosted", "maxBytes": 1000},
        ),
        409,
        "space_deleted",
        "tombstone persisted across restart",
    )

    # Audit log persisted across restart
    audit_after = expect_status(
        http_request(
            srv2.url,
            "GET",
            "/v1/admin/audit?space=persist_space",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "audit persisted across restart",
    ).json()
    assert len(audit_after["entries"]) >= 1, audit_after

    # Empty dir with FOLIO_REQUIRE_EXISTING_IDENTITY=1 must refuse to silently initialize
    empty_dir = ctx.temp_dir()
    env = {k: v for k, v in os.environ.items() if not k.startswith("FOLIO_")}
    if ctx.strip_path:
        env["PATH"] = ""
    env["FOLIO_DIR"] = str(empty_dir)
    env["FOLIO_HOST"] = "127.0.0.1"
    env["FOLIO_PORT"] = "0"
    env["FOLIO_REQUIRE_EXISTING_IDENTITY"] = "1"
    competing = subprocess.run(ctx.server_cmd, env={**env, 'FOLIO_DIR': str(d)}, capture_output=True, timeout=5)
    assert competing.returncode != 0 and b'volume_in_use' in competing.stderr, competing.stderr
    assert http_request(srv2.url, 'GET', '/readyz').json()['instanceFingerprint'] == fp1
    proc = subprocess.run(
        ctx.server_cmd,
        env=env,
        capture_output=True,
        timeout=10,
    )
    assert proc.returncode != 0, (
        f"Server started with exit 0 on empty dir despite FOLIO_REQUIRE_EXISTING_IDENTITY=1; "
        f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    )
    partial = empty_dir / 'spaces' / ('a' * 32) / 'blobs' / ('b' * 64)
    partial.parent.mkdir(parents=True)
    partial.write_bytes(b'preserve')
    env['FOLIO_REQUIRE_EXISTING_IDENTITY'] = '0'
    proc = subprocess.run(ctx.server_cmd, env=env, capture_output=True, timeout=5)
    assert proc.returncode != 0 and partial.read_bytes() == b'preserve'
    assert not (empty_dir / 'meta.sqlite').exists()


ALL_TESTS: list[tuple[str, Callable[[TestContext], None]]] = [
    ("public_endpoints_and_headers", test_public_endpoints_and_headers),
    ("core_blob_store_contract", test_core_blob_store_contract),
    ("isolation_and_path_security", test_isolation_and_path_security),
    ("listeners_admin_disabled_and_split", test_listeners_admin_disabled_and_split),
    ("admin_sessions_protocol_audit_redaction", test_admin_sessions_protocol_audit_redaction),
    ("admin_controls_idempotency_policy_tombstones", test_admin_controls_idempotency_policy_tombstones),
    ("journal_eviction_ttl_gc_and_chunked", test_journal_eviction_ttl_gc_and_chunked),
    ("peer_mode_zero_storage", test_peer_mode_zero_storage),
    ("mode_transitions_policy_and_resumable_cleanup", test_mode_transitions_policy_and_resumable_cleanup),
    ("concurrent_hosted_quota", test_concurrent_hosted_quota),
    ("persistence_restart_orphans_and_identity", test_persistence_restart_orphans_and_identity),
]


def resolve_server_cmd(args: argparse.Namespace) -> tuple[list[str], bool]:
    if args.cmd:
        return list(args.cmd), False
    binary = Path(args.bin) if args.bin else default_server_binary()
    if not binary.exists():
        raise SystemExit(
            f"ERROR: Folio server binary not found at {binary}.\n"
            f"Build build/folio-server first, or pass --bin <path> / --cmd <command...>."
        )
    if not os.access(binary, os.X_OK):
        raise SystemExit(f"ERROR: Folio server binary is not executable: {binary}")
    return [str(binary.resolve())], True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Black-box E2E test suite for compiled build/folio-server."
    )
    parser.add_argument(
        "--bin",
        type=Path,
        default=None,
        help="Path to compiled folio-server executable (default: build/folio-server).",
    )
    parser.add_argument(
        "--cmd",
        nargs="+",
        default=None,
        help="Explicit server command and arguments (e.g., --cmd ./build/folio-server).",
    )
    parser.add_argument(
        "-k",
        "--filter",
        default=None,
        help="Run only tests whose name contains this substring.",
    )
    args = parser.parse_args(argv)
    server_cmd, strip_path = resolve_server_cmd(args)

    selected = [
        (name, fn)
        for name, fn in ALL_TESTS
        if args.filter is None or args.filter in name
    ]
    if not selected:
        print(f"ERROR: no tests matched filter {args.filter!r}", file=sys.stderr)
        return 2

    print(f"Running {len(selected)} Folio server black-box tests against: {' '.join(server_cmd)}")
    passed = 0
    failed: list[tuple[str, str]] = []
    t_suite_start = time.monotonic()

    for name, fn in selected:
        ctx = TestContext(server_cmd, strip_path=strip_path)
        t0 = time.monotonic()
        try:
            fn(ctx)
            elapsed = time.monotonic() - t0
            print(f"  PASS  {name} ({elapsed:.2f}s)")
            passed += 1
        except Exception as exc:
            elapsed = time.monotonic() - t0
            print(f"  FAIL  {name} ({elapsed:.2f}s): {exc}", file=sys.stderr)
            tb = traceback.format_exc()
            stderr_notes = [
                s.stderr_text().strip()
                for s in ctx._servers
                if s.stderr_text().strip()
            ]
            if stderr_notes:
                tb += "\n--- captured server stderr ---\n" + "\n---\n".join(stderr_notes)
            failed.append((name, tb))
        finally:
            ctx.cleanup()

    total_elapsed = time.monotonic() - t_suite_start
    if failed:
        print("\n=== FAILURE DETAILS ===", file=sys.stderr)
        for name, tb in failed:
            print(f"\n[{name}]\n{tb}", file=sys.stderr)
        print(
            f"\nFAILED: {len(failed)}/{len(selected)} failed, {passed} passed ({total_elapsed:.2f}s)",
            file=sys.stderr,
        )
        return 1

    print(f"\nOK: {passed}/{len(selected)} tests passed ({total_elapsed:.2f}s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
