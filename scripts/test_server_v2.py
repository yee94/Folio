#!/usr/bin/env python3
"""Standalone black-box E2E acceptance test suite for Folio Server v2 (F6 / FR07).

Uses Python standard library only. Launches the compiled build/folio-server as an
external process configured via FOLIO_* environment variables.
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
        raise AssertionError(f"{res.method} {res.url}: missing x-request-id")
    if sent_request_id is not None and req_id != sent_request_id:
        raise AssertionError(f"expected x-request-id={sent_request_id!r}, got {req_id!r}")
    if res.headers.get("x-content-type-options", "").lower() != "nosniff":
        raise AssertionError(f"missing nosniff header: {res.headers!r}")
    if "no-store" not in res.headers.get("cache-control", "").lower():
        raise AssertionError(f"missing no-store cache-control: {res.headers!r}")


class ServerProcess:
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
        cursor_ttl_ms: int | None = None,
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
        self.cursor_ttl_ms = cursor_ttl_ms
        self.strip_path = strip_path
        self.startup_timeout = startup_timeout

        self._secret_dir: Path | None = None
        self.proc: subprocess.Popen[bytes] | None = None
        self._stdout_queue: queue.Queue[str | None] = queue.Queue()
        self._stderr_lines: list[str] = []
        self._stderr_lock = threading.Lock()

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
            self._secret_dir = Path(tempfile.mkdtemp(prefix="folio-v2-secret-"))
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
        if self.cursor_ttl_ms is not None:
            env["FOLIO_CURSOR_TTL_MS"] = str(self.cursor_ttl_ms)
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
                f"Server failed to emit startup JSON (exit={rc}, stderr={self.stderr_text()[:600]!r})"
            )

        startup = json.loads(line.strip())
        assert startup.get("event") == "listening", startup
        self.startup = startup
        self.url = startup["url"]
        self.admin_url = startup.get("adminUrl")
        self.instance_fingerprint = startup["instanceFingerprint"]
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


class TestContext:
    def __init__(self, server_cmd: list[str], *, strip_path: bool = False) -> None:
        self.server_cmd = server_cmd
        self.strip_path = strip_path
        self._temp_dirs: list[Path] = []
        self._servers: list[ServerProcess] = []

    def temp_dir(self, prefix: str = "folio-v2-test-") -> Path:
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


def create_v1_space(
    base_url: str,
    admin_token: str,
    body: dict[str, Any],
    extra_headers: dict[str, str] | None = None,
) -> HttpResponse:
    headers = {"Authorization": f"Bearer {admin_token}"}
    if extra_headers:
        headers.update(extra_headers)
    return http_request(base_url, "POST", "/v1/spaces", headers=headers, json_body=body)


def create_v2_space(
    base_url: str,
    admin_token: str,
    body: dict[str, Any],
    extra_headers: dict[str, str] | None = None,
) -> HttpResponse:
    headers = {"Authorization": f"Bearer {admin_token}"}
    if extra_headers:
        headers.update(extra_headers)
    return http_request(base_url, "POST", "/v2/spaces", headers=headers, json_body=body)


def create_grant(
    base_url: str,
    admin_token: str,
    space: str,
    body: dict[str, Any],
    extra_headers: dict[str, str] | None = None,
) -> HttpResponse:
    headers = {"Authorization": f"Bearer {admin_token}"}
    if extra_headers:
        headers.update(extra_headers)
    return http_request(base_url, "POST", f"/v2/spaces/{space}/grants", headers=headers, json_body=body)


def put_v2_block(
    base_url: str,
    space: str,
    token: str,
    data: bytes,
    kind: str | None,
    policy_epoch: int | str | None,
    *,
    id_override: str | None = None,
    extra_headers: dict[str, str] | None = None,
) -> HttpResponse:
    block_id = id_override if id_override is not None else sha256_hex(data)
    headers: dict[str, str] = {"Authorization": f"Bearer {token}"}
    if kind is not None:
        headers["x-folio-kind"] = kind
    if policy_epoch is not None:
        headers["x-folio-policy-epoch"] = str(policy_epoch)
    if extra_headers:
        headers.update(extra_headers)
    return http_request(
        base_url,
        "PUT",
        f"/v2/spaces/{space}/blocks/{block_id}",
        headers=headers,
        body=data,
    )


def raw_preflight_put_without_body(
    base_url: str,
    path: str,
    headers: dict[str, str],
    declared_content_length: int,
    timeout: float = 5.0,
) -> HttpResponse:
    """Send PUT headers declaring a large Content-Length WITHOUT sending the body.
    A server that rejects in preflight replies immediately before reading any body bytes.
    """
    import socket

    parsed = urllib.parse.urlsplit(base_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 80
    lines = [
        f"PUT {path} HTTP/1.1",
        f"Host: {host}:{port}",
        f"Content-Length: {declared_content_length}",
        "Connection: close",
    ]
    for k, v in headers.items():
        lines.append(f"{k}: {v}")
    raw_head = ("\r\n".join(lines) + "\r\n\r\n").encode("ascii")

    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(raw_head)
        chunks: list[bytes] = []
        while True:
            try:
                part = sock.recv(4096)
            except socket.timeout as exc:
                raise AssertionError(
                    f"Server waited for body instead of rejecting PUT {path} in preflight!"
                ) from exc
            if not part:
                break
            chunks.append(part)
    raw_resp = b"".join(chunks)
    head_bytes, _, body = raw_resp.partition(b"\r\n\r\n")
    head_lines = head_bytes.decode("ascii", errors="replace").split("\r\n")
    status_code = int(head_lines[0].split(" ", 2)[1])
    resp_headers: dict[str, str] = {}
    for line in head_lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            resp_headers[k.strip().lower()] = v.strip()
    return HttpResponse(
        method="PUT",
        url=f"{base_url}{path}",
        status=status_code,
        headers=resp_headers,
        body=body,
    )


# ---------------------------------------------------------------------------
# Slice 1: Discovery, v2 Space Lifecycle, Device Grants, Revocation, No-Downgrade
# ---------------------------------------------------------------------------


def test_slice1_v2_discovery_grants_and_no_v1_downgrade(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token, admin_port=0)
    assert srv.admin_url is not None

    # 1. Discovery endpoints advertise v1 + v2 and folio.replication/1
    ready = expect_status(http_request(srv.url, "GET", "/readyz"), 200, "GET /readyz").json()
    assert ready["protocolVersion"] == 1, ready
    assert set(ready["supportedProtocols"]) >= {1, 2}, ready
    assert ready.get("replicationContract") == "folio.replication/1", ready

    info_v2 = expect_status(http_request(srv.url, "GET", "/v2/info"), 200, "GET /v2/info")
    expect_security_headers(info_v2)
    iv2 = info_v2.json()
    assert iv2["protocolVersion"] == 2, iv2
    assert set(iv2["supportedProtocols"]) >= {1, 2}, iv2
    assert iv2["replicationContract"] == "folio.replication/1", iv2
    assert iv2["instanceFingerprint"] == srv.instance_fingerprint, iv2
    assert "device_grants" in iv2.get("features", []), iv2

    # 2. v2 admin routes reject x-folio-protocol-version: 1 (no silent downgrade)
    expect_error(
        create_v2_space(
            srv.admin_url,
            admin_token,
            {"space": "s_no_down", "mode": "hosted", "maxBytes": 4096},
            extra_headers={"x-folio-protocol-version": "1"},
        ),
        426,
        "incompatible_version",
        "v2 admin rejects protocol version 1",
    )

    # 3. Listener isolation: sync port refuses /v2/spaces admin calls
    expect_status(
        create_v2_space(
            srv.url,
            admin_token,
            {"space": "s_wrong_port", "mode": "hosted", "maxBytes": 4096},
        ),
        404,
        "sync listener rejects POST /v2/spaces",
    )

    # 4. Create v2 space without legacy shared tokenHash
    sp = expect_status(
        create_v2_space(
            srv.admin_url,
            admin_token,
            {"space": "team_v2", "mode": "hosted", "maxBytes": 65536, "tenant": "acme"},
            extra_headers={"Idempotency-Key": "create-team-v2"},
        ),
        201,
        "create v2 space",
    ).json()
    assert sp["space"] == "team_v2", sp
    assert sp["tenant"] == "acme", sp
    assert sp["v2Enabled"] is True, sp
    assert sp["policyEpoch"] == 1, sp
    assert sp["checkpointRevision"] == 0, sp

    # Idempotent replay on POST /v2/spaces
    sp_replay = expect_status(
        create_v2_space(
            srv.admin_url,
            admin_token,
            {"space": "team_v2", "mode": "hosted", "maxBytes": 65536, "tenant": "acme"},
            extra_headers={"Idempotency-Key": "create-team-v2"},
        ),
        201,
        "replay create v2 space",
    ).json()
    assert sp_replay["space"] == "team_v2", sp_replay

    # 5. Cannot downgrade v2 space back to v1
    expect_error(
        http_request(
            srv.admin_url,
            "PATCH",
            "/v2/spaces/team_v2",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"v2Enabled": False},
        ),
        409,
        "v2_downgrade_forbidden",
        "cannot downgrade v2 to v1",
    )

    # 6. Issue independent device grants (writer + read-only + short-lived expiring)
    g_writer = expect_status(
        create_grant(
            srv.admin_url,
            admin_token,
            "team_v2",
            {
                "deviceId": "mac-studio-01",
                "actor": "actor-mac",
                "operations": ["read", "write", "checkpoint", "delete"],
                "scopes": ["notes/*"],
            },
        ),
        201,
        "create writer grant",
    ).json()
    assert isinstance(g_writer.get("token"), str) and len(g_writer["token"]) == 64, g_writer
    assert g_writer["deviceId"] == "mac-studio-01", g_writer
    assert g_writer["actor"] == "actor-mac", g_writer
    writer_token = g_writer["token"]

    g_reader = expect_status(
        create_grant(
            srv.admin_url,
            admin_token,
            "team_v2",
            {
                "deviceId": "iphone-01",
                "actor": "actor-ios",
                "operations": ["read"],
                "scopes": ["notes/main"],
            },
        ),
        201,
        "create reader grant",
    ).json()
    reader_token = g_reader["token"]

    g_short = expect_status(
        create_grant(
            srv.admin_url,
            admin_token,
            "team_v2",
            {
                "deviceId": "temp-pad",
                "actor": "actor-temp",
                "operations": ["read"],
                "ttlMs": 400,
            },
        ),
        201,
        "create short-lived grant",
    ).json()
    short_token = g_short["token"]

    # Listing grants must NEVER leak raw tokens or token hashes
    grants_resp = expect_status(
        http_request(
            srv.admin_url,
            "GET",
            "/v2/spaces/team_v2/grants",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "list grants",
    )
    assert writer_token not in grants_resp.text, "writer token leaked in grant list!"
    assert reader_token not in grants_resp.text, "reader token leaked in grant list!"
    assert len(grants_resp.json()["grants"]) == 3, grants_resp.json()

    # 7. Device tokens work on /v2/spaces/{space}/status, but NEVER on /v1/spaces/{space}/*
    st_writer = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/team_v2/status",
            headers={"Authorization": f"Bearer {writer_token}"},
        ),
        200,
        "writer v2 status",
    ).json()
    assert st_writer["v2Enabled"] is True and st_writer["policyEpoch"] == 1, st_writer

    # Admin listener rejects v2 sync endpoints
    expect_status(
        http_request(
            srv.admin_url,
            "GET",
            "/v2/spaces/team_v2/status",
            headers={"Authorization": f"Bearer {writer_token}"},
        ),
        404,
        "admin listener rejects v2 sync",
    )

    # Attempting to fall back to /v1/spaces/team_v2/* with device token -> 403 legacy_auth_disabled
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/team_v2/status",
            headers={"Authorization": f"Bearer {writer_token}"},
        ),
        403,
        "legacy_auth_disabled",
        "v2 space rejects v1 status with device token",
    )
    # Bad token on v2 space via /v1 still returns 401 unauthorized (no existence leak)
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/team_v2/blocks",
            headers={"Authorization": f"Bearer {rand_token()}"},
        ),
        401,
        "unauthorized",
        "v2 space bad token on v1 returns 401",
    )

    # 8. Revoking one device immediately blocks that device while other device stays active
    expect_status(
        http_request(
            srv.admin_url,
            "DELETE",
            f"/v2/spaces/team_v2/grants/{g_reader['grantId']}",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "revoke reader grant",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/team_v2/status",
            headers={"Authorization": f"Bearer {reader_token}"},
        ),
        401,
        "grant_revoked",
        "revoked device rejected",
    )
    expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/team_v2/status",
            headers={"Authorization": f"Bearer {writer_token}"},
        ),
        200,
        "other device unaffected by sibling revocation",
    )

    # 9. Expiring grant becomes 401 grant_expired after TTL
    time.sleep(0.5)
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/team_v2/status",
            headers={"Authorization": f"Bearer {short_token}"},
        ),
        401,
        "grant_expired",
        "expired device grant rejected",
    )

    # 10. Upgrading an existing v1 space to v2 disables the old shared space token!
    legacy_token = rand_token()
    expect_status(
        create_v1_space(
            srv.admin_url,
            admin_token,
            {
                "space": "legacy_upgrade",
                "tokenHash": sha256_hex(legacy_token),
                "mode": "hosted",
                "maxBytes": 8192,
            },
        ),
        201,
        "create legacy v1 space",
    )
    # Before upgrade: v1 works; creating grants on v1-only space rejected
    expect_status(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/legacy_upgrade/status",
            headers={"Authorization": f"Bearer {legacy_token}"},
        ),
        200,
        "legacy v1 works before upgrade",
    )
    expect_error(
        create_grant(
            srv.admin_url,
            admin_token,
            "legacy_upgrade",
            {"deviceId": "dev-1", "actor": "a1"},
        ),
        409,
        "v2_not_enabled",
        "grants require v2Enabled",
    )
    # Upgrade to v2
    upgraded = expect_status(
        http_request(
            srv.admin_url,
            "PATCH",
            "/v2/spaces/legacy_upgrade",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"v2Enabled": True},
        ),
        200,
        "upgrade legacy space to v2",
    ).json()
    assert upgraded["v2Enabled"] is True and upgraded["policyEpoch"] == 2, upgraded
    # Old shared token is now blocked on BOTH /v1 and /v2!
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v1/spaces/legacy_upgrade/blocks",
            headers={"Authorization": f"Bearer {legacy_token}"},
        ),
        403,
        "legacy_auth_disabled",
        "old shared token disabled on v1 after upgrade",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/legacy_upgrade/status",
            headers={"Authorization": f"Bearer {legacy_token}"},
        ),
        401,
        "unauthorized",
        "old shared token rejected on v2",
    )
    # New device grant works on upgraded space
    g_up = expect_status(
        create_grant(
            srv.admin_url,
            admin_token,
            "legacy_upgrade",
            {"deviceId": "dev-up", "actor": "actor-up"},
        ),
        201,
        "grant on upgraded space",
    ).json()
    expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/legacy_upgrade/status",
            headers={"Authorization": f"Bearer {g_up['token']}"},
        ),
        200,
        "new grant accesses upgraded space",
    )


# ---------------------------------------------------------------------------
# Slice 2: v2 Block PUT/GET, Policy Epoch, Mode Preflight, Idempotency & Range
# ---------------------------------------------------------------------------


def test_slice2_v2_blocks_policy_epoch_idempotency_and_ranges(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    # Create hosted, journal, and peer v2 spaces
    expect_status(
        create_v2_space(srv.url, admin_token, {"space": "v2_hosted", "mode": "hosted", "maxBytes": 256}),
        201,
        "create v2_hosted",
    )
    expect_status(
        create_v2_space(
            srv.url,
            admin_token,
            {"space": "v2_journal", "mode": "journal", "maxBytes": 200, "maxBatchBytes": 120, "retentionMs": 5000},
        ),
        201,
        "create v2_journal",
    )
    expect_status(
        create_v2_space(srv.url, admin_token, {"space": "v2_peer", "mode": "peer", "maxBytes": 0}),
        201,
        "create v2_peer",
    )

    h_writer = create_grant(srv.url, admin_token, "v2_hosted", {"deviceId": "d-hw", "actor": "a-hw"}).json()["token"]
    h_reader = create_grant(
        srv.url, admin_token, "v2_hosted", {"deviceId": "d-hr", "actor": "a-hr", "operations": ["read"]}
    ).json()["token"]
    j_writer = create_grant(srv.url, admin_token, "v2_journal", {"deviceId": "d-jw", "actor": "a-jw"}).json()["token"]
    p_writer = create_grant(srv.url, admin_token, "v2_peer", {"deviceId": "d-pw", "actor": "a-pw"}).json()["token"]

    payload = bytes(range(64))
    pid = sha256_hex(payload)

    # 1. Peer mode MUST reject BEFORE reading request body (zero bytes sent!)
    peer_preflight = raw_preflight_put_without_body(
        srv.url,
        f"/v2/spaces/v2_peer/blocks/{pid}",
        {
            "Authorization": f"Bearer {p_writer}",
            "x-folio-kind": "journal",
            "x-folio-policy-epoch": "1",
        },
        declared_content_length=10_000_000,
    )
    expect_error(peer_preflight, 403, "mode_disallows_storage", "peer rejects before body read")

    # 2. Read-only grant rejected BEFORE reading request body
    ro_preflight = raw_preflight_put_without_body(
        srv.url,
        f"/v2/spaces/v2_hosted/blocks/{pid}",
        {
            "Authorization": f"Bearer {h_reader}",
            "x-folio-kind": "snapshot",
            "x-folio-policy-epoch": "1",
        },
        declared_content_length=10_000_000,
    )
    expect_error(ro_preflight, 403, "grant_operation_denied", "read-only grant rejected before body")

    # 3. Missing / stale policy epoch rejected before body read
    expect_error(
        put_v2_block(srv.url, "v2_hosted", h_writer, payload, "snapshot", None),
        400,
        "missing_policy_epoch",
        "missing policy epoch",
    )
    expect_error(
        put_v2_block(srv.url, "v2_hosted", h_writer, payload, "snapshot", 99),
        409,
        "stale_policy_epoch",
        "stale policy epoch",
    )

    # 4. Upload snapshot block to hosted space
    put1 = expect_status(
        put_v2_block(srv.url, "v2_hosted", h_writer, payload, "snapshot", 1),
        201,
        "put v2 hosted snapshot",
    ).json()
    assert put1["created"] is True and put1["size"] == 64 and put1["policyEpoch"] == 1, put1
    assert isinstance(put1.get("seq"), int) and put1["seq"] >= 1, put1

    # Idempotent re-PUT does not double-count quota
    put1_dup = expect_status(
        put_v2_block(srv.url, "v2_hosted", h_writer, payload, "snapshot", 1),
        200,
        "idempotent re-PUT v2 hosted",
    ).json()
    assert put1_dup["created"] is False, put1_dup
    st_h = expect_status(
        http_request(srv.url, "GET", "/v2/spaces/v2_hosted/status", headers={"Authorization": f"Bearer {h_reader}"}),
        200,
        "hosted status after dup",
    ).json()
    assert st_h["usedBytes"] == 64 and st_h["blockCount"] == 1, st_h

    # Kind conflict & hash mismatch & quota exceeded leave committed state untouched
    expect_error(
        put_v2_block(srv.url, "v2_hosted", h_writer, payload, "journal", 1),
        409,
        "kind_conflict",
        "v2 kind conflict",
    )
    expect_error(
        put_v2_block(srv.url, "v2_hosted", h_writer, b"bad", "blob", 1, id_override=pid),
        400,
        "hash_mismatch",
        "v2 hash mismatch",
    )
    expect_error(
        put_v2_block(srv.url, "v2_hosted", h_writer, bytes([9]) * 200, "blob", 1),
        507,
        "quota_exceeded",
        "v2 quota exceeded",
    )

    # 5. Full GET + HTTP Range segmented reads (reader grant)
    full_get = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/v2_hosted/blocks/{pid}",
            headers={"Authorization": f"Bearer {h_reader}"},
        ),
        200,
        "full v2 GET",
    )
    assert full_get.body == payload
    assert full_get.headers.get("accept-ranges") == "bytes", full_get.headers
    assert full_get.headers.get("x-folio-kind") == "snapshot", full_get.headers
    assert full_get.headers.get("x-folio-block-id") == pid, full_get.headers

    seg1 = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/v2_hosted/blocks/{pid}",
            headers={"Authorization": f"Bearer {h_reader}", "Range": "bytes=0-19"},
        ),
        206,
        "Range 0-19",
    )
    assert seg1.headers.get("content-range") == "bytes 0-19/64", seg1.headers
    assert seg1.body == payload[0:20]

    seg2 = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/v2_hosted/blocks/{pid}",
            headers={"Authorization": f"Bearer {h_reader}", "Range": "bytes=20-49"},
        ),
        206,
        "Range 20-49",
    )
    assert seg2.headers.get("content-range") == "bytes 20-49/64", seg2.headers
    assert seg2.body == payload[20:50]

    seg3 = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/v2_hosted/blocks/{pid}",
            headers={"Authorization": f"Bearer {h_reader}", "Range": "bytes=50-"},
        ),
        206,
        "Range 50-",
    )
    assert seg3.headers.get("content-range") == "bytes 50-63/64", seg3.headers
    assert seg1.body + seg2.body + seg3.body == payload
    assert sha256_hex(seg1.body + seg2.body + seg3.body) == pid

    # Suffix range and clamped end range
    suf = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/v2_hosted/blocks/{pid}",
            headers={"Authorization": f"Bearer {h_reader}", "Range": "bytes=-10"},
        ),
        206,
        "Suffix range -10",
    )
    assert suf.headers.get("content-range") == "bytes 54-63/64", suf.headers
    assert suf.body == payload[-10:]

    clamped = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/v2_hosted/blocks/{pid}",
            headers={"Authorization": f"Bearer {h_reader}", "Range": "bytes=60-9999"},
        ),
        206,
        "Clamped end range",
    )
    assert clamped.headers.get("content-range") == "bytes 60-63/64", clamped.headers
    assert clamped.body == payload[60:64]

    # Out-of-bounds range -> 416 with content-range: bytes */64
    oob = http_request(
        srv.url,
        "GET",
        f"/v2/spaces/v2_hosted/blocks/{pid}",
        headers={"Authorization": f"Bearer {h_reader}", "Range": "bytes=64-70"},
    )
    expect_error(oob, 416, "range_not_satisfiable", "out of bounds range")
    assert oob.headers.get("content-range") == "bytes */64", oob.headers

    # Malformed range -> 400 invalid_range
    expect_error(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/v2_hosted/blocks/{pid}",
            headers={"Authorization": f"Bearer {h_reader}", "Range": "items=0-5"},
        ),
        400,
        "invalid_range",
        "malformed range unit",
    )

    # 6. Journal mode: disallows snapshot, allows journal, re-PUT never extends expiresAt
    expect_error(
        put_v2_block(srv.url, "v2_journal", j_writer, payload, "snapshot", 1),
        403,
        "mode_disallows_kind",
        "v2 journal rejects snapshot",
    )
    j_data = b"journal-v2-entry-001"
    j_put1 = expect_status(
        put_v2_block(srv.url, "v2_journal", j_writer, j_data, "journal", 1),
        201,
        "v2 journal put",
    ).json()
    orig_exp = j_put1["expiresAt"]
    assert isinstance(orig_exp, int) and orig_exp > 0, j_put1
    time.sleep(0.15)
    j_put2 = expect_status(
        put_v2_block(srv.url, "v2_journal", j_writer, j_data, "journal", 1),
        200,
        "v2 journal re-PUT",
    ).json()
    assert j_put2["created"] is False and j_put2["expiresAt"] == orig_exp, j_put2


# ---------------------------------------------------------------------------
# Slice 3: Stable Cursor Pagination (Frozen Cut, Inserts, Expiry & Bindings)
# ---------------------------------------------------------------------------


def test_slice3_stable_pagination_inserts_expiry_and_bindings(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token, cursor_ttl_ms=5000)

    expect_status(
        create_v2_space(
            srv.url,
            admin_token,
            {"space": "pag_space", "mode": "hosted", "maxBytes": 65536, "tenant": "t_alpha"},
        ),
        201,
        "create pag_space",
    )
    expect_status(
        create_v2_space(
            srv.url,
            admin_token,
            {"space": "other_space", "mode": "hosted", "maxBytes": 65536, "tenant": "t_beta"},
        ),
        201,
        "create other_space",
    )
    expect_status(
        create_v2_space(srv.url, admin_token, {"space": "pag_peer", "mode": "peer", "maxBytes": 0}),
        201,
        "create pag_peer",
    )

    tok_a = create_grant(
        srv.url,
        admin_token,
        "pag_space",
        {"deviceId": "dev-a", "actor": "a-a", "scopes": ["notes/*"]},
    ).json()["token"]
    tok_b = create_grant(
        srv.url,
        admin_token,
        "pag_space",
        {"deviceId": "dev-b", "actor": "a-b", "scopes": ["notes/*"]},
    ).json()["token"]
    tok_other = create_grant(
        srv.url,
        admin_token,
        "other_space",
        {"deviceId": "dev-o", "actor": "a-o"},
    ).json()["token"]
    tok_peer = create_grant(
        srv.url,
        admin_token,
        "pag_peer",
        {"deviceId": "dev-p", "actor": "a-p"},
    ).json()["token"]

    # Peer mode rejects listing
    expect_error(
        http_request(srv.url, "GET", "/v2/spaces/pag_peer/blocks", headers={"Authorization": f"Bearer {tok_peer}"}),
        403,
        "mode_disallows_storage",
        "peer rejects v2 block listing",
    )

    # Out-of-scope query rejected
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/pag_space/blocks?scope=secret/vault",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        403,
        "grant_scope_denied",
        "out-of-scope list denied",
    )

    # Invalid limit & malformed cursor
    expect_error(
        http_request(srv.url, "GET", "/v2/spaces/pag_space/blocks?limit=0", headers={"Authorization": f"Bearer {tok_a}"}),
        400,
        "invalid_limit",
        "limit=0 rejected",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/pag_space/blocks?cursor=not!valid",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        400,
        "invalid_cursor",
        "malformed cursor rejected",
    )

    # Upload 5 blocks
    blocks = [f"block-payload-{i}".encode() for i in range(1, 8)]
    seqs: list[int] = []
    for b in blocks[:5]:
        r = expect_status(put_v2_block(srv.url, "pag_space", tok_a, b, "journal", 1), 201, "put block").json()
        seqs.append(r["seq"])

    # Page 1 freezes cut at seqs[4]
    p1 = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/pag_space/blocks?limit=2&scope=notes/main",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        200,
        "page 1",
    ).json()
    assert [x["id"] for x in p1["items"]] == [sha256_hex(blocks[0]), sha256_hex(blocks[1])], p1
    assert p1["cut"]["seq"] == seqs[4], p1
    assert p1["cut"]["policyEpoch"] == 1, p1
    assert p1["cut"]["tenant"] == "t_alpha", p1
    assert p1["cut"]["scope"] == "notes/main", p1
    c1 = p1.get("next")
    assert isinstance(c1, str) and len(c1) >= 32, p1

    # Insert 2 NEW blocks during pagination -> MUST NOT appear in ongoing frozen pagination
    for b in blocks[5:7]:
        expect_status(put_v2_block(srv.url, "pag_space", tok_a, b, "journal", 1), 201, "insert during pagination")

    # Cursor binding checks: cross-space, cross-grant, cross-scope
    expect_error(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/other_space/blocks?cursor={c1}",
            headers={"Authorization": f"Bearer {tok_other}"},
        ),
        403,
        "cursor_mismatch",
        "cross-space cursor rejected",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/pag_space/blocks?cursor={c1}",
            headers={"Authorization": f"Bearer {tok_b}"},
        ),
        403,
        "cursor_mismatch",
        "cross-grant cursor rejected",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/pag_space/blocks?cursor={c1}&scope=notes/other",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        403,
        "cursor_mismatch",
        "cross-scope cursor rejected",
    )

    # Page 2 + idempotent retry of Page 2
    p2 = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/pag_space/blocks?cursor={c1}&limit=2",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        200,
        "page 2",
    ).json()
    assert [x["id"] for x in p2["items"]] == [sha256_hex(blocks[2]), sha256_hex(blocks[3])], p2
    assert p2["cut"]["seq"] == seqs[4], p2
    p2_retry = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/pag_space/blocks?cursor={c1}&limit=2",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        200,
        "page 2 retry",
    ).json()
    assert [x["id"] for x in p2_retry["items"]] == [x["id"] for x in p2["items"]], p2_retry
    c2 = p2.get("next")
    assert isinstance(c2, str) and c2 != c1, p2

    # Page 3 stops cleanly at frozen cut (does NOT include blocks[5], blocks[6])
    p3 = expect_status(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/pag_space/blocks?cursor={c2}&limit=2",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        200,
        "page 3",
    ).json()
    assert [x["id"] for x in p3["items"]] == [sha256_hex(blocks[4])], p3
    assert p3.get("next") is None, p3

    # Fresh listing now sees all 7 blocks
    p_fresh = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/pag_space/blocks?limit=20&scope=notes/main",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        200,
        "fresh listing sees all 7",
    ).json()
    assert [x["id"] for x in p_fresh["items"]] == [sha256_hex(b) for b in blocks], p_fresh
    assert p_fresh.get("next") is None, p_fresh

    # Policy epoch change invalidates active cursor -> 409 cursor_stale_policy
    p_before_policy = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/pag_space/blocks?limit=2&scope=notes/main",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        200,
        "page before policy change",
    ).json()
    c_before = p_before_policy["next"]
    expect_status(
        http_request(
            srv.url,
            "PATCH",
            "/v2/spaces/pag_space",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"maxBytes": 131072},
        ),
        200,
        "bump policy epoch",
    )
    expect_error(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/pag_space/blocks?cursor={c_before}&limit=2",
            headers={"Authorization": f"Bearer {tok_a}"},
        ),
        409,
        "cursor_stale_policy",
        "policy bump invalidates cursor",
    )

    # Journal FIFO eviction / expiry inside unread window -> 410 cursor_gap_expired
    expect_status(
        create_v2_space(
            srv.url,
            admin_token,
            {"space": "pag_journal", "mode": "journal", "maxBytes": 120, "maxBatchBytes": 40, "retentionMs": 60000},
        ),
        201,
        "create pag_journal",
    )
    tok_j = create_grant(srv.url, admin_token, "pag_journal", {"deviceId": "dev-j", "actor": "a-j"}).json()["token"]
    jb = [bytes([i]) * 40 for i in (1, 2, 3, 4)]
    for b in jb[:3]:
        expect_status(put_v2_block(srv.url, "pag_journal", tok_j, b, "journal", 1), 201, "put jb")
    jp1 = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/pag_journal/blocks?limit=1",
            headers={"Authorization": f"Bearer {tok_j}"},
        ),
        200,
        "journal page 1",
    ).json()
    jc1 = jp1["next"]
    # Upload jb[3] (40B) + jb5 (40B) to evict jb[0] AND jb[1] (which is > last_seq = jb[0].seq!)
    expect_status(put_v2_block(srv.url, "pag_journal", tok_j, jb[3], "journal", 1), 201, "evict jb0")
    expect_status(put_v2_block(srv.url, "pag_journal", tok_j, bytes([5]) * 40, "journal", 1), 201, "evict jb1")
    expect_error(
        http_request(
            srv.url,
            "GET",
            f"/v2/spaces/pag_journal/blocks?cursor={jc1}&limit=1",
            headers={"Authorization": f"Bearer {tok_j}"},
        ),
        410,
        "cursor_gap_expired",
        "evicted unread window invalidates cursor",
    )
    # Explicit re-list succeeds cleanly with updated evictedThroughSeq
    jp_relist = expect_status(
        http_request(
            srv.url,
            "GET",
            "/v2/spaces/pag_journal/blocks?limit=10",
            headers={"Authorization": f"Bearer {tok_j}"},
        ),
        200,
        "explicit re-list after gap",
    ).json()
    assert len(jp_relist["items"]) == 3 and jp_relist["cut"]["evictedThroughSeq"] > 0, jp_relist

    # Cursor TTL expiry test on a short-TTL server
    d_ttl = ctx.temp_dir()
    srv_ttl = ctx.start_server(d_ttl, admin_token=admin_token, cursor_ttl_ms=200)
    expect_status(
        create_v2_space(srv_ttl.url, admin_token, {"space": "ttl_space", "mode": "hosted", "maxBytes": 4096}),
        201,
        "create ttl_space",
    )
    tok_t = create_grant(srv_ttl.url, admin_token, "ttl_space", {"deviceId": "dev-t", "actor": "a-t"}).json()["token"]
    for i in range(3):
        expect_status(put_v2_block(srv_ttl.url, "ttl_space", tok_t, f"ttl-{i}".encode(), "journal", 1), 201, "put ttl")
    tp1 = expect_status(
        http_request(
            srv_ttl.url,
            "GET",
            "/v2/spaces/ttl_space/blocks?limit=1",
            headers={"Authorization": f"Bearer {tok_t}"},
        ),
        200,
        "ttl page 1",
    ).json()
    time.sleep(0.3)
    expect_error(
        http_request(
            srv_ttl.url,
            "GET",
            f"/v2/spaces/ttl_space/blocks?cursor={tp1['next']}&limit=1",
            headers={"Authorization": f"Bearer {tok_t}"},
        ),
        410,
        "cursor_expired",
        "expired cursor rejected with 410",
    )


# ---------------------------------------------------------------------------
# Slice 4: Atomic Checkpoint Publishing, Concurrency & Live Integrity Checks
# ---------------------------------------------------------------------------


def make_checkpoint_body(
    checkpoint_id: str,
    *,
    scope: str = "notes/main",
    format_epoch: int = 1,
    policy_epoch: int = 1,
    expected_revision: int = 0,
    request_id: str | None = None,
    parts: list[dict[str, Any]],
    required_blocks: list[str] | None = None,
    cut: Any = "enc-cut-v1",
    signer: str = "actor-a",
    proof: str = "sig-ed25519-placeholder",
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "checkpointId": checkpoint_id,
        "scope": scope,
        "formatEpoch": format_epoch,
        "policyEpoch": policy_epoch,
        "expectedRevision": expected_revision,
        "cut": cut,
        "parts": parts,
        "requiredBlocks": required_blocks or [],
        "signer": signer,
        "proof": proof,
    }
    if request_id is not None:
        body["requestId"] = request_id
    return body


def test_slice4_atomic_checkpoints_concurrency_and_integrity(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv = ctx.start_server(d, admin_token=admin_token)

    expect_status(
        create_v2_space(srv.url, admin_token, {"space": "cp_hosted", "mode": "hosted", "maxBytes": 65536}),
        201,
        "create cp_hosted",
    )
    expect_status(
        create_v2_space(
            srv.url, admin_token, {"space": "cp_journal", "mode": "journal", "maxBytes": 4096, "retentionMs": 60000}
        ),
        201,
        "create cp_journal",
    )
    expect_status(
        create_v2_space(srv.url, admin_token, {"space": "cp_peer", "mode": "peer", "maxBytes": 0}),
        201,
        "create cp_peer",
    )

    tok_a = create_grant(
        srv.url,
        admin_token,
        "cp_hosted",
        {"deviceId": "dev-a", "actor": "actor-a", "scopes": ["notes/main"]},
    ).json()["token"]
    tok_b = create_grant(
        srv.url,
        admin_token,
        "cp_hosted",
        {"deviceId": "dev-b", "actor": "actor-b", "scopes": ["notes/main"]},
    ).json()["token"]
    tok_no_cp = create_grant(
        srv.url,
        admin_token,
        "cp_hosted",
        {"deviceId": "dev-nocp", "actor": "actor-nocp", "operations": ["read", "write"]},
    ).json()["token"]
    tok_j = create_grant(srv.url, admin_token, "cp_journal", {"deviceId": "dev-j", "actor": "actor-j"}).json()["token"]
    tok_p = create_grant(srv.url, admin_token, "cp_peer", {"deviceId": "dev-p", "actor": "actor-p"}).json()["token"]

    snap1 = b"encrypted-snapshot-part-1"
    blob1 = b"encrypted-ref-blob-1"
    s1_id = sha256_hex(snap1)
    b1_id = sha256_hex(blob1)

    cp1_body = make_checkpoint_body(
        "cp-001",
        expected_revision=0,
        request_id="req-cp-001",
        parts=[{"partId": s1_id, "byteLength": len(snap1), "digest": s1_id}],
        required_blocks=[b1_id],
        signer="actor-a",
    )

    # 1. Mode & permission rejections
    expect_error(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_journal/checkpoints", headers={"Authorization": f"Bearer {tok_j}"}, json_body=cp1_body
        ),
        403,
        "mode_disallows_checkpoints",
        "journal disallows checkpoints",
    )
    expect_error(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_peer/checkpoints", headers={"Authorization": f"Bearer {tok_p}"}, json_body=cp1_body
        ),
        403,
        "mode_disallows_storage",
        "peer disallows checkpoints",
    )
    expect_error(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_no_cp}"}, json_body=cp1_body
        ),
        403,
        "grant_operation_denied",
        "grant without checkpoint op denied",
    )
    expect_error(
        http_request(
            srv.url,
            "POST",
            "/v2/spaces/cp_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_a}"},
            json_body={**cp1_body, "scope": "notes/secret"},
        ),
        403,
        "grant_scope_denied",
        "out-of-scope checkpoint denied",
    )
    expect_error(
        http_request(
            srv.url,
            "POST",
            "/v2/spaces/cp_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_a}"},
            json_body={k: v for k, v in cp1_body.items() if k != "requestId"},
        ),
        400,
        "missing_request_id",
        "missing requestId rejected",
    )
    expect_error(
        http_request(
            srv.url,
            "POST",
            "/v2/spaces/cp_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_a}", "Idempotency-Key": "different-key"},
            json_body=cp1_body,
        ),
        400,
        "request_id_mismatch",
        "mismatched Idempotency-Key and requestId",
    )
    expect_error(
        http_request(
            srv.url,
            "POST",
            "/v2/spaces/cp_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_a}"},
            json_body={**cp1_body, "policyEpoch": 99},
        ),
        409,
        "stale_policy_epoch",
        "stale policyEpoch in checkpoint",
    )

    # 2. Missing blocks -> 409 missing_blocks, status remains unrecoverable
    miss1 = expect_error(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_a}"}, json_body=cp1_body
        ),
        409,
        "missing_blocks",
        "checkpoint before blocks uploaded",
    )
    assert set(miss1.get("missingBlocks", [])) == {s1_id, b1_id}, miss1

    # Upload only snap1 -> blob1 still missing
    expect_status(put_v2_block(srv.url, "cp_hosted", tok_a, snap1, "snapshot", 1), 201, "put snap1")
    miss2 = expect_error(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_a}"}, json_body=cp1_body
        ),
        409,
        "missing_blocks",
        "checkpoint with blob1 missing",
    )
    assert miss2.get("missingBlocks") == [b1_id], miss2

    # Upload blob1, try wrong byteLength -> rejected as missing_blocks
    expect_status(put_v2_block(srv.url, "cp_hosted", tok_a, blob1, "blob", 1), 201, "put blob1")
    bad_len_body = make_checkpoint_body(
        "cp-001",
        expected_revision=0,
        request_id="req-cp-badlen",
        parts=[{"partId": s1_id, "byteLength": len(snap1) + 5, "digest": s1_id}],
        required_blocks=[b1_id],
    )
    expect_error(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_a}"}, json_body=bad_len_body
        ),
        409,
        "missing_blocks",
        "wrong part byteLength rejected",
    )

    # Publish cp-001 atomically -> 201 revision 1
    pub1 = expect_status(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_a}"}, json_body=cp1_body
        ),
        201,
        "publish cp-001",
    ).json()
    assert pub1["checkpointId"] == "cp-001" and pub1["revision"] == 1 and pub1["complete"] is True, pub1

    # Idempotent replay with same requestId -> 201 same revision; altered payload -> 409 idempotency_conflict
    pub1_replay = expect_status(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_a}"}, json_body=cp1_body
        ),
        201,
        "replay cp-001",
    ).json()
    assert pub1_replay["revision"] == 1 and pub1_replay["checkpointId"] == "cp-001", pub1_replay
    expect_error(
        http_request(
            srv.url,
            "POST",
            "/v2/spaces/cp_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_a}"},
            json_body={**cp1_body, "checkpointId": "cp-001-alt"},
        ),
        409,
        "idempotency_conflict",
        "checkpoint idempotency conflict",
    )

    # 3. Concurrent publish race at expectedRevision=1 -> 1 winner (201), 1 conflict (409)
    snap2a = b"encrypted-snapshot-2a"
    snap2b = b"encrypted-snapshot-2b"
    expect_status(put_v2_block(srv.url, "cp_hosted", tok_a, snap2a, "snapshot", 1), 201, "put snap2a")
    expect_status(put_v2_block(srv.url, "cp_hosted", tok_b, snap2b, "snapshot", 1), 201, "put snap2b")

    cp2a = make_checkpoint_body(
        "cp-002a",
        expected_revision=1,
        request_id="req-cp-2a",
        parts=[{"partId": sha256_hex(snap2a), "byteLength": len(snap2a), "digest": sha256_hex(snap2a)}],
        required_blocks=[b1_id],
        signer="actor-a",
    )
    cp2b = make_checkpoint_body(
        "cp-002b",
        expected_revision=1,
        request_id="req-cp-2b",
        parts=[{"partId": sha256_hex(snap2b), "byteLength": len(snap2b), "digest": sha256_hex(snap2b)}],
        required_blocks=[b1_id],
        signer="actor-b",
    )

    barrier = threading.Barrier(2)

    def race_publish(arg: tuple[str, dict[str, Any]]) -> HttpResponse:
        tok, body = arg
        barrier.wait(timeout=5.0)
        return http_request(
            srv.url,
            "POST",
            "/v2/spaces/cp_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok}"},
            json_body=body,
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        r_a, r_b = list(pool.map(race_publish, [(tok_a, cp2a), (tok_b, cp2b)]))

    statuses = sorted([r_a.status, r_b.status])
    assert statuses == [201, 409], f"Expected [201, 409], got {[r_a.status, r_b.status]}: {r_a.text} | {r_b.text}"
    winner, loser = (r_a, r_b) if r_a.status == 201 else (r_b, r_a)
    win_json = winner.json()
    lose_json = loser.json()
    assert win_json["revision"] == 2, win_json
    assert lose_json["error"] == "revision_conflict", lose_json
    assert lose_json["currentRevision"] == 2 and lose_json["latestCheckpointId"] == win_json["checkpointId"], lose_json

    # Loser merges and retries with expectedRevision=2 -> succeeds at revision 3
    cp3 = make_checkpoint_body(
        "cp-003-merged",
        expected_revision=2,
        request_id="req-cp-3",
        parts=[
            {"partId": sha256_hex(snap2a), "byteLength": len(snap2a), "digest": sha256_hex(snap2a)},
            {"partId": sha256_hex(snap2b), "byteLength": len(snap2b), "digest": sha256_hex(snap2b)},
        ],
        required_blocks=[b1_id],
        signer="actor-b",
    )
    pub3 = expect_status(
        http_request(
            srv.url, "POST", "/v2/spaces/cp_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_b}"}, json_body=cp3
        ),
        201,
        "publish merged cp-003",
    ).json()
    assert pub3["revision"] == 3, pub3

    # 4. GET /checkpoints/{id} and /latest + GET /status completeness
    latest = expect_status(
        http_request(srv.url, "GET", "/v2/spaces/cp_hosted/checkpoints/latest", headers={"Authorization": f"Bearer {tok_a}"}),
        200,
        "get latest checkpoint",
    ).json()
    assert latest["checkpointId"] == "cp-003-merged" and latest["revision"] == 3, latest
    assert latest["integrity"]["complete"] is True, latest
    assert latest["integrity"]["blocksPresent"] == 3 and latest["integrity"]["blocksTotal"] == 3, latest
    assert latest["integrity"]["serverGuarantee"] == "ciphertext_blocks_present", latest
    assert latest["integrity"]["clientVerificationRequired"] is True, latest

    st_ok = expect_status(
        http_request(srv.url, "GET", "/v2/spaces/cp_hosted/status", headers={"Authorization": f"Bearer {tok_a}"}),
        200,
        "status complete",
    ).json()
    assert st_ok["independentlyRecoverable"] is True, st_ok
    assert st_ok["latestCheckpoint"]["checkpointId"] == "cp-003-merged", st_ok
    assert st_ok["lastCompleteCheckpoint"]["checkpointId"] == "cp-003-merged", st_ok

    # 5. Guard against deleting block referenced by active checkpoint; forced delete flips integrity to incomplete
    expect_error(
        http_request(
            srv.url,
            "DELETE",
            f"/v2/spaces/cp_hosted/blocks/{b1_id}",
            headers={"Authorization": f"Bearer {tok_a}", "x-folio-policy-epoch": "1"},
        ),
        409,
        "block_referenced_by_checkpoint",
        "cannot delete checkpoint-referenced block without force",
    )
    expect_status(
        http_request(
            srv.url,
            "DELETE",
            f"/v2/spaces/cp_hosted/blocks/{b1_id}?force=true",
            headers={"Authorization": f"Bearer {tok_a}", "x-folio-policy-epoch": "1"},
        ),
        200,
        "forced delete of referenced block",
    )
    latest_broken = expect_status(
        http_request(srv.url, "GET", "/v2/spaces/cp_hosted/checkpoints/latest", headers={"Authorization": f"Bearer {tok_a}"}),
        200,
        "get latest after block loss",
    ).json()
    assert latest_broken["integrity"]["complete"] is False, latest_broken
    assert latest_broken["integrity"]["missingBlocks"] == [b1_id], latest_broken

    st_broken = expect_status(
        http_request(srv.url, "GET", "/v2/spaces/cp_hosted/status", headers={"Authorization": f"Bearer {tok_a}"}),
        200,
        "status after block loss",
    ).json()
    assert st_broken["independentlyRecoverable"] is False, st_broken
    assert st_broken["lastCompleteCheckpoint"] is None, st_broken
    assert st_broken["latestCheckpoint"]["complete"] is False, st_broken

    # Re-uploading lost block heals completeness immediately
    expect_status(put_v2_block(srv.url, "cp_hosted", tok_a, blob1, "blob", 1), 201, "re-upload lost blob1")
    st_healed = expect_status(
        http_request(srv.url, "GET", "/v2/spaces/cp_hosted/status", headers={"Authorization": f"Bearer {tok_a}"}),
        200,
        "status healed",
    ).json()
    assert st_healed["independentlyRecoverable"] is True, st_healed
    assert st_healed["lastCompleteCheckpoint"]["checkpointId"] == "cp-003-merged", st_healed


# ---------------------------------------------------------------------------
# Slice 5: Mode Transitions, Faults, Restart Persistence & Full Recovery (FR07)
# ---------------------------------------------------------------------------


def test_slice5_mode_transitions_faults_and_full_recovery_fr07(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv1 = ctx.start_server(d, admin_token=admin_token)

    # 1. Three modes coexisting on same server
    expect_status(
        create_v2_space(srv1.url, admin_token, {"space": "fr07_hosted", "mode": "hosted", "maxBytes": 65536}),
        201,
        "create fr07_hosted",
    )
    expect_status(
        create_v2_space(
            srv1.url,
            admin_token,
            {"space": "fr07_journal", "mode": "journal", "maxBytes": 1024, "maxBatchBytes": 512, "retentionMs": 60000},
        ),
        201,
        "create fr07_journal",
    )
    expect_status(
        create_v2_space(srv1.url, admin_token, {"space": "fr07_peer", "mode": "peer", "maxBytes": 0}),
        201,
        "create fr07_peer",
    )

    g_dev_a = create_grant(srv1.url, admin_token, "fr07_hosted", {"deviceId": "laptop-a", "actor": "actor-a"}).json()
    tok_a = g_dev_a["token"]
    tok_j = create_grant(srv1.url, admin_token, "fr07_journal", {"deviceId": "laptop-a", "actor": "actor-a"}).json()["token"]
    tok_p = create_grant(srv1.url, admin_token, "fr07_peer", {"deviceId": "laptop-a", "actor": "actor-a"}).json()["token"]

    # Journal & peer are NEVER independentlyRecoverable
    expect_status(put_v2_block(srv1.url, "fr07_journal", tok_j, b"j-only-op-1", "journal", 1), 201, "journal op")
    st_j = expect_status(
        http_request(srv1.url, "GET", "/v2/spaces/fr07_journal/status", headers={"Authorization": f"Bearer {tok_j}"}),
        200,
        "journal status",
    ).json()
    assert st_j["independentlyRecoverable"] is False and st_j["journalRange"]["count"] == 1, st_j
    st_p = expect_status(
        http_request(srv1.url, "GET", "/v2/spaces/fr07_peer/status", headers={"Authorization": f"Bearer {tok_p}"}),
        200,
        "peer status",
    ).json()
    assert st_p["independentlyRecoverable"] is False, st_p

    # 2. Device A populates hosted space and publishes complete checkpoint + journal tail
    part1 = bytes([(i * 13) % 256 for i in range(120)])
    part2 = b"snapshot-part-2-ciphertext"
    att1 = b"attachment-ciphertext-blob"
    jtail = b"journal-tail-after-checkpoint"
    for data, kind in [(part1, "snapshot"), (part2, "snapshot"), (att1, "blob"), (jtail, "journal")]:
        expect_status(put_v2_block(srv1.url, "fr07_hosted", tok_a, data, kind, 1), 201, f"put {kind}")

    cp_body = make_checkpoint_body(
        "cp-fr07-1",
        expected_revision=0,
        request_id="req-fr07-cp1",
        parts=[
            {"partId": sha256_hex(part1), "byteLength": len(part1), "digest": sha256_hex(part1)},
            {"partId": sha256_hex(part2), "byteLength": len(part2), "digest": sha256_hex(part2)},
        ],
        required_blocks=[sha256_hex(att1)],
        cut={"encryptedVector": "opaque-base64-v1"},
        signer="actor-a",
        proof="sig-a-001",
    )
    expect_status(
        http_request(
            srv1.url, "POST", "/v2/spaces/fr07_hosted/checkpoints", headers={"Authorization": f"Bearer {tok_a}"}, json_body=cp_body
        ),
        201,
        "publish cp-fr07-1",
    )

    # 3. Simulate total loss of Device A: revoke its grant + restart server
    expect_status(
        http_request(
            srv1.url,
            "DELETE",
            f"/v2/spaces/fr07_hosted/grants/{g_dev_a['grantId']}",
            headers={"Authorization": f"Bearer {admin_token}"},
        ),
        200,
        "revoke lost laptop-a",
    )
    fp1 = srv1.instance_fingerprint
    srv1.stop()

    srv2 = ctx.start_server(d, admin_token=admin_token, require_existing_identity=True)
    assert srv2.instance_fingerprint == fp1

    # Revoked laptop-a still rejected after restart
    expect_error(
        http_request(srv2.url, "GET", "/v2/spaces/fr07_hosted/status", headers={"Authorization": f"Bearer {tok_a}"}),
        401,
        "grant_revoked",
        "revoked grant persists across restart",
    )

    # 4. Bare-metal recovery onto brand-new Device B (read-only grant!)
    tok_b = create_grant(
        srv2.url,
        admin_token,
        "fr07_hosted",
        {"deviceId": "new-mac-b", "actor": "actor-b", "operations": ["read"]},
    ).json()["token"]

    st_b = expect_status(
        http_request(srv2.url, "GET", "/v2/spaces/fr07_hosted/status", headers={"Authorization": f"Bearer {tok_b}"}),
        200,
        "device B checks status",
    ).json()
    assert st_b["independentlyRecoverable"] is True, st_b
    assert st_b["lastCompleteCheckpoint"]["checkpointId"] == "cp-fr07-1", st_b
    assert st_b["semanticVectorScope"] == "client_only", st_b

    cp_b = expect_status(
        http_request(srv2.url, "GET", "/v2/spaces/fr07_hosted/checkpoints/latest", headers={"Authorization": f"Bearer {tok_b}"}),
        200,
        "device B fetches latest checkpoint",
    ).json()
    assert cp_b["integrity"]["complete"] is True, cp_b
    manifest = cp_b["manifest"]

    # Download part1 via 3 HTTP Range segments and verify SHA-256
    p1_id = manifest["parts"][0]["partId"]
    r1 = expect_status(
        http_request(
            srv2.url, "GET", f"/v2/spaces/fr07_hosted/blocks/{p1_id}", headers={"Authorization": f"Bearer {tok_b}", "Range": "bytes=0-39"}
        ),
        206,
        "recover part1 seg1",
    )
    r2 = expect_status(
        http_request(
            srv2.url, "GET", f"/v2/spaces/fr07_hosted/blocks/{p1_id}", headers={"Authorization": f"Bearer {tok_b}", "Range": "bytes=40-79"}
        ),
        206,
        "recover part1 seg2",
    )
    r3 = expect_status(
        http_request(
            srv2.url, "GET", f"/v2/spaces/fr07_hosted/blocks/{p1_id}", headers={"Authorization": f"Bearer {tok_b}", "Range": "bytes=80-"}
        ),
        206,
        "recover part1 seg3",
    )
    reassembled_p1 = r1.body + r2.body + r3.body
    assert reassembled_p1 == part1 and sha256_hex(reassembled_p1) == p1_id

    # Download part2, attachment, and journal tail via paginated list
    got_p2 = expect_status(
        http_request(srv2.url, "GET", f"/v2/spaces/fr07_hosted/blocks/{manifest['parts'][1]['partId']}", headers={"Authorization": f"Bearer {tok_b}"}),
        200,
        "recover part2",
    )
    assert got_p2.body == part2
    got_att = expect_status(
        http_request(srv2.url, "GET", f"/v2/spaces/fr07_hosted/blocks/{manifest['requiredBlocks'][0]}", headers={"Authorization": f"Bearer {tok_b}"}),
        200,
        "recover att1",
    )
    assert got_att.body == att1
    j_list = expect_status(
        http_request(srv2.url, "GET", "/v2/spaces/fr07_hosted/blocks?kind=journal&limit=10", headers={"Authorization": f"Bearer {tok_b}"}),
        200,
        "recover journal list",
    ).json()
    assert [x["id"] for x in j_list["items"]] == [sha256_hex(jtail)], j_list

    # 5. Mode Transition Safeguards: freezeWrites + recoverySources + separate reports
    tok_rw = create_grant(srv2.url, admin_token, "fr07_hosted", {"deviceId": "new-mac-rw", "actor": "actor-rw"}).json()["token"]

    # Explicit freezeWrites blocks writes (409 writes_frozen) while reads still work
    frozen_res = expect_status(
        http_request(
            srv2.url,
            "PATCH",
            "/v2/spaces/fr07_hosted",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"freezeWrites": True},
        ),
        200,
        "freeze remote writes",
    ).json()
    assert frozen_res["remoteWritesFrozen"] is True, frozen_res
    expect_error(
        put_v2_block(srv2.url, "fr07_hosted", tok_rw, b"blocked-while-frozen", "journal", 1),
        409,
        "writes_frozen",
        "write blocked while frozen",
    )
    expect_status(
        http_request(srv2.url, "GET", f"/v2/spaces/fr07_hosted/blocks/{p1_id}", headers={"Authorization": f"Bearer {tok_b}"}),
        200,
        "read allowed while frozen",
    )

    # Downgrade hosted -> journal WITHOUT verified recoverySources -> 409 recovery_source_required
    expect_error(
        http_request(
            srv2.url,
            "PATCH",
            "/v2/spaces/fr07_hosted",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"mode": "journal", "retentionMs": 60000, "purge": True},
        ),
        409,
        "recovery_source_required",
        "downgrade without recoverySources rejected",
    )
    expect_error(
        http_request(
            srv2.url,
            "PATCH",
            "/v2/spaces/fr07_hosted",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={
                "mode": "journal",
                "retentionMs": 60000,
                "purge": True,
                "recoverySources": [{"sourceId": "unverified-nas", "kind": "nas", "verified": False}],
            },
        ),
        409,
        "recovery_source_required",
        "downgrade with unverified recoverySource rejected",
    )

    # Downgrade hosted -> journal WITH verified recoverySource + backupRetentionMs + unfreeze
    trans = expect_status(
        http_request(
            srv2.url,
            "PATCH",
            "/v2/spaces/fr07_hosted",
            headers={"Authorization": f"Bearer {admin_token}", "Idempotency-Key": "mode-down-1"},
            json_body={
                "mode": "journal",
                "retentionMs": 60000,
                "purge": True,
                "freezeWrites": False,
                "backupRetentionMs": 300,
                "recoverySources": [{"sourceId": "new-mac-b", "kind": "device", "verified": True}],
            },
        ),
        200,
        "verified downgrade hosted->journal",
    ).json()
    assert trans["mode"] == "journal" and trans["policyEpoch"] == 2, trans
    assert trans["remoteWritesStopped"] is True and trans["frozenPriorPolicyEpoch"] == 1, trans
    assert trans["cleanup"]["status"] == "completed" and trans["cleanup"]["purgedBlocks"] == 3, trans
    assert trans["backup"]["expiresAt"] is not None and trans["backup"]["expired"] is False, trans
    assert trans["verifiedRecoverySource"] == "new-mac-b", trans

    # Old policy epoch (1) upload is rejected; current epoch (2) journal upload succeeds
    expect_error(
        put_v2_block(srv2.url, "fr07_hosted", tok_rw, b"old-epoch-write", "journal", 1),
        409,
        "stale_policy_epoch",
        "old epoch rejected after downgrade",
    )
    expect_status(
        put_v2_block(srv2.url, "fr07_hosted", tok_rw, b"new-epoch-journal-op", "journal", 2),
        201,
        "new epoch journal write accepted",
    )

    # After backupRetentionMs elapses, status reports backupExpired: true and independentlyRecoverable: false
    time.sleep(0.35)
    st_after = expect_status(
        http_request(srv2.url, "GET", "/v2/spaces/fr07_hosted/status", headers={"Authorization": f"Bearer {tok_b}"}),
        200,
        "status after downgrade and backup expiry",
    ).json()
    assert st_after["independentlyRecoverable"] is False, st_after
    assert st_after["transition"]["cleanupComplete"] is True, st_after
    assert st_after["transition"]["backupExpired"] is True, st_after
    assert st_after["transition"]["lastRecoverySource"] == "new-mac-b", st_after

    # 6. Upgrade peer -> hosted: requires no recoverySources, stays unrecoverable until complete checkpoint
    up_res = expect_status(
        http_request(
            srv2.url,
            "PATCH",
            "/v2/spaces/fr07_peer",
            headers={"Authorization": f"Bearer {admin_token}"},
            json_body={"mode": "hosted", "maxBytes": 4096},
        ),
        200,
        "upgrade peer->hosted",
    ).json()
    assert up_res["mode"] == "hosted" and up_res["policyEpoch"] == 2, up_res
    st_up = expect_status(
        http_request(srv2.url, "GET", "/v2/spaces/fr07_peer/status", headers={"Authorization": f"Bearer {tok_p}"}),
        200,
        "upgraded peer status before checkpoint",
    ).json()
    assert st_up["independentlyRecoverable"] is False, st_up


def test_slice6_fault_injection_disk_loss_ttl_pagination_and_resumable_cleanup(ctx: TestContext) -> None:
    d = ctx.temp_dir()
    admin_token = rand_token()
    srv1 = ctx.start_server(d, admin_token=admin_token)

    # 1. TTL expiry during pagination (not just FIFO) -> 410 cursor_gap_expired
    expect_status(
        create_v2_space(
            srv1.url,
            admin_token,
            {"space": "ttl_pag", "mode": "journal", "maxBytes": 4096, "retentionMs": 450},
        ),
        201,
        "create ttl_pag",
    )
    tok_j = create_grant(srv1.url, admin_token, "ttl_pag", {"deviceId": "dj", "actor": "aj"}).json()["token"]
    expect_status(put_v2_block(srv1.url, "ttl_pag", tok_j, b"ttl-j-1", "journal", 1), 201, "put j1")
    expect_status(put_v2_block(srv1.url, "ttl_pag", tok_j, b"ttl-j-2", "journal", 1), 201, "put j2")
    time.sleep(0.25)
    expect_status(put_v2_block(srv1.url, "ttl_pag", tok_j, b"ttl-j-3", "journal", 1), 201, "put j3")
    p1 = expect_status(
        http_request(srv1.url, "GET", "/v2/spaces/ttl_pag/blocks?limit=1", headers={"Authorization": f"Bearer {tok_j}"}),
        200,
        "ttl_pag page 1",
    ).json()
    assert len(p1["items"]) == 1 and p1.get("next"), p1
    time.sleep(0.30)  # j1 & j2 expire while j3 is still alive
    expect_error(
        http_request(
            srv1.url,
            "GET",
            f"/v2/spaces/ttl_pag/blocks?cursor={p1['next']}&limit=1",
            headers={"Authorization": f"Bearer {tok_j}"},
        ),
        410,
        "cursor_gap_expired",
        "TTL expiry inside unread window invalidates cursor",
    )

    # 2. Disk fault on hosted checkpoint block & interrupted cleanup recovery across restart
    expect_status(
        create_v2_space(srv1.url, admin_token, {"space": "fault_hosted", "mode": "hosted", "maxBytes": 65536}),
        201,
        "create fault_hosted",
    )
    tok_f = create_grant(srv1.url, admin_token, "fault_hosted", {"deviceId": "df", "actor": "af"}).json()["token"]
    snap = b"fault-test-snapshot-bytes"
    sid = sha256_hex(snap)
    expect_status(put_v2_block(srv1.url, "fault_hosted", tok_f, snap, "snapshot", 1), 201, "put fault snap")
    cp = make_checkpoint_body(
        "cp-fault-1",
        expected_revision=0,
        request_id="req-cp-fault-1",
        parts=[{"partId": sid, "byteLength": len(snap), "digest": sid}],
    )
    expect_status(
        http_request(
            srv1.url,
            "POST",
            "/v2/spaces/fault_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_f}"},
            json_body=cp,
        ),
        201,
        "publish cp-fault-1",
    )

    # Simulate physical blob file disappearance on disk while server is running
    blob_files = list((d / "spaces").glob(f"*/blobs/{sid}"))
    assert len(blob_files) == 1, blob_files
    blob_files[0].unlink()

    # Server immediately detects missing file on disk -> complete=False, independentlyRecoverable=False
    cp_after_fault = expect_status(
        http_request(
            srv1.url, "GET", "/v2/spaces/fault_hosted/checkpoints/latest", headers={"Authorization": f"Bearer {tok_f}"}
        ),
        200,
        "checkpoint detects disk loss",
    ).json()
    assert cp_after_fault["integrity"]["complete"] is False, cp_after_fault
    assert cp_after_fault["integrity"]["missingBlocks"] == [sid], cp_after_fault
    st_after_fault = expect_status(
        http_request(srv1.url, "GET", "/v2/spaces/fault_hosted/status", headers={"Authorization": f"Bearer {tok_f}"}),
        200,
        "status detects disk loss",
    ).json()
    assert st_after_fault["independentlyRecoverable"] is False, st_after_fault

    # Restore file and simulate interrupted cleanup_pending='all' across restart
    blob_files[0].write_bytes(snap)
    srv1.stop()
    conn = sqlite3.connect(d / "meta.sqlite")
    try:
        conn.execute("UPDATE spaces SET cleanup_pending = 'all' WHERE space = ?", ("fault_hosted",))
        conn.commit()
    finally:
        conn.close()

    srv2 = ctx.start_server(d, admin_token=admin_token, require_existing_identity=True)
    # Restart finished pending cleanup and cleared checkpoints + blocks cleanly
    st_clean = expect_status(
        http_request(srv2.url, "GET", "/v2/spaces/fault_hosted/status", headers={"Authorization": f"Bearer {tok_f}"}),
        200,
        "status after interrupted cleanup restart",
    ).json()
    assert st_clean["blockCount"] == 0 and st_clean["usedBytes"] == 0, st_clean
    assert st_clean["independentlyRecoverable"] is False, st_clean
    assert st_clean["latestCheckpoint"] is None, st_clean
    assert st_clean["transition"]["cleanupComplete"] is True, st_clean

    # Checkpoint requestId idempotency across restart: publish new checkpoint on srv2, restart srv3, replay!
    snap_new = b"post-cleanup-snap"
    sid_new = sha256_hex(snap_new)
    expect_status(put_v2_block(srv2.url, "fault_hosted", tok_f, snap_new, "snapshot", 1), 201, "put snap_new")
    cp_new = make_checkpoint_body(
        "cp-fault-2",
        expected_revision=1,
        request_id="req-persist-idem",
        parts=[{"partId": sid_new, "byteLength": len(snap_new), "digest": sid_new}],
    )
    pub_new = expect_status(
        http_request(
            srv2.url,
            "POST",
            "/v2/spaces/fault_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_f}"},
            json_body=cp_new,
        ),
        201,
        "publish cp-fault-2",
    ).json()
    assert pub_new["revision"] == 2, pub_new
    srv2.stop()

    srv3 = ctx.start_server(d, admin_token=admin_token, require_existing_identity=True)
    replay_after_restart = expect_status(
        http_request(
            srv3.url,
            "POST",
            "/v2/spaces/fault_hosted/checkpoints",
            headers={"Authorization": f"Bearer {tok_f}"},
            json_body=cp_new,
        ),
        201,
        "replay checkpoint requestId after restart",
    ).json()
    assert replay_after_restart["revision"] == 2 and replay_after_restart["checkpointId"] == "cp-fault-2", replay_after_restart


ALL_TESTS: list[tuple[str, Callable[[TestContext], None]]] = [
    ("slice1_v2_discovery_grants_and_no_v1_downgrade", test_slice1_v2_discovery_grants_and_no_v1_downgrade),
    ("slice2_v2_blocks_policy_epoch_idempotency_and_ranges", test_slice2_v2_blocks_policy_epoch_idempotency_and_ranges),
    ("slice3_stable_pagination_inserts_expiry_and_bindings", test_slice3_stable_pagination_inserts_expiry_and_bindings),
    ("slice4_atomic_checkpoints_concurrency_and_integrity", test_slice4_atomic_checkpoints_concurrency_and_integrity),
    ("slice5_mode_transitions_faults_and_full_recovery_fr07", test_slice5_mode_transitions_faults_and_full_recovery_fr07),
    ("slice6_fault_injection_disk_loss_ttl_pagination_and_resumable_cleanup", test_slice6_fault_injection_disk_loss_ttl_pagination_and_resumable_cleanup),
]


def resolve_server_cmd(args: argparse.Namespace) -> tuple[list[str], bool]:
    if args.cmd:
        return list(args.cmd), False
    binary = Path(args.bin) if args.bin else default_server_binary()
    if not binary.exists():
        raise SystemExit(f"ERROR: Folio server binary not found at {binary}.")
    return [str(binary.resolve())], True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Folio server v2 (F6/FR07) black-box E2E tests.")
    parser.add_argument("--bin", type=Path, default=None)
    parser.add_argument("--cmd", nargs="+", default=None)
    parser.add_argument("-k", "--filter", default=None)
    args = parser.parse_args(argv)
    server_cmd, strip_path = resolve_server_cmd(args)

    selected = [(n, fn) for n, fn in ALL_TESTS if args.filter is None or args.filter in n]
    if not selected:
        print(f"ERROR: no tests matched filter {args.filter!r}", file=sys.stderr)
        return 2

    print(f"Running {len(selected)} Folio server v2 tests against: {' '.join(server_cmd)}")
    passed = 0
    failed: list[tuple[str, str]] = []
    t0_all = time.monotonic()

    for name, fn in selected:
        ctx = TestContext(server_cmd, strip_path=strip_path)
        t0 = time.monotonic()
        try:
            fn(ctx)
            print(f"  PASS  {name} ({time.monotonic() - t0:.2f}s)")
            passed += 1
        except Exception as exc:
            print(f"  FAIL  {name} ({time.monotonic() - t0:.2f}s): {exc}", file=sys.stderr)
            tb = traceback.format_exc()
            stderr_notes = [s.stderr_text().strip() for s in ctx._servers if s.stderr_text().strip()]
            if stderr_notes:
                tb += "\n--- captured server stderr ---\n" + "\n---\n".join(stderr_notes)
            failed.append((name, tb))
        finally:
            ctx.cleanup()

    elapsed = time.monotonic() - t0_all
    if failed:
        print("\n=== FAILURE DETAILS ===", file=sys.stderr)
        for name, tb in failed:
            print(f"\n[{name}]\n{tb}", file=sys.stderr)
        print(f"\nFAILED: {len(failed)}/{len(selected)} failed, {passed} passed ({elapsed:.2f}s)", file=sys.stderr)
        return 1
    print(f"\nOK: {passed}/{len(selected)} tests passed ({elapsed:.2f}s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
