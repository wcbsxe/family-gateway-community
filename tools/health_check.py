"""Read-only, zero-quota multi-host health check and deduplicated lightweight alerting."""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import math
import os
import re
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

CST = timezone(timedelta(hours=8))
SSH_OPTS = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=1",
]
_SAFE_ALIAS_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_DOMAIN_RE = re.compile(
    r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}"
)

_PROD_SCRIPT = r"""
python3 - <<'PY'
import http.client, json, os, re, shutil, socket, sqlite3, subprocess, time
from contextlib import closing

def cmd_out(*args):
    try:
        return subprocess.check_output(args, stderr=subprocess.DEVNULL, text=True, timeout=6).strip()
    except Exception:
        return ""

def mem_info():
    vals = {}
    for line in open("/proc/meminfo", encoding="utf-8"):
        k, v = line.split(":", 1)
        vals[k] = int(v.strip().split()[0]) // 1024
    return vals.get("MemAvailable", 0), vals.get("MemTotal", 0)

def disk_pct():
    u = shutil.disk_usage("/")
    return round(100 * u.used / u.total) if u.total else 0

def wg_age(iface):
    out = cmd_out("wg", "show", iface, "latest-handshakes")
    if not out:
        return None
    now = int(time.time())
    ages = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            ts = int(parts[1])
            if ts > 0:
                ages.append(max(0, now - ts))
    return min(ages) if ages else None

class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=5)
        self._path = path
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(5)
        self.sock.connect(self._path)

dual = FLAG_DUAL
iface = WG_NAME

def control_health(group):
    if group == "family01":
        key = open("/etc/gateway-a/control" if dual else "/etc/family-gateway/control", encoding="utf-8").read().strip()
        conn = http.client.HTTPConnection("127.0.0.1", 18812, timeout=5)
    else:
        key = open("/etc/gateway-b/control", encoding="utf-8").read().strip()
        conn = UnixHTTP("/run/family-panel-b/api.sock")
    try:
        conn.request("GET", "/api/family/control", headers={"X-Family-Control": key})
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", "replace")
        if resp.status != 200:
            return None
        return json.loads(body)
    except Exception:
        return None
    finally:
        try:
            conn.close()
        except Exception:
            pass

mem_avail, mem_total = mem_info()
services = {}
for svc in ("gateway-backend", "gateway-relay", "gateway-new"):
    services[svc] = cmd_out("systemctl", "is-active", svc) or "unknown"

groups = {}
for grp, folder in ([("family01", "gateway-a"), ("family02", "gateway-b")] if dual else [("family01","family-gateway")]):
    uri = f"file:/var/lib/{folder}/family.db?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
        db.execute("PRAGMA query_only=ON")
        slots_total = db.execute("SELECT count(*) FROM slots").fetchone()[0]
        inflight_req = db.execute("SELECT count(*) FROM requests WHERE coalesce(ended_ns,0)=0").fetchone()[0]
        inflight_att = db.execute("SELECT count(*) FROM attempts WHERE coalesce(ended_ns,0)=0").fetchone()[0]
        rows = db.execute(
            "SELECT s.id, s.paused, b.member FROM slots s LEFT JOIN bindings b ON b.slot=s.id AND b.ended_ns IS NULL ORDER BY s.id"
        ).fetchall()
    ctrl = control_health(grp)
    health_by_slot = {}
    if ctrl:
        acc_map = {a["id"]: a for a in ctrl.get("accounts", [])}
        for line in ctrl.get("lines", []):
            acc = acc_map.get(line.get("account")) or {}
            h = acc.get("health") or {}
            cds = h.get("cooldowns") or {}
            now_ms = int(time.time() * 1000)
            active_cds = sum(1 for v in cds.values() if isinstance(v, (int, float)) and v > now_ms)
            health_by_slot[line.get("slot")] = {
                "state": h.get("state") or "unknown",
                "tier": acc.get("tier") or "",
                "cooldowns": active_cds,
            }
    lines = []
    bound = 0
    for slot, paused, uid in rows:
        if uid is not None:
            bound += 1
        info = health_by_slot.get(slot, {"state": "unknown", "tier": "", "cooldowns": 0})
        lines.append({
            "slot": slot,
            "name": f"成员{slot}" if uid is not None else "-",
            "paused": bool(paused),
            "bound": uid is not None,
            "state": info["state"],
            "tier": info["tier"],
            "cooldowns": info["cooldowns"],
        })
    groups[grp] = {
        "slots": slots_total,
        "bound": bound,
        "inflight_req": inflight_req,
        "inflight_att": inflight_att,
        "lines": lines,
    }

load1 = open("/proc/loadavg", encoding="utf-8").read().split()[0]
up = cmd_out("uptime", "-p")
print(json.dumps({
    "ok": True,
    "role": "prod",
    "uptime": up,
    "load1": float(load1),
    "mem_avail_mb": mem_avail,
    "mem_total_mb": mem_total,
    "disk_pct": disk_pct(),
    **({"wg_age_sec": wg_age(iface)} if iface else {}),
    "services": services,
    "groups": groups,
}, ensure_ascii=False))
PY
"""

