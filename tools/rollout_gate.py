"""Safe production maintenance gate and drain coordinator for Family Gateway.

Standard-library only (works on Linux Python 3.11+ and Windows for unit tests).
Outputs strictly aggregated operational metadata; never reads or logs member
identities, accounts, emails, tokens, cookies, or chat content.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.parse
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any

try:
    import grp
    import pwd
except ImportError:  # pragma: no cover - Windows fallback
    grp = None  # type: ignore[assignment]
    pwd = None  # type: ignore[assignment]

DEFAULT_MAINTENANCE_PATH = "/var/lib/family-device/maintenance.json"
DEFAULT_OWNER = "fgrelay"
DEFAULT_RELAY_URL = "http://127.0.0.1:3000/family/api/status"
DEFAULT_DRAIN_TIMEOUT_SEC = 960
DEFAULT_POLL_INTERVAL_SEC = 2.0
DEFAULT_DOUBLE_CHECK_DELAY_SEC = 1.0
DEFAULT_LONG_MODELS = ("gemini-4-carbon",)
DEFAULT_LONG_AGE_SEC = 60
MAX_MSG_CHARS = 200

EXIT_OK = 0
EXIT_PREFLIGHT_BLOCKED = 2
EXIT_DRAIN_TIMEOUT = 3
EXIT_CMD_FAILED = 4

_GROUP_DIR_RE = re.compile(r"^family-gateway-(\d{2,})$")


def _clean_message(raw: str) -> str:
    if not isinstance(raw, str):
        return ""
    return re.sub(r"[\r\n\0]+", " ", raw).strip()[:MAX_MSG_CHARS]


def _now_ms(now_ms: int | None = None) -> int:
    return int(now_ms) if now_ms is not None else int(time.time() * 1000)


def build_maintenance_payload(
    active: bool,
    *,
    phase: str = "draining",
    message: str = "",
    started_ms: int = 0,
    mark_finished: bool = False,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Build a maintenance.json payload.

    Only real completed rollouts set mark_finished=True (which writes
    finished_ms=now and triggers the member-facing green completion banner).
    Aborting or cancelling before rollout keeps finished_ms=0 so the panel
    quietly returns to normal without showing a fake completion notice.
    """
    ts = _now_ms(now_ms)
    if active:
        eff_phase = phase if phase in ("draining", "updating") else "draining"
        eff_started = int(started_ms) if isinstance(started_ms, int) and started_ms > 0 else ts
        return {
            "active": True,
            "phase": eff_phase,
            "message": _clean_message(message),
            "started_ms": eff_started,
            "updated_ms": ts,
            "finished_ms": 0,
        }
    return {
        "active": False,
        "phase": "idle",
        "message": "",
        "started_ms": 0,
        "updated_ms": ts,
        "finished_ms": ts if mark_finished else 0,
    }


