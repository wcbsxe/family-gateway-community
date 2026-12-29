"""Online changes use the same single event loop as Bindings.acquire."""

import asyncio
import sqlite3
import time
from contextlib import closing
from copy import deepcopy
from datetime import datetime
from pathlib import Path

from .audit import record_audit
from .congestion import congestion_snapshot
from .prefs import get_group_prefs, get_member_prefs, member_prefs_summary
from .profile import member_names
from .quota_pools import QuotaPools
from .usage_summary import ACTIVE_MODELS


def lines(b):
    names = member_names()
    rows = b.db.execute("""SELECT slot,member,version,account,shared,paused
        FROM bindings JOIN slots ON slots.id=slot WHERE ended_ns IS NULL ORDER BY slot""")
    return [
        {
            "slot": s,
            "member": m,
            "name": names.get(str(m), f"成员 {m}"),
            "version": v,
            "account": a,
            "shared": bool(sh),
            "paused": bool(p),
            "active": b.active[s],
            "draining": s in b.draining,
        }
        for s, m, v, a, sh, p in rows
    ]


def ready(service, account):
    if not account or not account.enabled:
        return False
    path = service.get_account_auth_path(account.id)
    return bool(path and path.parent.name == account.id and path.is_file())


def health(db, account, stats, has_file):
    """Read local evidence only. A stored credential is not a live session check."""
    if not account:
        return {"state": "missing"}
    if not account.enabled:
        return {"state": "disabled"}
    if not has_file:
        return {"state": "missing"}
    if stats is None:
        return {"state": "unknown"}
    if stats.session_expired:
        return {"state": "expired"}

    # Cooldown lookups can roll over the scheduler's daily counters.
    snapshot_stats = deepcopy(stats)
    deadlines = {}
    now = time.time()
    for model in ACTIVE_MODELS:
        wait = snapshot_stats.get_cooldown_remaining(model)
        if wait > 0:
            deadlines[model] = round((now + wait) * 1000)
    try:
        dt = datetime.fromisoformat(account.last_used)
        since = (
            int(dt.replace(microsecond=0).timestamp()) * 1_000_000_000
            + dt.microsecond * 1_000
        )
    except (TypeError, ValueError, OverflowError, OSError):
        since = None
    # Import or activation advances last_used. Ignore successes predating it.
    verified = since is not None and db.execute(
        """SELECT 1 FROM requests r JOIN bindings b ON b.version=r.binding
        JOIN delivery_events d ON d.request_id=r.id
        WHERE r.started_ns>=? AND b.account=? AND r.state='closed'
        AND d.result IN ('valid_output','length') LIMIT 1""",
        (since, account.id),
    ).fetchone()
    return {"state": "ok" if verified else "pending", "cooldowns": deadlines}


def snapshot(path: Path, rows, accounts, daily):
    from .quota_status import quota_status

    pools = QuotaPools.load()
    now = time.time_ns() // 1_000_000
    tiers = {a["id"]: a["tier"] for a in accounts}
    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    ) as db:
        db.execute("BEGIN")
        for row in rows:
            current = db.execute(
                "SELECT version FROM bindings WHERE slot=? AND ended_ns IS NULL",
                (row["slot"],),
            ).fetchone()
            if current != (row["version"],):
                raise ValueError("绑定已变化，请刷新")
            row["quota"] = quota_status(
                db, pools, row["member"], ACTIVE_MODELS, now, tiers, daily
            )
            row["prefs"] = member_prefs_summary(get_member_prefs(db, row["member"]))
        congestion = congestion_snapshot(db, now, ACTIVE_MODELS)
        gp = get_group_prefs(db)
    return {
        "lines": rows,
        "accounts": accounts,
        "congestion": congestion,
        "group_prefs": {
            "retry_enabled": gp.retry_enabled,
            "inject_enabled": gp.inject_enabled,
            "first_token_redraw_enabled": gp.first_token_redraw_enabled,
            "auto_continue_enabled": gp.auto_continue_enabled,
        },
    }


async def change(family, slot, cmd, timeout=120, *, actor="local"):
    b = family.bindings
    if cmd.shared and not b.allow_shared:
        raise ValueError("正式环境仅允许独占绑定")
    if type(slot) is not int or not 1 <= slot <= b.capacity:
        raise ValueError("槽位编号无效")
    row = next((r for r in lines(b) if r["slot"] == slot), None)

    def check_account(*, exclude_slot=None):
        if not cmd.account or not ready(
            family.service, family.service.get_account(cmd.account)
        ):
            raise ValueError("目标账号未启用或缺少凭据")
        for other in lines(b):
            if (
                other["slot"] != exclude_slot
                and other["account"] == cmd.account
                and not (other["shared"] and cmd.shared)
            ):
                raise ValueError("目标账号存在独享冲突")

    if cmd.action == "initial_bind":
        if row is not None:
            raise ValueError("该槽位已绑定，请使用换绑")
        min_member = 0 if b.allow_shared else 1
        if type(cmd.member) is not int or not (min_member < cmd.member < 2**63):
            raise ValueError("成员编号无效")
        if b.db.execute(
            "SELECT 1 FROM bindings WHERE ended_ns IS NULL AND member=?",
            (cmd.member,),
        ).fetchone():
            raise ValueError("目标成员已绑定其他槽位")
        check_account()
        b.pause(slot, True)
        b.bind(slot, cmd.member, cmd.account, shared=cmd.shared)
        if cmd.paused is False:
            b.pause(slot, False)
        record_audit(
            b.db,
            actor=actor,
            action="initial_bind",
            target_type="slot",
            target_id=f"slot:{slot}",
            detail={"slot": slot, "shared": cmd.shared, "paused": cmd.paused},
        )
        return

    if (
        not row
        or row["version"] != cmd.version
        or row["draining"]
        or row["paused"] != cmd.paused
    ):
        raise ValueError("线路状态已变化，请刷新")

    if cmd.action == "unbind":
        if not row["paused"] or b.active[slot]:
            raise ValueError("请先暂停线路并等待在途请求完成后再解绑")
        b.unbind(slot)
        record_audit(
            b.db,
            actor=actor,
            action="unbind",
            target_type="slot",
            target_id=f"slot:{slot}",
            detail={"slot": slot, "version": cmd.version},
        )
        return

    if cmd.action != "bind":
        if row["paused"] == (cmd.action == "pause"):
            raise ValueError("线路状态已变化，请刷新")
        b.pause(slot, cmd.action == "pause")
        record_audit(
            b.db,
            actor=actor,
            action=cmd.action,
            target_type="slot",
            target_id=f"slot:{slot}",
            detail={"slot": slot, "version": cmd.version, "paused": cmd.action == "pause"},
        )
        return

    check_account(exclude_slot=slot)
    if (row["account"], row["shared"]) == (cmd.account, cmd.shared):
        raise ValueError("绑定未变化")
    b.draining[slot] = asyncio.Event()
    try:
        async with asyncio.timeout(timeout):
            if b.active[slot]:
                await b.draining[slot].wait()
        check_account(exclude_slot=slot)
        b.bind(slot, row["member"], cmd.account, shared=cmd.shared)
        record_audit(
            b.db,
            actor=actor,
            action="bind",
            target_type="slot",
            target_id=f"slot:{slot}",
            detail={"slot": slot, "prev_version": cmd.version, "shared": cmd.shared},
        )
    finally:
        # Temporary drain never changes the original persistent pause state.
        del b.draining[slot]