_EXTRA_SCRIPT = r"""
python3 - <<'PY'
import json, shutil, subprocess, time

def cmd_out(*args):
    try:
        return subprocess.check_output(args, stderr=subprocess.DEVNULL, text=True, timeout=6).strip()
    except Exception:
        return ""

vals = {}
for line in open("/proc/meminfo", encoding="utf-8"):
    k, v = line.split(":", 1)
    vals[k] = int(v.strip().split()[0]) // 1024
u = shutil.disk_usage("/")
services = {}
if shutil.which("haproxy"):
    if shutil.which("rc-service"):
        services["haproxy"] = "active" if "started" in cmd_out("rc-service","haproxy","status") else "inactive"
    else:
        services["haproxy"] = cmd_out("systemctl", "is-active", "haproxy") or "unknown"
relay_probe = {}
if RELAY_CHECK:
    for unit in ("haproxy", "sing-box", "nftables", "vnstat"):
        if cmd_out("systemctl", "show", unit, "-p", "LoadState", "--value") == "loaded":
            services[unit] = cmd_out("systemctl", "is-active", unit) or "unknown"
    relay_probe["bw_month_bytes"] = None
    raw = cmd_out("vnstat", "--json", "m")
    try:
        interfaces = json.loads(raw).get("interfaces", [])
        iface = INTERFACE_NAME
        if iface:
            interfaces = [i for i in interfaces if i.get("name") == iface]
        if len(interfaces) == 1:
            now = time.localtime()
            relay_probe["bw_interface"] = interfaces[0]["name"]
            for month in interfaces[0]["traffic"]["month"]:
                if not isinstance(month, dict) or not isinstance(month.get("date"), dict):
                    continue
                date = month["date"]
                if (date.get("year"), date.get("month")) != (now.tm_year, now.tm_mon):
                    continue
                rx, tx = month.get("rx"), month.get("tx")
                if type(rx) is int and type(tx) is int and min(rx, tx) >= 0:
                    relay_probe["bw_month_bytes"] = rx + tx
                break
    except (KeyError, ValueError, TypeError, IndexError, AttributeError):
        pass
load1 = open("/proc/loadavg", encoding="utf-8").read().split()[0]
print(json.dumps({
    "ok": True,
    **relay_probe,
    "role": "relay" if RELAY_CHECK else "extra",
    "uptime": cmd_out("uptime", "-p"),
    "load1": float(load1),
    "mem_avail_mb": vals.get("MemAvailable", 0),
    "mem_total_mb": vals.get("MemTotal", 0),
    "disk_pct": round(100 * u.used / u.total) if u.total else 0,
    "services": services,
}, ensure_ascii=False))
PY
"""


def _run_ssh_json(alias: str, script: str) -> dict[str, Any]:
    if not _SAFE_ALIAS_RE.fullmatch(alias):
        return {"ok": False, "error": "invalid alias"}
    try:
        proc = subprocess.run(
            [
                "ssh.exe" if sys.platform == "win32" else "ssh",
                *SSH_OPTS,
                alias,
                "sh -s",
            ],
            input=script.replace("\r\n", "\n"),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=20,
        )
    except Exception as exc:
        return {"ok": False, "error": type(exc).__name__}
    if proc.returncode != 0:
        err = f"exit {proc.returncode}"
        return {"ok": False, "error": err[:160]}
    lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    if not lines:
        return {"ok": False, "error": "empty response"}
    try:
        return json.loads(lines[-1])
    except json.JSONDecodeError:
        return {"ok": False, "error": "invalid json response"}