def write_maintenance_atomic(
    path: Path | str,
    payload: dict[str, Any],
    *,
    owner: str = DEFAULT_OWNER,
) -> Path:
    """Atomically write maintenance.json with 0600 mode and optional owner."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".{target.name}.tmp-{os.getpid()}"
    content = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        if (
            owner
            and pwd is not None
            and grp is not None
            and hasattr(os, "geteuid")
            and os.geteuid() == 0
        ):
            pw = pwd.getpwnam(owner)
            gr = grp.getgrnam(owner)
            os.chown(tmp, pw.pw_uid, gr.gr_gid)
        os.replace(tmp, target)
    except Exception:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise
    return target


def read_maintenance_file(path: Path | str) -> dict[str, Any] | None:
    target = Path(path)
    if not target.is_file():
        return None
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def discover_group_dbs(
    explicit: list[str] | None = None,
    base_dir: Path | str = "/var/lib",
) -> list[tuple[str, Path]]:
    """Return sorted (group_name, db_path) pairs.

    Accepts explicit 'group=path' overrides; otherwise scans base_dir for
    family-gateway/family.db (family01) and family-gateway-NN/family.db.
    """
    if explicit:
        out: list[tuple[str, Path]] = []
        for entry in explicit:
            if "=" not in entry:
                raise ValueError(f"invalid --db spec (expected group=path): {entry}")
            grp_name, raw_path = entry.split("=", 1)
            grp_name = grp_name.strip()
            raw_path = raw_path.strip()
            if not grp_name or not raw_path:
                raise ValueError(f"invalid --db spec: {entry}")
            out.append((grp_name, Path(raw_path)))
        return out

    root = Path(base_dir)
    if not root.is_dir():
        return []

    found: list[tuple[int, str, Path]] = []
    primary = root / "family-gateway" / "family.db"
    if primary.is_file():
        found.append((1, "family01", primary))

    for child in root.iterdir():
        if not child.is_dir():
            continue
        match = _GROUP_DIR_RE.match(child.name)
        if not match:
            continue
        num = int(match.group(1))
        if num < 2:
            continue
        db_file = child / "family.db"
        if db_file.is_file():
            found.append((num, f"family{num:02d}", db_file))

    found.sort(key=lambda row: row[0])
    return [(name, p) for _, name, p in found]


def query_db_inflight(db_path: Path | str, *, now_s: float | None = None) -> dict[str, Any]:
    """Read-only inflight summary for a single family.db without sensitive fields."""
    target = Path(db_path)
    ts_s = time.time() if now_s is None else float(now_s)
    uri = f"file:{target.as_posix()}?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=3.0)) as db:
        db.execute("PRAGMA query_only=ON")
        rows = db.execute(
            "SELECT model, streaming, started_ns, state FROM requests "
            "WHERE state = 'open' OR ended_ns IS NULL "
            "ORDER BY started_ns ASC"
        ).fetchall()
        att_cnt = db.execute(
            "SELECT count(*) FROM attempts WHERE coalesce(ended_ns, 0) = 0"
        ).fetchone()[0]

    items: list[dict[str, Any]] = []
    for model, streaming, started_ns, state in rows:
        age_s = max(0, round(ts_s - (started_ns / 1e9))) if isinstance(started_ns, (int, float)) and started_ns > 0 else 0
        items.append(
            {
                "model": str(model or ""),
                "streaming": int(bool(streaming)),
                "age_s": age_s,
                "state": str(state or ""),
            }
        )
    return {
        "open_req": len(items),
        "open_att": int(att_cnt or 0),
        "items": items,
    }


def fetch_relay_status(relay_url: str, timeout: float = 4.0) -> dict[str, Any]:
    """Probe local family-relay /family/api/status over HTTP."""
    parsed = urllib.parse.urlparse(relay_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    target_path = parsed.path or "/"
    if parsed.query:
        target_path += f"?{parsed.query}"
    cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    conn = cls(host, port, timeout=timeout)
    try:
        conn.request("GET", target_path)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", "replace")
        body = json.loads(raw) if raw else {}
        return {
            "ok": resp.status == 200 and isinstance(body, dict),
            "http": resp.status,
            "body": body if isinstance(body, dict) else None,
            "error": "" if resp.status == 200 else f"HTTP {resp.status}",
        }
    except Exception as exc:
        return {"ok": False, "http": 0, "body": None, "error": str(exc)[:160]}
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _is_long_request(
    item: dict[str, Any],
    *,
    long_models: tuple[str, ...],
    long_age_sec: int,
) -> bool:
    model_low = str(item.get("model") or "").lower()
    if any(tok.lower() in model_low for tok in long_models if tok):
        return True
    age_s = item.get("age_s", 0)
    return isinstance(age_s, (int, float)) and age_s >= long_age_sec


def collect_inflight_snapshot(
    dbs: list[tuple[str, Path]],
    relay_url: str,
    *,
    long_models: tuple[str, ...] = DEFAULT_LONG_MODELS,
    long_age_sec: int = DEFAULT_LONG_AGE_SEC,
    now_s: float | None = None,
    relay_fetcher: Callable[[str], dict[str, Any]] | None = None,
    db_querier: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Collect read-only inflight status across all group DBs and relay."""
    eff_relay_fetcher = fetch_relay_status if relay_fetcher is None else relay_fetcher
    eff_db_querier = query_db_inflight if db_querier is None else db_querier
    relay = eff_relay_fetcher(relay_url)
    relay_body = relay.get("body") if isinstance(relay.get("body"), dict) else {}
    relay_ok = bool(relay.get("ok"))
    relay_phase = str(relay_body.get("phase") or "")
    relay_active = bool(relay_body.get("active"))

    groups: dict[str, dict[str, Any]] = {}
    long_requests: list[dict[str, Any]] = []
    total_req = 0
    total_att = 0

    for group_name, db_path in dbs:
        info = eff_db_querier(db_path, now_s=now_s)
        groups[group_name] = info
        total_req += int(info.get("open_req") or 0)
        total_att += int(info.get("open_att") or 0)
        for item in info.get("items") or []:
            if _is_long_request(item, long_models=long_models, long_age_sec=long_age_sec):
                long_requests.append({"group": group_name, **item})

    all_db_zero = bool(dbs) and total_req == 0 and total_att == 0
    fully_drained = relay_ok and relay_phase == "updating" and all_db_zero
    return {
        "relay_ok": relay_ok,
        "relay_http": int(relay.get("http") or 0),
        "relay_error": str(relay.get("error") or ""),
        "relay_active": relay_active,
        "relay_phase": relay_phase,
        "groups": groups,
        "total_open_req": total_req,
        "total_open_att": total_att,
        "long_requests": long_requests,
        "all_db_zero": all_db_zero,
        "fully_drained": fully_drained,
    }


