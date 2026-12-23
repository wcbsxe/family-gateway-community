"""Exclusive production slots (5 or 6), immutable binding history and drain-before-replace semantics."""

import asyncio
import time
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from .database import open_database
from .profile import capacity, testing


@dataclass(frozen=True)
class Binding:
    version: int
    slot: int
    member: int
    account: str
    shared: bool


class Unavailable(Exception):
    """No enabled binding for this member."""


class Bindings:
    """Owned by a single ASGI event loop. Offline provisioning only while stopped."""

    def __init__(self, path: Path):
        self.allow_shared = testing()
        self.capacity = capacity()
        self.db = open_database(path)
        self.active: Counter[int] = Counter()
        self.draining: dict[int, asyncio.Event] = {}

    def close(self) -> None:
        self.db.close()

    def pause(self, slot: int, paused: bool = True) -> None:
        with self.db:
            if not self.db.execute(
                "UPDATE slots SET paused=? WHERE id=?", (paused, slot)
            ).rowcount:
                raise ValueError("unknown slot")

    def _retire(self, slot: int) -> None:
        if (
            slot not in self.draining
            and self.db.execute(
                "SELECT paused FROM slots WHERE id=?", (slot,)
            ).fetchone()
            != (1,)
        ) or self.active[slot]:
            raise ValueError("pause and drain the slot first")
        self.db.execute(
            "UPDATE bindings SET ended_ns=? WHERE slot=? AND ended_ns IS NULL",
            (time.time_ns(), slot),
        )

    def unbind(self, slot: int) -> None:
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self._retire(slot)

    def bind(
        self, slot: int, member: int, account: str, *, shared: bool = False
    ) -> None:
        if (
            type(slot) is not int
            or not 1 <= slot <= self.capacity
            or type(shared) is not bool
            or (not self.allow_shared and (shared or member == 1))
            or type(member) is not int
            or not 0 < member < 2**63
            or not account.strip()
            or account != account.strip()
            or account in (".", "..")
            or any(c in account for c in "/\\\0")
        ):
            raise ValueError("invalid binding")
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self._retire(slot)
            if self.db.execute(
                "SELECT 1 FROM bindings WHERE ended_ns IS NULL AND (member=? OR (account=? AND (shared=0 OR ?=0)))",
                (member, account, shared),
            ).fetchone():
                raise ValueError("member or exclusive account already bound")
            self.db.execute(
                "INSERT INTO bindings(slot,member,account,shared,started_ns) VALUES(?,?,?,?,?)",
                (slot, member, account, shared, time.time_ns()),
            )

    def members(self) -> list[int]:
        return [
            row[0]
            for row in self.db.execute(
                "SELECT member FROM bindings WHERE ended_ns IS NULL ORDER BY slot"
            )
        ]

    @contextmanager
    def acquire(self, member: int) -> Iterator[Binding]:
        row = self.db.execute(
            """SELECT version,slot,member,account,shared FROM bindings
            JOIN slots ON slots.id=bindings.slot WHERE member=? AND ended_ns IS NULL AND paused=0""",
            (member,),
        ).fetchone()
        if row is None or row[1] in self.draining:
            raise Unavailable
        binding = Binding(*row[:4], bool(row[4]))
        self.active[binding.slot] += 1
        try:
            yield binding
        finally:
            self.active[binding.slot] -= 1
            if not self.active[binding.slot] and binding.slot in self.draining:
                self.draining[binding.slot].set()
