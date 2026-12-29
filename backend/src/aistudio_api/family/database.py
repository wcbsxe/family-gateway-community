"""Private routing database. One writer per family gateway."""

import re
import sqlite3
from pathlib import Path

from .profile import capacity, testing


def _validate_slot_capacity(db: sqlite3.Connection, size: int) -> None:
    """Fail closed when configured capacity is smaller than an existing database."""
    row = db.execute("SELECT sql FROM sqlite_master WHERE name='slots'").fetchone()
    schema_limit = 0
    if row and row[0]:
        match = re.search(r"BETWEEN 1 AND (\d+)", row[0])
        if match:
            schema_limit = int(match.group(1))
    max_slot = db.execute("SELECT COALESCE(MAX(id), 0) FROM slots").fetchone()[0]
    existing_limit = max(schema_limit, max_slot)
    if existing_limit > size:
        raise ValueError(
            f"capacity mismatch: database has {existing_limit} slots, cannot open with {size}"
        )


def _expand_slots(db: sqlite3.Connection, size: int) -> None:
    """Expand slot CHECK constraint before enabling foreign keys on startup."""
    row = db.execute("SELECT sql FROM sqlite_master WHERE name='slots'").fetchone()
    if not row:
        return
    match = re.search(r"BETWEEN 1 AND (\d+)", row[0])
    if not match or int(match.group(1)) >= size:
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute(f"""CREATE TABLE expanded_slots (
            id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND {size}),
            paused INTEGER NOT NULL DEFAULT 1 CHECK(paused IN (0,1))
        )""")
        db.execute("INSERT INTO expanded_slots SELECT id,paused FROM slots")
        db.execute("DROP TABLE slots")
        db.execute("ALTER TABLE expanded_slots RENAME TO slots")
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise sqlite3.IntegrityError("invalid family bindings")