def wait_passive(
    snapshot_fn: Callable[[], dict[str, Any]],
    *,
    passive_wait_sec: float,
    poll_interval: float = DEFAULT_POLL_INTERVAL_SEC,
    require_all_zero: bool = False,
    sleep_fn: Callable[[float], None] = time.sleep,
    mono_fn: Callable[[], float] = time.monotonic,
    on_progress: Callable[[float, dict[str, Any]], None] | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Wait without enabling maintenance mode until preflight conditions pass."""
    start = mono_fn()
    deadline = start + max(0.0, float(passive_wait_sec))
    last_log = -9999.0
    while True:
        snap = snapshot_fn()
        ready = (
            bool(snap.get("all_db_zero"))
            if require_all_zero
            else len(snap.get("long_requests") or []) == 0
        )
        if ready:
            return True, snap
        elapsed = mono_fn() - start
        if on_progress and elapsed - last_log >= 10.0:
            on_progress(elapsed, snap)
            last_log = elapsed
        if mono_fn() >= deadline:
            return False, snap
        sleep_fn(max(0.0, float(poll_interval)))


def drain_until_idle(
    snapshot_fn: Callable[[], dict[str, Any]],
    *,
    drain_timeout_sec: float = DEFAULT_DRAIN_TIMEOUT_SEC,
    poll_interval: float = DEFAULT_POLL_INTERVAL_SEC,
    double_check_delay: float = DEFAULT_DOUBLE_CHECK_DELAY_SEC,
    sleep_fn: Callable[[float], None] = time.sleep,
    mono_fn: Callable[[], float] = time.monotonic,
    on_progress: Callable[[float, dict[str, Any]], None] | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Wait until relay reports 'updating' and all DBs are 0 twice in a row.

    drain_timeout_sec <= 0 means wait without a deadline until drained.
    """
    start = mono_fn()
    unlimited = float(drain_timeout_sec) <= 0
    deadline = float("inf") if unlimited else start + float(drain_timeout_sec)
    last_log = -9999.0

    while True:
        snap = snapshot_fn()
        if snap.get("fully_drained"):
            sleep_fn(max(0.0, float(double_check_delay)))
            snap2 = snapshot_fn()
            if snap2.get("fully_drained"):
                return True, snap2
            snap = snap2

        elapsed = mono_fn() - start
        if on_progress and elapsed - last_log >= 10.0:
            on_progress(elapsed, snap)
            last_log = elapsed

        if not unlimited and mono_fn() >= deadline:
            return False, snap
        sleep_fn(max(0.0, float(poll_interval)))


def _format_snapshot_line(snap: dict[str, Any]) -> str:
    grp_parts = [
        f"{name}={info['open_req']}/{info['open_att']}"
        for name, info in snap.get("groups", {}).items()
    ]
    long_n = len(snap.get("long_requests") or [])
    phase = snap.get("relay_phase") or (snap.get("relay_error") or "unreachable")
    return f"relay={phase} | {' '.join(grp_parts) or 'no-db'} | long={long_n}"


def _emit(payload: dict[str, Any], *, as_json: bool, text: str) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2), flush=True)
    else:
        print(text, flush=True)