def _probe_url(name: str, url: str, expected: int, severity: str) -> dict[str, Any]:
    curl_bin = "curl.exe" if sys.platform == "win32" else "curl"
    try:
        proc = subprocess.run(
            [
                curl_bin,
                "-q",
                "-g",
                "-sS",
                "--max-time",
                "10",
                "-o",
                os.devnull,
                "-w",
                "%{http_code} %{time_total}",
                url,
            ],
            text=True,
            capture_output=True,
            timeout=13,
        )
    except Exception as exc:
        return {
            "name": name,
            "url": url,
            "expected": expected,
            "severity": severity,
            "status": 0,
            "latency_s": None,
            "ok": False,
            "error": type(exc).__name__,
        }
    parts = proc.stdout.strip().split()
    code = int(parts[0]) if parts and parts[0].isdigit() else 0
    lat = float(parts[1]) if len(parts) > 1 else None
    return {
        "name": name,
        "url": url,
        "expected": expected,
        "severity": severity,
        "status": code,
        "latency_s": round(lat, 2) if lat is not None else None,
        "ok": proc.returncode == 0 and code == expected,
    }


_BW_UNITS = {"gb": ("GB", 1000**3), "gib": ("GiB", 1024**3)}


def _traffic_usage(host, unit, limit):
    label, divisor = _BW_UNITS[unit]
    raw = host["bw_month_bytes"]
    host["bw_month"] = raw / divisor if raw is not None else None
    host["bw_unit"] = label
    host["bw_limit"] = limit
    # Preserve the GiB field used by existing community JSON consumers.
    host["bw_month_gb"] = raw / 1024**3 if raw is not None else None


def collect_report(
    *,
    gateway=None,
    dual=False,
    extra_hosts=(),
    domain=None,
    wg=None,
    relay=None,
    interface=None,
    bw_unit="gib",
    bw_limit=None,
):
    if bw_unit not in _BW_UNITS or (
        bw_limit is not None and (not math.isfinite(bw_limit) or bw_limit <= 0)
    ):
        raise ValueError("Invalid traffic unit or monthly limit")
    aliases = (
        ([gateway] if gateway else []) + list(extra_hosts) + ([relay] if relay else [])
    )
    if not aliases and not domain:
        raise ValueError(
            "Specify --gateway-host, --relay-host, --extra-host or --domain"
        )
    if any(not _SAFE_ALIAS_RE.fullmatch(a) for a in aliases) or len(
        set(aliases)
    ) != len(aliases):
        raise ValueError("Invalid or duplicate SSH alias")
    if domain and (len(domain) > 253 or not _DOMAIN_RE.fullmatch(domain)):
        raise ValueError("Expected a domain without scheme, path or credentials")
    if (dual or wg is not None) and not gateway:
        raise ValueError("Gateway required for --dual or --wg-interface")
    if wg is not None and (len(wg) > 15 or not _SAFE_ALIAS_RE.fullmatch(wg)):
        raise ValueError("Invalid interface")
    if interface is not None and (
        not relay or not _SAFE_ALIAS_RE.fullmatch(interface) or len(interface) > 15
    ):
        raise ValueError("Use a valid interface with --relay-host")
    tasks: dict[str, Any] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        if gateway:
            script = _PROD_SCRIPT.replace("FLAG_DUAL", repr(dual)).replace(
                "WG_NAME", repr(wg)
            )
            tasks[f"host:{gateway}"] = pool.submit(_run_ssh_json, gateway, script)
        for alias in [*extra_hosts, *([relay] if relay else [])]:
            script = _EXTRA_SCRIPT.replace("RELAY_CHECK", repr(alias == relay)).replace(
                "INTERFACE_NAME", repr(interface)
            )
            tasks[f"host:{alias}"] = pool.submit(_run_ssh_json, alias, script)
        if domain:
            for name, path, expected in (
                ("main_family", "/family", 200),
                ("main_usage", "/family/api/usage", 401),
            ):
                tasks[f"url:{name}"] = pool.submit(
                    _probe_url, name, "https://" + domain + path, expected, "critical"
                )

        hosts: dict[str, Any] = {}
        public: list[dict[str, Any]] = []
        for key, fut in tasks.items():
            if key.startswith("host:"):
                host = fut.result()
                if key[5:] == relay and "bw_month_bytes" in host:
                    _traffic_usage(host, bw_unit, bw_limit)
                hosts[key[5:]] = host
            else:
                public.append(fut.result())

    return {
        "checked_at": datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S CST"),
        "hosts": hosts,
        "public": public,
    }


