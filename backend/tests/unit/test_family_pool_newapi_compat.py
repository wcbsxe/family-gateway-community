"""End-to-end synthetic compatibility test with real New API v1.0.0-rc.52 binary.

Proves without real model consumption:
1. Real New API channel `header_override` passes `X-Family-Pool` alongside existing
   `param_override.operations` (`channel_rules([5])` + `thinkingConfig`).
2. Pool requests with valid HMAC `X-Family-Pool` suppress contributor's `inject_text`
   and `auto_continue_enabled`.
3. Normal member requests without `X-Family-Pool` keep `inject_text` and trigger
   `auto_continue_enabled` on truncated stream.
4. External spoofed `X-Family-Pool` passing through real `relay/router.js` is stripped
   before reaching New API, so it cannot bypass isolation.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import secrets
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
import uvicorn

from aistudio_api.family.database import open_database
from aistudio_api.family.identity import (
    POOL_HEADER,
    channel_rules,
    sign_pool_bypass,
    verify_pool_bypass,
)
from aistudio_api.family.prefs import set_group_prefs, set_member_prefs

REPO_ROOT = Path(__file__).resolve().parents[3]
# When run from .build/<name>/tests/unit, parents[3] is .build; locate repo root cleanly.
if not (REPO_ROOT / "relay" / "router.js").is_file():
    for candidate in Path(__file__).resolve().parents:
        if (candidate / "relay" / "router.js").is_file():
            REPO_ROOT = candidate
            break

NEW_API_EXE = Path(os.getenv("NEW_API_EXE") or ".").resolve()
HOST = "127.0.0.1"
MODEL = "gemini-helium"
SECRET_INJECT = "PRIVATE_CONTRIB_INJECT_COMPAT_999"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind((HOST, 0))
        return int(s.getsockname()[1])


def _wait_http(url: str, timeout_s: float = 20.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err: Exception | None = None
    with httpx.Client(trust_env=False, timeout=2.0) as client:
        while time.monotonic() < deadline:
            try:
                r = client.get(url)
                if r.status_code < 500:
                    return
            except Exception as exc:
                last_err = exc
            time.sleep(0.1)
    raise TimeoutError(f"service did not start at {url}: {last_err}")


@contextmanager
def _run_new_api(work: Path, port: int):
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper()
        in (
            "SYSTEMROOT",
            "TEMP",
            "TMP",
            "PATH",
            "WINDIR",
            "SYSTEMDRIVE",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "HOME",
        )
    }
    env.update(
        HOST=HOST,
        PORT=str(port),
        SQLITE_PATH="lab.db",
        UPDATE_TASK="false",
        HTTP_PROXY="http://127.0.0.1:1",
        HTTPS_PROXY="http://127.0.0.1:1",
        NO_PROXY=HOST,
    )
    env["SESSION_SECRET"] = secrets.token_hex(32)
    env["CRYPTO_SECRET"] = secrets.token_hex(32)
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with (work / "new-api.log").open("wb") as log:
        proc = subprocess.Popen(
            [str(NEW_API_EXE)],
            cwd=work,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            creationflags=creationflags,
        )
        try:
            _wait_http(f"http://{HOST}:{port}/api/status")
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)


@contextmanager
def _run_relay(relay_port: int, dest_port: int, usage_port: int, state_dir: Path):
    node_bin = shutil.which("node")
    if not node_bin:
        pytest.skip("node binary not available")
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper() in ("SYSTEMROOT", "TEMP", "TMP", "PATH", "WINDIR", "SYSTEMDRIVE")
    }
    env.update(
        PORT=str(relay_port),
        DEST=str(dest_port),
        FAMILY_USAGE_PORT=str(usage_port),
        FAMILY_PUBLIC_DOMAIN="family.example.test",
        FAMILY_PROFILE="production",
        FAMILY_CAPACITY="5",
        STATE_DIRECTORY=str(state_dir),
        CREDENTIALS_DIRECTORY=str(state_dir),
        FAMILY_KEEPALIVE_MS="15000",
        FAMILY_FIRST_KEEPALIVE_MS="5000",
    )
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.Popen(
        [node_bin, str(REPO_ROOT / "relay" / "router.js")],
        cwd=REPO_ROOT,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
    )
    try:
        _wait_http(f"http://{HOST}:{relay_port}/family/api/status")
        yield proc
    finally:
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
        finally:
            if proc.stderr is not None:
                proc.stderr.close()


def _seed_new_api_db(
    db_path: Path,
    backend_port: int,
    channel_key: str,
    member_sk: str,
    audit_credential: str = "",
    header_override_obj: dict[str, str] | None = None,
) -> None:
    with closing(sqlite3.connect(db_path)) as db:
        cols = {row[1] for row in db.execute("PRAGMA table_info(channels)").fetchall()}
        assert "header_override" in cols, f"channels.header_override missing: {cols}"

        db.execute(
            "insert or replace into setups(version,initialized_at) values (?,?)",
            ("v1.0.0-rc.52", int(time.time())),
        )
        if audit_credential:
            db.execute(
                """insert or replace into users(id,username,password,role,status,quota,"group",used_quota,request_count,setting,access_token)
                   values(1,'admin','disabled',100,1,10000000,'default',0,0,'{}',?)""",
                (audit_credential,),
            )
        db.execute(
            """insert or replace into users(id,username,password,role,status,quota,"group",used_quota,request_count,setting)
               values(5,'member5','disabled',1,1,10000000,'default',0,0,'{}')"""
        )
        db.execute(
            """insert or replace into tokens(id,user_id,key,name,status,expired_time,remain_quota,unlimited_quota,used_quota,"group",model_limits_enabled,model_limits)
               values(501,5,?,'pool-sub-5',1,-1,10000000,1,0,'default',1,?)""",
            (member_sk, f"{MODEL},完整输出-{MODEL}-high"),
        )
        param_override = {
            "operations": [
                {
                    "mode": "set",
                    "path": "generationConfig.thinkingConfig",
                    "value": {"thinkingLevel": "high"},
                },
                *channel_rules([5]),
            ]
        }
        eff_header_override = (
            {POOL_HEADER: f"{{client_header:{POOL_HEADER}}}"}
            if header_override_obj is None
            else header_override_obj
        )
        db.execute(
            """insert into channels(id,type,key,status,name,base_url,models,"group",priority,weight,auto_ban,channel_info,setting,settings,param_override,header_override)
               values(51,24,?,1,'fg-compat',?,?,'default',1,1,0,'{}','{}','{}',?,?)""",
            (
                channel_key,
                f"http://{HOST}:{backend_port}",
                f"{MODEL},完整输出-{MODEL}-high",
                json.dumps(param_override),
                json.dumps(eff_header_override) if eff_header_override else "",
            ),
        )
        for m in (MODEL, f"完整输出-{MODEL}-high"):
            db.execute(
                """insert into abilities("group",model,channel_id,enabled,priority,weight)
                   values('default',?,51,1,1,1)""",
                (m,),
            )
        for k, v in {
            "ModelRatio": {MODEL: 1, f"完整输出-{MODEL}-high": 1},
            "CompletionRatio": {MODEL: 1, f"完整输出-{MODEL}-high": 1},
            "CacheRatio": {MODEL: 1, f"完整输出-{MODEL}-high": 1},
            "GroupRatio": {"default": 1},
            "RetryTimes": 0,
            "LogConsumeEnabled": True,
        }.items():
            db.execute(
                "insert or replace into options(key,value) values(?,?)",
                (k, json.dumps(v)),
            )
        db.commit()


def _encrypt_pool_subkey(plaintext: str, raw_secret: str) -> dict[str, object]:
    """Encrypt via relay/family-pool.js itself so no extra Python dependency is needed."""
    node_bin = shutil.which("node")
    if not node_bin:
        pytest.skip("node binary not available")
    script = (
        "const crypto=require('node:crypto');"
        "const p=require(process.argv[1]);"
        "const k=crypto.createHash('sha256').update(process.argv[3],'utf8').digest();"
        "console.log(JSON.stringify(p.encryptSecret(process.argv[2],k)));"
    )
    out = subprocess.check_output(
        [node_bin, "-e", script, str(REPO_ROOT / "relay" / "family-pool.js"), plaintext, raw_secret],
        text=True,
    )
    return json.loads(out)


def _set_channel_header_override(db_path: Path, value: str) -> None:
    with closing(sqlite3.connect(db_path)) as db:
        db.execute("update channels set header_override=? where id=51", (value,))
        db.commit()


def test_real_new_api_pool_isolation_guard_blocks_missing_header_override(monkeypatch) -> None:
    """Real New API v1.0.0-rc.52 + real relay/router.js + synthetic FastAPI backend.

    Verifies:
    1. Valid header_override (`{client_header:X-Family-Pool}`): pool call succeeds with
       inject_text & auto_continue suppressed (1 backend call).
    2. Missing header_override: pool call fails closed with HTTP 503 and 0 backend calls,
       while ordinary member request still returns 200 with personal prefs intact (2 calls).
    3. Invalid trailing-pipe header_override (`{client_header:X-Family-Pool|}`): pool call
       fails closed with HTTP 503 and 0 backend calls.
    """
    if not NEW_API_EXE.is_file():
        pytest.skip("Set NEW_API_EXE to the New API executable to run compatibility tests")

    with tempfile.TemporaryDirectory(prefix="fg-pool-guard-") as tmp:
        work = Path(tmp)
        state_dir = work / "state"
        state_dir.mkdir()
        channel_key = "synth-ch-" + secrets.token_hex(8)
        member_sk = secrets.token_hex(24)
        admin_audit_tok = secrets.token_hex(24)
        pool_secret = "synth-pool-master-" + secrets.token_hex(8)
        agg_key = "sk-" + "wdpool-" + secrets.token_hex(12)
        day = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")

        (state_dir / "family-control").write_text("ctrl-key-synth", encoding="utf-8")
        (state_dir / "family-channel").write_text(channel_key, encoding="utf-8")
        (state_dir / "pool-secret").write_text(pool_secret, encoding="utf-8")
        (state_dir / "pool-channel-audit-token").write_text(admin_audit_tok, encoding="utf-8")
        (state_dir / "key-pool.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "settings": {
                        "enabled": True,
                        "allowed_families": [MODEL],
                        "default_max_concurrent": 3,
                    },
                    "contributors": {
                        "5": {
                            "member_id": 5,
                            "group": "family01",
                            "token_group": "default",
                            "slot": 1,
                            "name": "M5",
                            "token_id": 501,
                            "token_name": "[鼠粮收集器] Helium #000001",
                            "families": [MODEL],
                            "models": [MODEL, f"完整输出-{MODEL}-high"],
                            "daily_req_limit": 0,
                            "reserve_pct": 0,
                            "enabled": True,
                            "auto_paused": False,
                            "auto_pause_reason": "",
                            "encrypted_key": _encrypt_pool_subkey("sk-" + member_sk, pool_secret),
                            "stats": {
                                "day": day,
                                "requests": 0,
                                "tokens": 0,
                                "total_requests": 0,
                                "total_tokens": 0,
                                "last_used_ms": 0,
                            },
                        }
                    },
                    "creators": {
                        "2": {
                            "member_id": 2,
                            "group": "family01",
                            "name": "Creator2",
                            "enabled": True,
                            "allowed_families": [MODEL],
                            "max_concurrent": 3,
                            "daily_req_limit": 0,
                            "key_hash": hashlib.sha256(agg_key.encode("utf-8")).hexdigest(),
                            "key_prefix": "sk-wdpool-test",
                            "stats": {
                                "day": day,
                                "requests": 0,
                                "tokens": 0,
                                "total_requests": 0,
                                "total_tokens": 0,
                                "last_used_ms": 0,
                            },
                        }
                    },
                    "events": [],
                }
            ),
            encoding="utf-8",
        )

        monkeypatch.setenv("FAMILY_PROFILE", "production")
        monkeypatch.setenv("FAMILY_CAPACITY", "5")
        monkeypatch.setenv("AISTUDIO_WEB_PASSWORD", "synth-admin-pass")
        monkeypatch.setenv("AISTUDIO_FAMILY_CHANNEL_KEY", channel_key)

        fam_db_path = work / "family.db"
        db = open_database(fam_db_path)
        now_ns = time.time_ns()
        with db:
            db.execute("UPDATE slots SET paused=0 WHERE id=1")
            db.execute(
                "INSERT INTO bindings(slot, member, account, shared, started_ns) VALUES(1, 5, '0123456789abcdef', 0, ?)",
                (now_ns,),
            )
        set_group_prefs(
            db,
            retry_enabled=True,
            inject_enabled=True,
            first_token_redraw_enabled=True,
            auto_continue_enabled=True,
        )
        set_member_prefs(
            db,
            5,
            retry_mode="aggressive",
            inject_enabled=True,
            inject_position="user_tail",
            inject_text=SECRET_INJECT,
            inject_skip_non_stream=False,
            first_token_redraw_enabled=False,
            auto_continue_enabled=True,
        )
        db.close()
        monkeypatch.setenv("AISTUDIO_FAMILY_DB", str(fam_db_path))

        from types import SimpleNamespace

        from starlette.requests import Request as StarletteRequest

        from aistudio_api.api.app import app
        from aistudio_api.api.dependencies import get_client
        from aistudio_api.application import api_service_gemini as gemini
        from aistudio_api.family.bindings import Bindings
        from aistudio_api.family.sessions import Route
        from aistudio_api.infrastructure.gateway.client import PreparedRequest
        from aistudio_api.infrastructure.gateway.session import SessionContext
        from aistudio_api.infrastructure.gateway.wire_parser import parse_usage_metadata

        capture: dict[str, object] = {}
        partial_text = "这是一段用于验证渠道隔离门禁的合成流内容。" * 10
        fake_usage = parse_usage_metadata([120, 20, 180, 0, None, None, None, None, None, 40])

        client = MagicMock()

        async def fake_prepare(**kwargs):
            calls = capture.setdefault("calls", [])
            assert isinstance(calls, list)
            calls.append(str(kwargs))
            return PreparedRequest(
                url="http://127.0.0.1:1",
                headers={},
                body="[]",
                ctx=SessionContext(cookies={"SID": "fake"}),
            )

        client.prepare_request = fake_prepare

        async def fake_stream(**_kwargs):
            calls = capture.get("calls") or []
            if len(calls) == 1:
                yield "body", partial_text
                yield "usage", fake_usage.copy()
                return
            yield "body", "续写结尾标记"
            yield "finish_reason", 1
            yield "usage", fake_usage.copy()
            yield "done", None

        client.stream_generate_content = fake_stream
        monkeypatch.setattr(gemini, "ensure_active_account", AsyncMock(return_value=None))
        app.dependency_overrides[get_client] = lambda: client

        bindings = Bindings(fam_db_path)

        async def fake_route_fn(binding):
            return Route(
                binding=binding,
                client=client,
                ctx=SessionContext(cookies={"SID": "fake"}),
            )

        prev_family = getattr(app.state, "family", None)
        app.state.family = SimpleNamespace(
            key=channel_key,
            bindings=bindings,
            route=fake_route_fn,
            close=lambda: asyncio.sleep(0),
        )

        async def inspected_asgi(scope, receive, send):
            if scope["type"] == "http" and str(scope.get("path", "")).endswith(":streamGenerateContent"):
                req_obj = StarletteRequest(scope)
                capture["pool_verified"] = verify_pool_bypass(req_obj, channel_key, 5)
            await app(scope, receive, send)

        new_api_port = _free_port()
        relay_port = _free_port()
        usage_port = _free_port()

        async def run_cases() -> None:
            sock = socket.socket()
            sock.bind((HOST, 0))
            backend_port = int(sock.getsockname()[1])

            with _run_new_api(work, new_api_port):
                pass
            _seed_new_api_db(
                work / "lab.db",
                backend_port,
                channel_key,
                member_sk,
                audit_credential=admin_audit_tok,
            )

            server = uvicorn.Server(
                uvicorn.Config(inspected_asgi, lifespan="off", host=HOST, log_level="error")
            )
            task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("backend failed to start")
                    await asyncio.sleep(0.05)

                def call_relay(bearer: str):
                    capture.clear()
                    with httpx.Client(trust_env=False, timeout=20.0) as hc:
                        r = hc.post(
                            f"http://{HOST}:{relay_port}/v1/chat/completions",
                            headers={"Authorization": f"Bearer {bearer}"},
                            json={
                                "model": MODEL,
                                "stream": True,
                                "messages": [{"role": "user", "content": "隔离门禁测试"}],
                            },
                        )
                    return r, dict(capture)

                # Case 1: Valid header_override -> shared pool request succeeds and isolates prefs
                with _run_new_api(work, new_api_port), _run_relay(
                    relay_port, new_api_port, usage_port, state_dir
                ):
                    r1, c1 = await asyncio.to_thread(call_relay, agg_key)
                    assert r1.status_code == 200, r1.text[:300]
                    assert c1["pool_verified"] is True
                    assert len(c1["calls"]) == 1
                    assert SECRET_INJECT not in c1["calls"][0]
                    assert "续写结尾标记" not in r1.text

                # Case 2: Remove header_override -> pool call blocked 503 (0 backend calls),
                # while normal member request still succeeds 200 with personal prefs intact!
                _set_channel_header_override(work / "lab.db", "")
                with _run_new_api(work, new_api_port), _run_relay(
                    relay_port, new_api_port, usage_port, state_dir
                ):
                    r2, c2 = await asyncio.to_thread(call_relay, agg_key)
                    assert r2.status_code == 503, r2.text[:300]
                    assert c2 == {}, f"blocked pool call must NOT reach backend, got {c2}"

                    r2m, c2m = await asyncio.to_thread(call_relay, "sk-" + member_sk)
                    assert r2m.status_code == 200, r2m.text[:300]
                    assert c2m["pool_verified"] is False
                    assert len(c2m["calls"]) == 2
                    assert SECRET_INJECT in c2m["calls"][0]

                # Case 3: Broken trailing-pipe header_override -> pool call blocked 503 (0 backend calls)
                _set_channel_header_override(
                    work / "lab.db",
                    json.dumps({POOL_HEADER: f"{{client_header:{POOL_HEADER}|}}"}),
                )
                with _run_new_api(work, new_api_port), _run_relay(
                    relay_port, new_api_port, usage_port, state_dir
                ):
                    r3, c3 = await asyncio.to_thread(call_relay, agg_key)
                    assert r3.status_code == 503, r3.text[:300]
                    assert c3 == {}, f"invalid header_override must NOT reach backend, got {c3}"
            finally:
                server.should_exit = True
                await task
                sock.close()
                app.dependency_overrides.clear()
                app.state.family = prev_family
                bindings.close()

        asyncio.run(run_cases())


def test_real_new_api_header_passthrough_and_router_strip(monkeypatch) -> None:
    if not NEW_API_EXE.is_file():
        pytest.skip("Set NEW_API_EXE to the New API executable to run compatibility tests")

    with tempfile.TemporaryDirectory(prefix="fg-pool-compat-") as tmp:
        work = Path(tmp)
        state_dir = work / "state"
        state_dir.mkdir()
        channel_key = "synth-ch-" + secrets.token_hex(8)
        member_sk = secrets.token_hex(24)
        (state_dir / "family-control").write_text("ctrl-key-synth", encoding="utf-8")

        monkeypatch.setenv("FAMILY_PROFILE", "production")
        monkeypatch.setenv("FAMILY_CAPACITY", "5")
        monkeypatch.setenv("AISTUDIO_WEB_PASSWORD", "synth-admin-pass")
        monkeypatch.setenv("AISTUDIO_FAMILY_CHANNEL_KEY", channel_key)

        fam_db_path = work / "family.db"
        db = open_database(fam_db_path)
        now_ns = time.time_ns()
        with db:
            db.execute("UPDATE slots SET paused=0 WHERE id=1")
            db.execute(
                "INSERT INTO bindings(slot, member, account, shared, started_ns) VALUES(1, 5, '0123456789abcdef', 0, ?)",
                (now_ns,),
            )
        set_group_prefs(
            db,
            retry_enabled=True,
            inject_enabled=True,
            first_token_redraw_enabled=True,
            auto_continue_enabled=True,
        )
        set_member_prefs(
            db,
            5,
            retry_mode="aggressive",
            inject_enabled=True,
            inject_position="user_tail",
            inject_text=SECRET_INJECT,
            inject_skip_non_stream=False,
            first_token_redraw_enabled=False,
            auto_continue_enabled=True,
        )
        db.close()

        monkeypatch.setenv("AISTUDIO_FAMILY_DB", str(fam_db_path))

        # Assemble minimal synthetic backend app with REAL bind_request + REAL stream_generate_content
        from types import SimpleNamespace

        from aistudio_api.api.app import app
        from aistudio_api.api.dependencies import get_client
        from aistudio_api.application import api_service_gemini as gemini
        from aistudio_api.family.bindings import Bindings
        from aistudio_api.family.sessions import Route
        from aistudio_api.infrastructure.gateway.client import PreparedRequest
        from aistudio_api.infrastructure.gateway.session import SessionContext
        from aistudio_api.infrastructure.gateway.wire_parser import parse_usage_metadata

        capture: dict[str, object] = {}
        partial_text = "这是一段通过真实网关验证偏好隔离的合成流内容。" * 10
        fake_usage = parse_usage_metadata([120, 20, 180, 0, None, None, None, None, None, 40])

        client = MagicMock()
        async def fake_prepare(**kwargs):
            calls = capture.setdefault("calls", [])
            assert isinstance(calls, list)
            calls.append(str(kwargs))
            return PreparedRequest(
                url="http://127.0.0.1:1",
                headers={},
                body="[]",
                ctx=SessionContext(cookies={"SID": "fake"}),
            )

        client.prepare_request = fake_prepare

        async def fake_stream(**_kwargs):
            calls = capture.get("calls") or []
            if len(calls) == 1:
                yield "body", partial_text
                yield "usage", fake_usage.copy()
                # Truncate without finish_reason to test auto_continue_enabled
                return
            yield "body", "续写结尾标记"
            yield "finish_reason", 1
            yield "usage", fake_usage.copy()
            yield "done", None

        client.stream_generate_content = fake_stream
        monkeypatch.setattr(gemini, "ensure_active_account", AsyncMock(return_value=None))
        app.dependency_overrides[get_client] = lambda: client

        bindings = Bindings(fam_db_path)

        async def fake_route_fn(binding):
            return Route(
                binding=binding,
                client=client,
                ctx=SessionContext(cookies={"SID": "fake"}),
            )

        prev_family = getattr(app.state, "family", None)
        app.state.family = SimpleNamespace(
            key=channel_key,
            bindings=bindings,
            route=fake_route_fn,
            close=lambda: asyncio.sleep(0),
        )

        # Wrap the real FastAPI app with a tiny ASGI header-inspector so we never mutate
        # global app.middleware_stack when other tests in the same pytest session ran first.
        from starlette.requests import Request as StarletteRequest

        async def inspected_asgi(scope, receive, send):
            if scope["type"] == "http" and str(scope.get("path", "")).endswith(":streamGenerateContent"):
                body_chunks = []
                while True:
                    msg = await receive()
                    body_chunks.append(msg.get("body", b""))
                    if not msg.get("more_body", False):
                        break
                full_body = b"".join(body_chunks)
                req_obj = StarletteRequest(scope)
                capture["x_family_member"] = req_obj.headers.getlist("x-family-member")
                capture["x_family_pool"] = req_obj.headers.getlist("x-family-pool")
                capture["pool_verified"] = verify_pool_bypass(req_obj, channel_key, 5)
                try:
                    capture["req_json"] = json.loads(full_body.decode("utf-8"))
                except Exception:
                    capture["req_json"] = {}
                replayed = False

                async def replay_receive():
                    nonlocal replayed
                    if not replayed:
                        replayed = True
                        return {"type": "http.request", "body": full_body, "more_body": False}
                    return await receive()

                await app(scope, replay_receive, send)
                return
            await app(scope, receive, send)

        new_api_port = _free_port()
        relay_port = _free_port()
        usage_port = _free_port()

        async def run_all() -> None:
            sock = socket.socket()
            sock.bind((HOST, 0))
            backend_port = int(sock.getsockname()[1])

            # 1) Let New API initialize schema on lab.db
            with _run_new_api(work, new_api_port):
                pass

            # 2) Seed synthetic user, token, channel with param_override.operations + header_override
            _seed_new_api_db(work / "lab.db", backend_port, channel_key, member_sk)

            server = uvicorn.Server(
                uvicorn.Config(inspected_asgi, lifespan="off", host=HOST, log_level="error")
            )
            task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("backend failed to start")
                    await asyncio.sleep(0.05)

                with _run_new_api(work, new_api_port), _run_relay(
                    relay_port, new_api_port, usage_port, state_dir
                ):
                    def post_chat(base_url: str, extra_headers: dict[str, str]):
                        capture.clear()
                        with httpx.Client(trust_env=False, timeout=20.0) as hc:
                            r = hc.post(
                                f"{base_url}/v1/chat/completions",
                                headers={
                                    "Authorization": f"Bearer sk-{member_sk}",
                                    **extra_headers,
                                },
                                json={
                                    "model": MODEL,
                                    "stream": True,
                                    "messages": [{"role": "user", "content": "测试隔离"}],
                                },
                            )
                        return r, dict(capture)

                    na_url = f"http://{HOST}:{new_api_port}"
                    rl_url = f"http://{HOST}:{relay_port}"

                    # Case 1: Normal personal request (no X-Family-Pool) through real New API
                    r1, c1 = await asyncio.to_thread(post_chat, na_url, {})
                    assert r1.status_code == 200, r1.text[:300]
                    assert c1["x_family_member"] == ["5"]
                    assert c1["pool_verified"] is False
                    assert c1["req_json"]["generationConfig"]["thinkingConfig"]["thinkingLevel"] == "high"
                    assert len(c1["calls"]) == 2, f"expected auto-continue (2 calls), got {len(c1['calls'])}"
                    assert SECRET_INJECT in c1["calls"][0]
                    assert "续写结尾标记" in r1.text

                    # Case 2: Valid signed pool request through real New API
                    valid_sig = sign_pool_bypass(channel_key, 5)
                    r2, c2 = await asyncio.to_thread(post_chat, na_url, {POOL_HEADER: valid_sig})
                    assert r2.status_code == 200, r2.text[:300]
                    assert c2["x_family_member"] == ["5"]
                    assert c2["x_family_pool"] == [valid_sig]
                    assert c2["pool_verified"] is True
                    assert c2["req_json"]["generationConfig"]["thinkingConfig"]["thinkingLevel"] == "high"
                    assert len(c2["calls"]) == 1, f"pool request must NOT auto-continue, got {len(c2['calls'])}"
                    assert SECRET_INJECT not in c2["calls"][0]
                    assert "续写结尾标记" not in r2.text

                    # Case 3: Spoofed/forged valid-format X-Family-Pool passing through real relay/router.js
                    r3, c3 = await asyncio.to_thread(post_chat, rl_url, {POOL_HEADER: valid_sig})
                    assert r3.status_code == 200, r3.text[:300]
                    assert c3["x_family_member"] == ["5"]
                    assert c3["pool_verified"] is False
                    assert c3["x_family_pool"] != [valid_sig]
                    assert len(c3["calls"]) == 2
                    assert SECRET_INJECT in c3["calls"][0]

                    # Case 4: Wrong-member HMAC signature straight to New API -> fail-safe False
                    wrong_member_sig = sign_pool_bypass(channel_key, 6)
                    r4, c4 = await asyncio.to_thread(post_chat, na_url, {POOL_HEADER: wrong_member_sig})
                    assert r4.status_code == 200, r4.text[:300]
                    assert c4["x_family_member"] == ["5"]
                    assert c4["pool_verified"] is False
                    assert len(c4["calls"]) == 2
                    assert SECRET_INJECT in c4["calls"][0]
            finally:
                server.should_exit = True
                await task
                sock.close()
                app.dependency_overrides.clear()
                app.state.family = prev_family
                bindings.close()

        asyncio.run(run_all())