def _execute_drain(
    *,
    maint_path: Path,
    owner: str,
    dbs: list[tuple[str, Path]],
    relay_url: str,
    message: str,
    passive_wait_sec: float,
    passive_all_zero: bool,
    allow_long_inflight: bool,
    long_models: tuple[str, ...],
    long_age_sec: int,
    drain_timeout_sec: float,
    poll_interval: float,
    double_check_delay: float,
    on_timeout: str,
    as_json: bool,
    relay_fetcher: Callable[[str], dict[str, Any]] | None = None,
    db_querier: Callable[..., dict[str, Any]] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    mono_fn: Callable[[], float] = time.monotonic,
    now_ms_fn: Callable[[], int] = lambda: int(time.time() * 1000),
) -> tuple[int, dict[str, Any]]:
    def snapshot() -> dict[str, Any]:
        return collect_inflight_snapshot(
            dbs,
            relay_url,
            long_models=long_models,
            long_age_sec=long_age_sec,
            relay_fetcher=relay_fetcher,
            db_querier=db_querier,
        )

    def log_progress(label: str) -> Callable[[float, dict[str, Any]], None]:
        def _cb(elapsed: float, snap: dict[str, Any]) -> None:
            if not as_json:
                print(f"  [{label} {int(elapsed)}s] {_format_snapshot_line(snap)}", flush=True)
        return _cb

    if not dbs:
        return EXIT_PREFLIGHT_BLOCKED, {
            "ok": False,
            "stage": "preflight",
            "reason": "no_group_dbs_found",
            "gate_opened": False,
        }

    # Preflight check BEFORE touching maintenance.json
    if not allow_long_inflight:
        if passive_wait_sec > 0:
            ok_pre, snap_pre = wait_passive(
                snapshot,
                passive_wait_sec=passive_wait_sec,
                poll_interval=poll_interval,
                require_all_zero=passive_all_zero,
                sleep_fn=sleep_fn,
                mono_fn=mono_fn,
                on_progress=log_progress("passive"),
            )
        else:
            snap_pre = snapshot()
            ok_pre = (
                bool(snap_pre.get("all_db_zero"))
                if passive_all_zero
                else len(snap_pre.get("long_requests") or []) == 0
            )
        if not ok_pre:
            return EXIT_PREFLIGHT_BLOCKED, {
                "ok": False,
                "stage": "preflight",
                "reason": "long_inflight_present" if not passive_all_zero else "not_all_zero",
                "gate_opened": False,
                "snapshot": snap_pre,
            }

    started_ms = now_ms_fn()
    write_maintenance_atomic(
        maint_path,
        build_maintenance_payload(
            True,
            phase="draining",
            message=message,
            started_ms=started_ms,
            now_ms=started_ms,
        ),
        owner=owner,
    )
    if not as_json:
        print(f"[drain] maintenance gate opened (timeout={'unlimited' if drain_timeout_sec <= 0 else f'{int(drain_timeout_sec)}s'})", flush=True)

    try:
        ok, final_snap = drain_until_idle(
            snapshot,
            drain_timeout_sec=drain_timeout_sec,
            poll_interval=poll_interval,
            double_check_delay=double_check_delay,
            sleep_fn=sleep_fn,
            mono_fn=mono_fn,
            on_progress=log_progress("drain"),
        )
    except KeyboardInterrupt:
        write_maintenance_atomic(
            maint_path,
            build_maintenance_payload(False, mark_finished=False, now_ms=now_ms_fn()),
            owner=owner,
        )
        raise

    if ok:
        return EXIT_OK, {
            "ok": True,
            "stage": "drained",
            "gate_opened": True,
            "gate_kept_open": True,
            "snapshot": final_snap,
        }

    if on_timeout == "abort":
        write_maintenance_atomic(
            maint_path,
            build_maintenance_payload(False, mark_finished=False, now_ms=now_ms_fn()),
            owner=owner,
        )
        return EXIT_DRAIN_TIMEOUT, {
            "ok": False,
            "stage": "drain_timeout",
            "gate_opened": True,
            "gate_kept_open": False,
            "finished_ms": 0,
            "snapshot": final_snap,
        }

    return EXIT_DRAIN_TIMEOUT, {
        "ok": False,
        "stage": "drain_timeout",
        "gate_opened": True,
        "gate_kept_open": True,
        "snapshot": final_snap,
    }