def evaluate_alerts(
    report: dict[str, Any],
    *,
    disk_warn: int = 85,
    mem_warn_mb: int = 150,
    wg_stale_sec: int = 180,
    bw_warn_gb: float = 400.0,
    bw_unit: str = "gib",
    bw_warn: float | None = None,
) -> list[dict[str, str]]:
    alerts: list[dict[str, str]] = []
    label, divisor = _BW_UNITS[bw_unit]
    threshold = bw_warn if bw_warn is not None else bw_warn_gb * 1024**3 / divisor

    def add(severity: str, key: str, message: str) -> None:
        alerts.append({"severity": severity, "key": key, "message": message})

    for alias, host in report.get("hosts", {}).items():
        if not host.get("ok"):
            add(
                "critical",
                f"ssh:{alias}",
                f"{alias} SSH 不可达（{host.get('error', 'unknown')}）",
            )
            continue
        for svc, state in (host.get("services") or {}).items():
            if state != "active":
                add(
                    "critical",
                    f"svc:{alias}:{svc}",
                    f"{alias} 服务 {svc} 状态异常：{state}",
                )
        if "bw_month_bytes" in host or "bw_month_gb" in host:
            raw = host.get("bw_month_bytes")
            if "bw_month_bytes" not in host and host["bw_month_gb"] is not None:
                raw = host["bw_month_gb"] * 1024**3
            used = raw / divisor if raw is not None else None
            if used is None:
                add(
                    "warn",
                    f"traffic:{alias}",
                    f"{alias} 无法确定本月流量，请核对 vnStat 和网卡选择",
                )
            elif used >= threshold:
                add(
                    "warn",
                    f"bw:{alias}",
                    f"{alias} 本月流量 {used:.2f} {label}，已达到 {threshold:g} {label} 提醒值",
                )
        disk = host.get("disk_pct")
        if isinstance(disk, (int, float)) and disk >= disk_warn:
            add(
                "warn",
                f"disk:{alias}",
                f"{alias} 根磁盘占用偏高：{disk}%（阈值 {disk_warn}%）",
            )
        mem_avail = host.get("mem_avail_mb")
        if isinstance(mem_avail, (int, float)) and mem_avail < mem_warn_mb:
            add(
                "warn",
                f"mem:{alias}",
                f"{alias} 可用内存偏低：{mem_avail}MiB（阈值 {mem_warn_mb}MiB）",
            )
        if "wg_age_sec" in host:
            wg_age = host.get("wg_age_sec")
            if wg_age is None or wg_age > wg_stale_sec:
                detail = f"{wg_age}s" if wg_age is not None else "无记录"
                add(
                    "critical",
                    f"wg:{alias}",
                    f"{alias} WireGuard 握手异常（{detail}）",
                )
        for grp, gdata in (host.get("groups") or {}).items():
            if gdata.get("bound", 0) < gdata.get("slots", 0):
                add(
                    "warn",
                    f"bind:{grp}",
                    f"{grp} 绑定不满槽位：{gdata.get('bound')}/{gdata.get('slots')}",
                )
            for line in gdata.get("lines", []):
                if line.get("paused"):
                    add(
                        "warn",
                        f"paused:{grp}:{line['slot']}",
                        f"{grp} 槽{line['slot']}（{line['name']}）处于暂停",
                    )
                st = line.get("state")
                if st in ("expired", "missing", "disabled", "unknown"):
                    sev = "critical" if st in ("expired", "missing") else "warn"
                    add(
                        sev,
                        f"acc:{grp}:{line['slot']}:{st}",
                        f"{grp} 槽{line['slot']}（{line['name']}）账号状态 {st}",
                    )

    for item in report.get("public", []):
        if not item.get("ok"):
            add(
                item.get("severity", "warn"),
                f"url:{item['name']}",
                f"入口 {item['name']} 返回 {item.get('status')}（预期 {item.get('expected')}）",
            )
    return alerts


