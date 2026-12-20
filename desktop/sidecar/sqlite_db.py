"""SQLite stand-in for the Postgres connection used by the core app.

The Docker stack stays on Postgres. The desktop sidecar installs this adapter
so the existing SQL can run against a local file without rewriting routes.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
from datetime import date, datetime, timezone
from decimal import Decimal
from uuid import UUID

from psycopg.errors import UniqueViolation

JSON_COLUMNS = {"result", "usage"}
TIME_COLUMNS = {
    "created_at", "updated_at", "claimed_at", "completed_at", "reviewed_at",
    "expires_at", "revoked_at", "last_used_at",
}
BOOL_COLUMNS = {"include_notes", "self_critique"}
LOCKS = {}
LOCKS_GUARD = threading.Lock()
ANY_RE = re.compile(r"=\s*ANY\(\s*%s\s*\)", re.IGNORECASE)
INTERVAL_RE = re.compile(r"now\(\)\s*\+\s*interval\s+'(\d+)\s+days'", re.IGNORECASE)


def sqlite_path():
    path = os.environ.get("NEXUS_SQLITE_PATH", "").strip()
    if not path:
        raise RuntimeError("NEXUS_SQLITE_PATH is not set")
    return path


def schema_path():
    here = os.path.dirname(os.path.abspath(__file__))
    bundled = os.path.join(getattr(__import__("sys"), "_MEIPASS", here), "schema.sql")
    for candidate in (bundled, os.path.join(here, "schema.sql")):
        if os.path.isfile(candidate):
            return candidate
    raise FileNotFoundError("desktop SQLite schema was not found")


def apply_schema(_conn=None):
    path = sqlite_path()
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        with open(schema_path(), encoding="utf-8") as handle:
            conn.executescript(handle.read())
        conn.commit()
    finally:
        conn.close()


def _lock_for(key):
    with LOCKS_GUARD:
        lock = LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            LOCKS[key] = lock
        return lock


def _adapt(value):
    if value is None or isinstance(value, (str, int, float, bytes)):
        return value
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, datetime):
        stamp = value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return stamp.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, (list, tuple)):
        return [_adapt(item) for item in value]
    if type(value).__name__ in {"Jsonb", "Json"}:
        wrapped = getattr(value, "obj", value)
        return json.dumps(wrapped)
    if isinstance(value, dict):
        return json.dumps(value)
    return str(value)


def _parse_time(value):
    if not isinstance(value, str) or not value:
        return value
    text = value.replace("T", " ").replace("Z", "")
    if "+" in text[10:]:
        text = text.split("+", 1)[0]
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(text[:26], fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return value


def _row(raw):
    if raw is None:
        return None
    data = dict(raw)
    for key, value in list(data.items()):
        if key in JSON_COLUMNS and isinstance(value, str):
            try:
                data[key] = json.loads(value)
            except json.JSONDecodeError:
                pass
        elif key in TIME_COLUMNS:
            data[key] = _parse_time(value)
        elif key in BOOL_COLUMNS and value is not None:
            data[key] = bool(value)
        elif key == "estimated_usd" and value is not None:
            data[key] = Decimal(str(value))
    return data


class Result:
    def __init__(self, cursor):
        self._cursor = cursor

    def fetchone(self):
        return _row(self._cursor.fetchone())

    def fetchall(self):
        return [_row(row) for row in self._cursor.fetchall()]


class Connection:
    def __init__(self, path, read_only=False):
        self._conn = sqlite3.connect(path, timeout=30, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON")
        if read_only:
            self._conn.execute("PRAGMA query_only = ON")
        self.closed = False
        self._session_locks = []
        self._xact_locks = []

    def execute(self, sql, params=None):
        if self.closed:
            raise sqlite3.ProgrammingError("Cannot operate on a closed database.")
        text = " ".join(str(sql).split())
        upper = text.upper()
        if "PG_ADVISORY_XACT_LOCK" in upper:
            key = int((params or (0,))[0])
            lock = _lock_for(("xact", key))
            lock.acquire()
            self._xact_locks.append(lock)
            return Result(self._conn.execute("SELECT 1"))
        if "PG_ADVISORY_UNLOCK" in upper:
            key = int((params or (0,))[0])
            self._release_session(key)
            return Result(self._conn.execute("SELECT 1"))
        if "PG_ADVISORY_LOCK" in upper:
            key = int((params or (0,))[0])
            lock = _lock_for(("session", key))
            lock.acquire()
            self._session_locks.append((key, lock))
            return Result(self._conn.execute("SELECT 1"))
        if upper.startswith("LOCK TABLE"):
            self._conn.execute("BEGIN IMMEDIATE")
            return Result(self._conn.execute("SELECT 1"))

        bound = [] if params is None else list(params)
        rewritten = INTERVAL_RE.sub(r"datetime('now', '+\1 days')", text)
        rewritten = re.sub(r"\bnow\(\)", "datetime('now')", rewritten, flags=re.IGNORECASE)
        rewritten = re.sub(r"\bstrpos\s*\(", "instr(", rewritten, flags=re.IGNORECASE)
        rewritten = re.sub(r"\s+FOR UPDATE\b", "", rewritten, flags=re.IGNORECASE)
        match = ANY_RE.search(rewritten)
        if match:
            values = bound[-1] if bound else []
            if not isinstance(values, (list, tuple)):
                values = [values]
            placeholders = ",".join("?" for _ in values) or "NULL"
            rewritten = ANY_RE.sub("IN (" + placeholders + ")", rewritten, count=1)
            bound = bound[:-1] + list(values)
        rewritten = rewritten.replace("%s", "?")
        adapted = tuple(_adapt(item) for item in bound)
        try:
            cursor = self._conn.execute(rewritten, adapted)
        except sqlite3.IntegrityError as exc:
            message = str(exc).lower()
            if "unique" in message:
                raise UniqueViolation(str(exc)) from exc
            raise
        return Result(cursor)

    def commit(self):
        self._conn.commit()
        self._release_xact()

    def rollback(self):
        self._conn.rollback()
        self._release_xact()

    def close(self):
        if self.closed:
            return
        try:
            self._release_xact()
            while self._session_locks:
                key, _lock = self._session_locks[-1]
                self._release_session(key)
        finally:
            self._conn.close()
            self.closed = True

    def _release_session(self, key):
        kept = []
        released = False
        for held_key, lock in self._session_locks:
            if not released and held_key == key:
                lock.release()
                released = True
                continue
            kept.append((held_key, lock))
        self._session_locks = kept

    def _release_xact(self):
        while self._xact_locks:
            self._xact_locks.pop().release()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                self.commit()
            else:
                self.rollback()
        finally:
            self.close()
        return False


def connect(read_only=False, statement_timeout=0, lock_timeout=0):
    del statement_timeout, lock_timeout
    return Connection(sqlite_path(), read_only=read_only)