def _add_common_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--maintenance-file", default=DEFAULT_MAINTENANCE_PATH)
    parser.add_argument("--owner", default=DEFAULT_OWNER)
    parser.add_argument("--relay-url", default=DEFAULT_RELAY_URL)
    parser.add_argument("--db", action="append", default=None, help="Explicit group=path DB mapping (repeatable)")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")


def _add_drain_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--message", default="", help="Optional short maintenance banner note (<=200 chars)")
    parser.add_argument("--passive-wait", type=float, default=0.0, help="Wait passively (gate OFF) before checking preflight")
    parser.add_argument("--passive-all-zero", action="store_true", help="Require all DB inflight counts to be 0 before opening gate")
    parser.add_argument("--allow-long-inflight", action="store_true", help="Open maintenance gate even if long requests are active")
    parser.add_argument("--long-model", action="append", default=None, help="Model substring treated as long-running (default: gemini-4-carbon)")
    parser.add_argument("--long-age-sec", type=int, default=DEFAULT_LONG_AGE_SEC)
    parser.add_argument("--drain-timeout", type=float, default=float(DEFAULT_DRAIN_TIMEOUT_SEC), help="Drain timeout in seconds (0 = wait indefinitely)")
    parser.add_argument("--poll-interval", type=float, default=DEFAULT_POLL_INTERVAL_SEC)
    parser.add_argument("--double-check-delay", type=float, default=DEFAULT_DOUBLE_CHECK_DELAY_SEC)
    parser.add_argument("--on-timeout", choices=("abort", "keep"), default="abort")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Family Gateway safe maintenance gate and drain tool")
    sub = parser.add_subparsers(dest="command", required=True)

    p_inspect = sub.add_parser("inspect", help="Read-only check of inflight requests and maintenance gate")
    _add_common_args(p_inspect)
    p_inspect.add_argument("--long-model", action="append", default=None)
    p_inspect.add_argument("--long-age-sec", type=int, default=DEFAULT_LONG_AGE_SEC)

    p_drain = sub.add_parser("drain", help="Preflight check, open maintenance gate, and wait for full drain")
    _add_common_args(p_drain)
    _add_drain_args(p_drain)

    p_finish = sub.add_parser("finish", help="Close maintenance gate after completed rollout (sets finished_ms=now)")
    _add_common_args(p_finish)

    p_abort = sub.add_parser("abort", help="Cancel maintenance gate without rollout (keeps finished_ms=0)")
    _add_common_args(p_abort)

    p_run = sub.add_parser("run", help="Drain, execute rollout command, finish on exit 0 or abort on failure")
    _add_common_args(p_run)
    _add_drain_args(p_run)
    p_run.add_argument("--cmd", required=True, help="Shell command to execute after full drain")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    maint_path = Path(args.maintenance_file)
    dbs = discover_group_dbs(args.db)

    if args.command == "inspect":
        long_models = tuple(args.long_model) if args.long_model else DEFAULT_LONG_MODELS
        snap = collect_inflight_snapshot(
            dbs,
            args.relay_url,
            long_models=long_models,
            long_age_sec=args.long_age_sec,
        )
        maint_file = read_maintenance_file(maint_path)
        payload = {"maintenance_file": maint_file, "snapshot": snap}
        text = f"[inspect] {_format_snapshot_line(snap)}"
        if snap["long_requests"]:
            details = ", ".join(
                f"{r['group']}:{r['model']}({r['age_s']}s)" for r in snap["long_requests"]
            )
            text += f"\n  long_requests: {details}"
        _emit(payload, as_json=args.json, text=text)
        return EXIT_OK

    if args.command == "finish":
        payload = build_maintenance_payload(False, mark_finished=True)
        write_maintenance_atomic(maint_path, payload, owner=args.owner)
        _emit(
            {"ok": True, "action": "finish", "maintenance": payload},
            as_json=args.json,
            text=f"[finish] maintenance closed with finished_ms={payload['finished_ms']}",
        )
        return EXIT_OK

    if args.command == "abort":
        payload = build_maintenance_payload(False, mark_finished=False)
        write_maintenance_atomic(maint_path, payload, owner=args.owner)
        _emit(
            {"ok": True, "action": "abort", "maintenance": payload},
            as_json=args.json,
            text="[abort] maintenance cancelled silently (finished_ms=0)",
        )
        return EXIT_OK

    long_models = tuple(args.long_model) if args.long_model else DEFAULT_LONG_MODELS
    if args.command == "drain":
        rc, res = _execute_drain(
            maint_path=maint_path,
            owner=args.owner,
            dbs=dbs,
            relay_url=args.relay_url,
            message=args.message,
            passive_wait_sec=args.passive_wait,
            passive_all_zero=args.passive_all_zero,
            allow_long_inflight=args.allow_long_inflight,
            long_models=long_models,
            long_age_sec=args.long_age_sec,
            drain_timeout_sec=args.drain_timeout,
            poll_interval=args.poll_interval,
            double_check_delay=args.double_check_delay,
            on_timeout=args.on_timeout,
            as_json=args.json,
        )
        if rc == EXIT_OK:
            text = f"[drain] fully drained (gate kept open): {_format_snapshot_line(res['snapshot'])}"
        elif rc == EXIT_PREFLIGHT_BLOCKED:
            text = f"[drain] blocked before opening gate ({res.get('reason')}); maintenance.json untouched"
        else:
            state = "kept open" if res.get("gate_kept_open") else "aborted silently (finished_ms=0)"
            text = f"[drain] timed out; gate {state}"
        _emit(res, as_json=args.json, text=text)
        return rc

    if args.command == "run":
        rc, res = _execute_drain(
            maint_path=maint_path,
            owner=args.owner,
            dbs=dbs,
            relay_url=args.relay_url,
            message=args.message,
            passive_wait_sec=args.passive_wait,
            passive_all_zero=args.passive_all_zero,
            allow_long_inflight=args.allow_long_inflight,
            long_models=long_models,
            long_age_sec=args.long_age_sec,
            drain_timeout_sec=args.drain_timeout,
            poll_interval=args.poll_interval,
            double_check_delay=args.double_check_delay,
            on_timeout=args.on_timeout,
            as_json=args.json,
        )
        if rc != EXIT_OK:
            _emit(res, as_json=args.json, text=f"[run] aborted during {res.get('stage')} (rc={rc})")
            return rc

        cmd_rc = 1
        try:
            proc = subprocess.run(args.cmd, shell=True)
            cmd_rc = int(proc.returncode)
        except KeyboardInterrupt:
            write_maintenance_atomic(
                maint_path,
                build_maintenance_payload(False, mark_finished=False),
                owner=args.owner,
            )
            raise
        except Exception:
            write_maintenance_atomic(
                maint_path,
                build_maintenance_payload(False, mark_finished=False),
                owner=args.owner,
            )
            return EXIT_CMD_FAILED

        if cmd_rc == 0:
            fin = build_maintenance_payload(False, mark_finished=True)
            write_maintenance_atomic(maint_path, fin, owner=args.owner)
            _emit(
                {"ok": True, "stage": "completed", "cmd_rc": 0, "maintenance": fin},
                as_json=args.json,
                text=f"[run] command succeeded; maintenance finished (finished_ms={fin['finished_ms']})",
            )
            return EXIT_OK

        abt = build_maintenance_payload(False, mark_finished=False)
        write_maintenance_atomic(maint_path, abt, owner=args.owner)
        _emit(
            {"ok": False, "stage": "cmd_failed", "cmd_rc": cmd_rc, "maintenance": abt},
            as_json=args.json,
            text=f"[run] command failed (rc={cmd_rc}); maintenance aborted silently (finished_ms=0)",
        )
        return EXIT_CMD_FAILED

    return EXIT_PREFLIGHT_BLOCKED


if __name__ == "__main__":
    raise SystemExit(main())