def update_alert_state(
    state_path: Path, alerts: list[dict[str, str]]
) -> tuple[str, list[dict[str, str]]]:
    """Return ('alert' | 'recovered' | 'unchanged' | 'ok', alerts)."""
    current_keys = sorted(a["key"] for a in alerts)
    prev_keys: list[str] = []
    if state_path.exists():
        try:
            prev_keys = sorted(
                json.loads(state_path.read_text(encoding="utf-8")).get("keys", [])
            )
        except Exception:
            prev_keys = []
    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text(
        json.dumps(
            {"updated_at": datetime.now(CST).isoformat(), "keys": current_keys},
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    if current_keys == prev_keys:
        return ("unchanged" if current_keys else "ok"), alerts
    if not current_keys and prev_keys:
        return "recovered", []
    return "alert", alerts


def send_webhook(
    url: str, title: str, text: str, alerts: list[dict[str, str]], fmt: str
) -> None:
    if fmt == "feishu":
        payload = {"msg_type": "text", "content": {"text": f"{title}\n{text}"}}
    elif fmt == "bark":
        payload = {"title": title, "body": text}
    elif fmt == "pushplus":
        payload = {"title": title, "content": text}
    else:
        payload = {"title": title, "text": text, "alerts": alerts}
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10):
        pass


def send_windows_toast(title: str, text: str) -> None:
    if sys.platform != "win32":
        return
    ps = (
        "Add-Type -AssemblyName System.Windows.Forms;"
        "$n = New-Object System.Windows.Forms.NotifyIcon;"
        "$n.Icon = [System.Drawing.SystemIcons]::Warning;"
        "$n.BalloonTipTitle = $env:FG_TITLE;"
        "$n.BalloonTipText = $env:FG_MESSAGE;"
        "$n.Visible = $true; $n.ShowBalloonTip(6000); Start-Sleep -Seconds 2; $n.Dispose()"
    )
    subprocess.run(
        ["pwsh", "-NoProfile", "-Command", ps],
        env={**os.environ, "FG_TITLE": title[:60], "FG_MESSAGE": text[:220]},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=15,
    )


def format_text(report: dict[str, Any], alerts: list[dict[str, str]]) -> str:
    out = [f"Family Gateway 多机体检 ({report['checked_at']})"]
    for alias, host in report["hosts"].items():
        if not host.get("ok"):
            out.append(f"- {alias}: [ERR] {host.get('error')}")
            continue
        svcs_ok = sum(1 for v in host["services"].values() if v == "active")
        svcs_tot = len(host["services"])
        wg_part = ""
        if "wg_age_sec" in host:
            wg_val = (
                f"{host['wg_age_sec']}s" if host["wg_age_sec"] is not None else "无记录"
            )
            wg_part = f" | WG握手 {wg_val}"
        used = host.get("bw_month", host.get("bw_month_gb"))
        bw_part = ""
        if used is not None:
            limit = host.get("bw_limit")
            suffix = f" / {limit:g}" if limit is not None else ""
            bw_part = f" | 本月流量 {used:.2f}{suffix} {host.get('bw_unit', 'GiB')}"
        nft_part = f" | nft {host['nft_total_mb']}MB" if "nft_total_mb" in host else ""
        out.append(
            f"- {alias}: load={host['load1']:.2f} | 内存 {host['mem_avail_mb']}/{host['mem_total_mb']}MiB | 磁盘 {host['disk_pct']}% | 服务 {svcs_ok}/{svcs_tot}{wg_part}{nft_part}{bw_part}"
        )
        for grp, gd in (host.get("groups") or {}).items():
            summary = " ".join(
                f"{ln['slot']}:{ln['name']}({ln['state']}{'*' if ln['paused'] else ''})"
                for ln in gd["lines"]
            )
            out.append(
                f"  {grp} [{gd['bound']}/{gd['slots']} 在途 {gd['inflight_req']}/{gd['inflight_att']}]: {summary}"
            )
    if report["public"]:
        pubs = []
        for p in report["public"]:
            mark = "OK" if p["ok"] else "ERR"
            lat = f"{p['latency_s']:.2f}s" if p["latency_s"] is not None else "-"
            pubs.append(f"{p['name']}={p['status']}({lat},{mark})")
        out.append("- 公网入口: " + " | ".join(pubs))
    if alerts:
        out.append(f"\n告警 ({len(alerts)} 项):")
        for a in alerts:
            out.append(f"  [{a['severity'].upper()}] {a['message']}")
    else:
        out.append("\n状态: 全部正常")
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only multi-host health check & lightweight alerting"
    )
    parser.add_argument(
        "--extra-host", action="append", default=[], help="Linux SSH alias (repeatable)"
    )
    parser.add_argument(
        "--gateway-host", help="SSH alias using the documented gateway layout"
    )
    parser.add_argument("--dual", action="store_true", help="Use dual backend paths")
    parser.add_argument("--domain", help="HTTPS hostname for anonymous status checks")
    parser.add_argument(
        "--wg-interface", help="Optional local WireGuard interface on gateway"
    )
    parser.add_argument("--json", action="store_true", help="Output JSON")
    parser.add_argument(
        "--alert", action="store_true", help="Exit 2 when any alert is present"
    )
    parser.add_argument(
        "--quiet-ok",
        action="store_true",
        help="Suppress output when there are no alerts",
    )
    parser.add_argument(
        "--state-file",
        type=Path,
        help="Optional JSON file for alert deduplication & recovery notice",
    )
    parser.add_argument(
        "--webhook-env", help="Environment variable holding webhook URL"
    )
    parser.add_argument(
        "--webhook-format",
        choices=("generic", "feishu", "bark", "pushplus"),
        default="generic",
    )
    parser.add_argument(
        "--toast",
        action="store_true",
        help="Show Windows balloon notification on new alerts",
    )
    parser.add_argument("--disk-warn", type=int, default=85)
    parser.add_argument("--mem-warn-mb", type=int, default=150)
    parser.add_argument("--wg-stale-sec", type=int, default=180)
    parser.add_argument(
        "--relay-host", help="SSH alias for optional relay service and vnStat checks"
    )
    parser.add_argument(
        "--relay-interface", help="vnStat interface (required if several are tracked)"
    )
    parser.add_argument("--bw-unit", choices=("gb", "gib"), default="gib")
    parser.add_argument(
        "--bw-limit", type=float, help="Display monthly limit in --bw-unit"
    )
    thresholds = parser.add_mutually_exclusive_group()
    thresholds.add_argument(
        "--bw-warn", type=float, help="Alert threshold in --bw-unit"
    )
    thresholds.add_argument(
        "--bw-warn-gb",
        type=float,
        default=400.0,
        help="Monthly traffic alert threshold in GiB",
    )
    args = parser.parse_args(argv)
    for value in (args.bw_warn_gb, args.bw_warn, args.bw_limit):
        if value is not None and (not math.isfinite(value) or value <= 0):
            parser.error(
                "Expected a positive finite monthly traffic threshold or limit"
            )

    try:
        report = collect_report(
            gateway=args.gateway_host,
            dual=args.dual,
            extra_hosts=args.extra_host,
            relay=args.relay_host,
            interface=args.relay_interface,
            bw_unit=args.bw_unit,
            bw_limit=args.bw_limit,
            domain=args.domain,
            wg=args.wg_interface,
        )
    except ValueError as exc:
        parser.error(str(exc))
    alerts = evaluate_alerts(
        report,
        disk_warn=args.disk_warn,
        mem_warn_mb=args.mem_warn_mb,
        wg_stale_sec=args.wg_stale_sec,
        bw_warn_gb=args.bw_warn_gb,
        bw_unit=args.bw_unit,
        bw_warn=args.bw_warn,
    )

    event = "alert" if alerts else "ok"
    if args.state_file:
        event, notify_alerts = update_alert_state(args.state_file, alerts)
    else:
        notify_alerts = alerts

    if event in ("alert", "recovered"):
        title = (
            "Family Gateway 异常告警"
            if event == "alert"
            else "Family Gateway 告警已恢复"
        )
        body = (
            "\n".join(a["message"] for a in notify_alerts)
            if event == "alert"
            else "所有主机、服务、隧道与账号均已恢复正常。"
        )
        if args.webhook_env:
            hook = os.getenv(args.webhook_env, "").strip()
            if hook:
                try:
                    send_webhook(hook, title, body, notify_alerts, args.webhook_format)
                except Exception as exc:
                    print(
                        f"[WARN] webhook send failed: {type(exc).__name__}",
                        file=sys.stderr,
                    )
        if args.toast:
            send_windows_toast(title, body)

    if args.json:
        print(
            json.dumps(
                {**report, "alerts": alerts, "event": event},
                ensure_ascii=False,
                indent=2,
            )
        )
    elif not (args.quiet_ok and not alerts and event != "recovered"):
        if event == "recovered" and args.quiet_ok:
            print(f"[{report['checked_at']}] ALL_RECOVERED")
        else:
            print(format_text(report, alerts))

    return 2 if (args.alert and alerts) else 0


if __name__ == "__main__":
    raise SystemExit(main())