def open_database(path: Path) -> sqlite3.Connection:
    db = sqlite3.connect(path, timeout=1)
    try:
        db.execute("PRAGMA foreign_keys=OFF")
        lab = testing()
        size = capacity()
        existing = db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        if ("instance_profile",) in existing:
            if db.execute("SELECT testing FROM instance_profile").fetchall() != [(int(lab),)]:
                raise ValueError("profile mismatch: use a separate family database")
        elif existing and not lab:
            raise ValueError("production requires a clean, dedicated database")
        # Validate ownership before changing persistent journal settings.
        if db.execute("PRAGMA journal_mode=WAL").fetchone() != ("wal",):
            raise RuntimeError("family database requires SQLite WAL on local storage")
        if ("slots",) in existing:
            _validate_slot_capacity(db, size)
        if existing and size > 5:
            _expand_slots(db, size)
        db.execute("PRAGMA foreign_keys=ON")
        db.executescript(f"""
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS instance_profile (
            id INTEGER PRIMARY KEY CHECK(id=1), testing INTEGER NOT NULL CHECK(testing={int(lab)})
        );
        INSERT OR IGNORE INTO instance_profile VALUES(1,{int(lab)});
        CREATE TABLE IF NOT EXISTS slots (
            id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND {size}),
            paused INTEGER NOT NULL DEFAULT 1 CHECK(paused IN (0,1))
        );

        CREATE TABLE IF NOT EXISTS bindings (
            version INTEGER PRIMARY KEY,
            slot INTEGER NOT NULL REFERENCES slots(id),
            member INTEGER NOT NULL CHECK(member>{0 if lab else 1}),
            account TEXT NOT NULL CHECK(length(account)>0),
            shared INTEGER NOT NULL CHECK(shared IN (0,{int(lab)})),
            started_ns INTEGER NOT NULL,
            ended_ns INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS current_slot ON bindings(slot) WHERE ended_ns IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS current_member ON bindings(member) WHERE ended_ns IS NULL;
        CREATE TABLE IF NOT EXISTS requests (
            id TEXT PRIMARY KEY, node TEXT NOT NULL, binding INTEGER NOT NULL REFERENCES bindings(version),
            model TEXT NOT NULL, streaming INTEGER NOT NULL, complete INTEGER NOT NULL,
            started_ns INTEGER NOT NULL, ended_ns INTEGER, state TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS attempts (
            request_id TEXT NOT NULL REFERENCES requests(id), seq INTEGER NOT NULL,
            retry INTEGER NOT NULL, round INTEGER NOT NULL, started_ns INTEGER NOT NULL,
            ended_ns INTEGER, state TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
            cached_tokens INTEGER, thinking_tokens INTEGER, PRIMARY KEY(request_id,seq)
        );
        CREATE TABLE IF NOT EXISTS attempt_events (
            request_id TEXT NOT NULL, seq INTEGER NOT NULL, finish_code INTEGER,
            output_kind TEXT NOT NULL, outcome TEXT NOT NULL,
            PRIMARY KEY(request_id,seq),
            FOREIGN KEY(request_id,seq) REFERENCES attempts(request_id,seq)
        );
        CREATE TABLE IF NOT EXISTS delivery_events (
            request_id TEXT PRIMARY KEY REFERENCES requests(id),
            mode TEXT NOT NULL, route_reason TEXT NOT NULL,
            has_tools INTEGER NOT NULL, structured INTEGER NOT NULL,
            has_stop INTEGER NOT NULL, max_output INTEGER, result TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS daily_limits (
            request_id TEXT NOT NULL, seq INTEGER NOT NULL, observed_ns INTEGER NOT NULL,
            dimension TEXT NOT NULL, scope TEXT NOT NULL, until_ms INTEGER NOT NULL,
            attempts INTEGER NOT NULL, reported INTEGER NOT NULL, confirmed INTEGER NOT NULL,
            partial_tokens INTEGER NOT NULL, PRIMARY KEY(request_id,seq),
            FOREIGN KEY(request_id,seq) REFERENCES attempts(request_id,seq)
        );
        CREATE TABLE IF NOT EXISTS attempt_estimates (
            request_id TEXT NOT NULL, seq INTEGER NOT NULL,
            est_input_tokens INTEGER NOT NULL CHECK(est_input_tokens >= 0),
            PRIMARY KEY(request_id,seq),
            FOREIGN KEY(request_id,seq) REFERENCES attempts(request_id,seq)
        );
        CREATE TABLE IF NOT EXISTS group_prefs (
            id INTEGER PRIMARY KEY CHECK(id=1),
            retry_enabled INTEGER NOT NULL DEFAULT 1 CHECK(retry_enabled IN (0,1)),
            inject_enabled INTEGER NOT NULL DEFAULT 1 CHECK(inject_enabled IN (0,1)),
            first_token_redraw_enabled INTEGER NOT NULL DEFAULT 1 CHECK(first_token_redraw_enabled IN (0,1)),
            auto_continue_enabled INTEGER NOT NULL DEFAULT 1 CHECK(auto_continue_enabled IN (0,1)),
            updated_ns INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO group_prefs(id,retry_enabled,inject_enabled,updated_ns) VALUES(1,1,1,0);
        CREATE TABLE IF NOT EXISTS member_prefs (
            member INTEGER PRIMARY KEY,
            retry_mode TEXT NOT NULL DEFAULT 'off' CHECK(retry_mode IN ('off','safe','aggressive')),
            inject_enabled INTEGER NOT NULL DEFAULT 0 CHECK(inject_enabled IN (0,1)),
            inject_position TEXT NOT NULL DEFAULT 'user_tail' CHECK(inject_position IN ('user_tail','system_suffix','system_prefix')),
            inject_text TEXT NOT NULL DEFAULT '',
            inject_skip_non_stream INTEGER NOT NULL DEFAULT 1 CHECK(inject_skip_non_stream IN (0,1)),
            first_token_redraw_enabled INTEGER NOT NULL DEFAULT 1 CHECK(first_token_redraw_enabled IN (0,1)),
            auto_continue_enabled INTEGER NOT NULL DEFAULT 0 CHECK(auto_continue_enabled IN (0,1)),
            updated_ns INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS admin_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_ns INTEGER NOT NULL,
            actor TEXT NOT NULL,
            action TEXT NOT NULL,
            target_type TEXT NOT NULL,
            target_id TEXT NOT NULL DEFAULT '',
            detail_json TEXT NOT NULL DEFAULT '{{}}',
            outcome TEXT NOT NULL DEFAULT 'ok' CHECK(outcome IN ('ok','error'))
        );
        CREATE INDEX IF NOT EXISTS idx_audit_time ON admin_audit_log(created_ns DESC);
        CREATE TABLE IF NOT EXISTS member_profiles (
            member_id INTEGER PRIMARY KEY,
            slot INTEGER,
            display_name TEXT NOT NULL DEFAULT '',
            contact TEXT NOT NULL DEFAULT '',
            client_app TEXT NOT NULL DEFAULT '',
            tier_label TEXT NOT NULL DEFAULT '正式成员',
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','pending','retired')),
            joined_at TEXT NOT NULL DEFAULT '',
            renewal_date TEXT NOT NULL DEFAULT '',
            quota_note TEXT NOT NULL DEFAULT '',
            tags_json TEXT NOT NULL DEFAULT '[]',
            notes TEXT NOT NULL DEFAULT '',
            updated_ns INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS infra_nodes (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            category TEXT NOT NULL CHECK(category IN ('entry','gateway','backend','egress','relay','proxy','client','other')),
            role TEXT NOT NULL DEFAULT '',
            ssh_alias TEXT NOT NULL DEFAULT '',
            provider TEXT NOT NULL DEFAULT '',
            provider_url TEXT NOT NULL DEFAULT '',
            region TEXT NOT NULL DEFAULT '',
            endpoint_label TEXT NOT NULL DEFAULT '',
            spec_cpu TEXT NOT NULL DEFAULT '',
            spec_ram TEXT NOT NULL DEFAULT '',
            spec_disk TEXT NOT NULL DEFAULT '',
            bandwidth_limit_gb REAL,
            bandwidth_used_gb REAL,
            billing_cycle TEXT NOT NULL DEFAULT 'monthly' CHECK(billing_cycle IN ('monthly','quarterly','yearly','payg','free')),
            cost_label TEXT NOT NULL DEFAULT '',
            expire_date TEXT NOT NULL DEFAULT '',
            services_json TEXT NOT NULL DEFAULT '[]',
            group_scope TEXT NOT NULL DEFAULT 'shared' CHECK(group_scope IN ('shared','backup') OR (group_scope GLOB 'family[0-9][0-9]' AND group_scope != 'family00')),
            status TEXT NOT NULL DEFAULT 'online' CHECK(status IN ('online','degraded','offline','standby','maintenance')),
            pos_x REAL NOT NULL DEFAULT 100,
            pos_y REAL NOT NULL DEFAULT 100,
            metrics_json TEXT NOT NULL DEFAULT '{{}}',
            notes TEXT NOT NULL DEFAULT '',
            updated_ns INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS infra_links (
            id TEXT PRIMARY KEY,
            source_id TEXT NOT NULL REFERENCES infra_nodes(id) ON DELETE CASCADE,
            target_id TEXT NOT NULL REFERENCES infra_nodes(id) ON DELETE CASCADE,
            label TEXT NOT NULL DEFAULT '',
            protocol TEXT NOT NULL DEFAULT 'https' CHECK(protocol IN ('https','http','tcp','wireguard','unix_socket','tunnel','other')),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','standby','degraded','down')),
            animated INTEGER NOT NULL DEFAULT 1 CHECK(animated IN (0,1)),
            notes TEXT NOT NULL DEFAULT '',
            updated_ns INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS infra_health_meta (
            id INTEGER PRIMARY KEY CHECK(id=1),
            checked_at TEXT NOT NULL DEFAULT '',
            public_json TEXT NOT NULL DEFAULT '[]',
            updated_ns INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS by_request_time ON requests(started_ns);
        CREATE VIEW IF NOT EXISTS usage_by_attempt AS
            SELECT r.node,b.member,b.slot,b.account,r.binding,r.model,r.streaming,r.complete,a.*
            FROM attempts a JOIN requests r ON a.request_id=r.id JOIN bindings b ON r.binding=b.version;
        """)
        # Idempotent additive migration for existing DBs created before provider_url.
        node_cols = {row[1] for row in db.execute("PRAGMA table_info(infra_nodes)")}
        if "provider_url" not in node_cols:
            db.execute("ALTER TABLE infra_nodes ADD COLUMN provider_url TEXT NOT NULL DEFAULT ''")
        # Idempotent additive migrations for slow-node redraw and auto-continue toggles.
        for tbl in ("group_prefs", "member_prefs"):
            tbl_cols = {row[1] for row in db.execute(f"PRAGMA table_info({tbl})")}
            if "first_token_redraw_enabled" not in tbl_cols:
                db.execute(
                    f"ALTER TABLE {tbl} ADD COLUMN first_token_redraw_enabled "
                    "INTEGER NOT NULL DEFAULT 1 CHECK(first_token_redraw_enabled IN (0,1))"
                )
            if "auto_continue_enabled" not in tbl_cols:
                default_val = 1 if tbl == "group_prefs" else 0
                db.execute(
                    f"ALTER TABLE {tbl} ADD COLUMN auto_continue_enabled "
                    f"INTEGER NOT NULL DEFAULT {default_val} CHECK(auto_continue_enabled IN (0,1))"
                )
        db.executemany("INSERT OR IGNORE INTO slots(id) VALUES(?)", [(i,) for i in range(1, size + 1)])
        if not lab:
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS exclusive_account "
                       "ON bindings(account) WHERE ended_ns IS NULL")
        db.commit()
        # Bound SQLite's built-in busy retries on the single ASGI writer.
        db.execute("PRAGMA busy_timeout=25")
    except Exception:
        db.close()
        raise
    return db
