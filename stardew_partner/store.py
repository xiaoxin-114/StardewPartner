"""SQLite 持久化、范围隔离与事件送达。"""

from collections.abc import Mapping
from contextlib import contextmanager
from datetime import UTC, datetime
from hashlib import sha256
import json
import logging
from pathlib import Path
import re
import sqlite3
from threading import RLock
from time import monotonic
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


log = logging.getLogger(__name__)

TAGS = {
    "money": "金钱",
    "crops": "作物",
    "livestock": "畜牧",
    "processing": "加工",
    "construction": "建造",
    "fishing": "钓鱼",
    "mining": "采矿",
    "foraging": "采集",
    "social": "社交",
    "collection": "收集与捐赠",
    "other": "其他",
}
STATES = {
    "goal": {"active", "paused", "completed", "cancelled"},
    "reminder": {"pending", "paused", "delivered", "cancelled", "expired"},
}
DEFAULT_PLAN_STATE = {"goal": "active", "reminder": "pending"}
TERMINAL_STATES = {"cancelled", "completed", "delivered", "expired"}
DEFAULT_SETTINGS = {"companion_enabled": False, "timezone": "Asia/Shanghai"}
_SCOPE_CHECK = """CHECK (
    (scope = 'save' AND save_profile_id IS NOT NULL AND scope_key = ('save/' || save_profile_id))
    OR (scope IN ('global', 'unbound') AND save_profile_id IS NULL AND scope_key = scope)
)"""
_SCHEMA = f"""
CREATE TABLE IF NOT EXISTS save_profiles (
    id TEXT PRIMARY KEY, directory_name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
    source TEXT NOT NULL, updated_at TEXT NOT NULL,
    last_epoch TEXT, last_game_date_index INTEGER, last_game_time_hhmm INTEGER,
    player_name TEXT, last_balance INTEGER, last_location TEXT, last_observed_at TEXT
);
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    next_message_seq INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS conversation_messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
    request_id TEXT, message_seq INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','assistant')),
    text TEXT NOT NULL, scope TEXT NOT NULL, save_profile_id TEXT REFERENCES save_profiles(id),
    scope_key TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL,
    turn_id TEXT REFERENCES conversation_messages(id), notice_id TEXT REFERENCES notices(id),
    reply_to_notice_id TEXT REFERENCES notices(id), epoch TEXT, sources TEXT, error TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0, diagnostics TEXT,
    {_SCOPE_CHECK}, UNIQUE(conversation_id, message_seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS user_request
  ON conversation_messages(conversation_id,request_id) WHERE role='user';
CREATE UNIQUE INDEX IF NOT EXISTS message_notice
  ON conversation_messages(notice_id) WHERE notice_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS message_reply
  ON conversation_messages(turn_id) WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS message_scope ON conversation_messages(conversation_id,scope_key,message_seq);
CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT NOT NULL REFERENCES conversations(id), scope TEXT NOT NULL,
    save_profile_id TEXT REFERENCES save_profiles(id), scope_key TEXT NOT NULL,
    through_message_seq INTEGER NOT NULL, source_message_refs TEXT NOT NULL,
    summary TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL,
    {_SCOPE_CHECK}, PRIMARY KEY (conversation_id,scope_key)
);
CREATE TABLE IF NOT EXISTS preferences (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','save')),
    save_profile_id TEXT REFERENCES save_profiles(id), scope_key TEXT NOT NULL,
    key TEXT NOT NULL, value TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','revoked')),
    source_message_id TEXT REFERENCES conversation_messages(id), evidence_quote TEXT,
    version INTEGER NOT NULL, updated_at TEXT NOT NULL, {_SCOPE_CHECK}
);
CREATE UNIQUE INDEX IF NOT EXISTS active_preference
  ON preferences(scope_key,key) WHERE state='active';
CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('global','save')),
    save_profile_id TEXT REFERENCES save_profiles(id), scope_key TEXT NOT NULL,
    title TEXT NOT NULL, original_text TEXT NOT NULL, state TEXT NOT NULL,
    version INTEGER NOT NULL, source TEXT NOT NULL CHECK(source IN ('chat','ui')),
    source_message_id TEXT REFERENCES conversation_messages(id), evidence_quote TEXT,
    constraints_value TEXT, trigger TEXT, expires TEXT, due_at_utc TEXT,
    goal_id TEXT REFERENCES plans(id), needs_recheck INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    {_SCOPE_CHECK}, CHECK (
       (kind='goal' AND state IN ('active','paused','completed','cancelled') AND trigger IS NULL)
       OR (kind='reminder' AND state IN ('pending','paused','delivered','cancelled','expired') AND trigger IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS plan_scope ON plans(scope_key,kind,state);
CREATE INDEX IF NOT EXISTS reminder_clock ON plans(kind,state,due_at_utc);
CREATE INDEX IF NOT EXISTS reminder_goal ON plans(goal_id,state);
CREATE TABLE IF NOT EXISTS plan_tags (
    plan_id TEXT NOT NULL REFERENCES plans(id), tag_code TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('ai','user','default')),
    plan_version INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(plan_id,tag_code)
);
CREATE INDEX IF NOT EXISTS tag_plan ON plan_tags(tag_code,plan_id);
CREATE TABLE IF NOT EXISTS action_receipts (
    id TEXT PRIMARY KEY, source TEXT NOT NULL CHECK(source IN ('chat','ui')),
    conversation_id TEXT REFERENCES conversations(id),
    source_message_id TEXT REFERENCES conversation_messages(id), request_id TEXT NOT NULL,
    action_key TEXT NOT NULL, request_body TEXT NOT NULL, object_id TEXT NOT NULL,
    object_version INTEGER NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL,
    CHECK ((source='chat' AND conversation_id IS NOT NULL AND source_message_id IS NOT NULL)
        OR (source='ui' AND conversation_id IS NULL AND source_message_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_receipt
   ON action_receipts(conversation_id,request_id,action_key) WHERE source='chat';
CREATE UNIQUE INDEX IF NOT EXISTS ui_receipt
   ON action_receipts(request_id) WHERE source='ui';
CREATE TABLE IF NOT EXISTS notice_counter (id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL);
INSERT OR IGNORE INTO notice_counter(id,sequence) VALUES(1,0);
CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('opportunity','reminder')),
    state TEXT NOT NULL CHECK(state IN ('queued','revoked','delivered','expired')),
    dedupe_key TEXT NOT NULL UNIQUE, attempt_version INTEGER NOT NULL, change_seq INTEGER NOT NULL UNIQUE,
    scope TEXT NOT NULL CHECK(scope IN ('global','save')), save_profile_id TEXT REFERENCES save_profiles(id),
    scope_key TEXT NOT NULL, epoch TEXT, plan_id TEXT REFERENCES plans(id), plan_version INTEGER,
    goal_version INTEGER, conversation_id TEXT REFERENCES conversations(id),
    evidence TEXT, conditions TEXT, text TEXT NOT NULL, valid_until TEXT, delivered_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    {_SCOPE_CHECK}
);
CREATE INDEX IF NOT EXISTS notice_open ON notices(state,kind);
CREATE TABLE IF NOT EXISTS plan_state_history (
    id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id),
    save_profile_id TEXT REFERENCES save_profiles(id),
    op TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
    game_date_index INTEGER, game_time_hhmm INTEGER, load_epoch TEXT,
    timeline_bound INTEGER NOT NULL DEFAULT 0, needs_recheck INTEGER NOT NULL DEFAULT 0,
    rolled_back INTEGER NOT NULL DEFAULT 0, snapshot_payload TEXT, source_utterance TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS plan_history_plan ON plan_state_history(plan_id,created_at);
CREATE INDEX IF NOT EXISTS plan_history_save ON plan_state_history(save_profile_id,rolled_back,timeline_bound);
CREATE TABLE IF NOT EXISTS screenshot_frames (
    id TEXT PRIMARY KEY, save_profile_id TEXT REFERENCES save_profiles(id),
    load_epoch TEXT, game_date_index INTEGER, game_time_hhmm INTEGER,
    location TEXT, frame_hash TEXT NOT NULL, file_path TEXT NOT NULL,
    byte_size INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
    captured_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS screenshot_save ON screenshot_frames(save_profile_id,captured_at DESC);
"""


class StoreError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = code in {"conflict", "context_changed", "unavailable"}


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _json(value) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError) as error:
        raise StoreError("invalid_input", "字段必须可保存为 JSON。") from error


def _load(value):
    return json.loads(value) if value is not None else None


def _id() -> str:
    return str(uuid4())


def _text(value, field, max_length=12000):
    if not isinstance(value, str) or not value.strip() or len(value) > max_length:
        raise StoreError("invalid_input", f"{field}不能为空，最多 {max_length} 个字符。")
    return value


def _integer(value, field, minimum=0, maximum=2147483647):
    if type(value) is not int or not minimum <= value <= maximum:
        raise StoreError("invalid_input", f"{field}必须是 {minimum} 至 {maximum} 的整数。")
    return value


def _scope_tuple(scope, save_id):
    if scope == "save":
        if not isinstance(save_id, str) or not save_id:
            raise StoreError("clarification_required", "请确认要使用的存档。")
        return scope, save_id, "save/" + save_id
    if scope in {"global", "unbound"}:
        return scope, None, scope
    raise StoreError("invalid_input", "记录的适用范围无效。")


def _visible(scope, include_unbound=False, alias=""):
    prefix = alias + "." if alias else ""
    keys = ["global"]
    if scope is not None:
        keys.append("save/" + scope)
    if include_unbound and scope is None:
        keys.append("unbound")
    return f"{prefix}scope_key IN ({','.join('?' for _ in keys)})", keys


def _utc(value):
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError as error:
            raise StoreError("invalid_input", "时间格式无效。") from error
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise StoreError("invalid_input", "时间必须包含明确时区。")
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _clock_coords(clock):
    if not isinstance(clock, Mapping):
        return None, None
    try:
        seasons = ("spring", "summer", "fall", "winter")
        idx = (int(clock["year"]) - 1) * 112 + seasons.index(str(clock["season"]).lower()) * 28 + int(clock["day"]) - 1
        hhmm = int(clock["time_hhmm"]) if clock.get("time_hhmm") is not None else None
        return idx, hhmm
    except (KeyError, TypeError, ValueError):
        return None, None


def _terms(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        value = re.split(r"[\s，、,]+", value)
    if not isinstance(value, (tuple, list)) or len(value) > 20:
        raise StoreError("invalid_input", "检索关键词最多 20 项。")
    cleaned = []
    for term in value:
        if not isinstance(term, str):
            raise StoreError("invalid_input", "检索关键词必须是文字。")
        term = term.strip().casefold()
        if len(term) > 160:
            raise StoreError("invalid_input", "检索关键词过长。")
        if term and term not in cleaned:
            cleaned.append(term)
    return cleaned


class Store:
    """单进程存储。所有网络操作由调用方在事务外处理。"""

    def __init__(self, path):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = RLock()
        self._connection = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False, timeout=5)
        self._connection.row_factory = sqlite3.Row
        self._connection.execute("PRAGMA foreign_keys = ON")
        self._connection.execute("PRAGMA journal_mode = WAL")
        self._connection.execute("PRAGMA synchronous = NORMAL")
        version = self._connection.execute("PRAGMA user_version").fetchone()[0]
        if version > 4:
            raise StoreError("unavailable", "数据库版本高于当前程序支持的版本。")
        migration = ""
        columns = {row["name"] for row in self._connection.execute("PRAGMA table_info(conversation_messages)")}
        if columns and "retry_count" not in columns:
            migration += "ALTER TABLE conversation_messages ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;\n"
        if columns and "diagnostics" not in columns:
            migration += "ALTER TABLE conversation_messages ADD COLUMN diagnostics TEXT;\n"
        save_cols = {row["name"] for row in self._connection.execute("PRAGMA table_info(save_profiles)")}
        if save_cols:
            for col_def in (
                ("last_epoch", "TEXT"),
                ("last_game_date_index", "INTEGER"),
                ("last_game_time_hhmm", "INTEGER"),
                ("player_name", "TEXT"),
                ("last_balance", "INTEGER"),
                ("last_location", "TEXT"),
                ("last_observed_at", "TEXT"),
            ):
                if col_def[0] not in save_cols:
                    migration += f"ALTER TABLE save_profiles ADD COLUMN {col_def[0]} {col_def[1]};\n"
        plan_cols = {row["name"] for row in self._connection.execute("PRAGMA table_info(plans)")}
        if plan_cols and "needs_recheck" not in plan_cols:
            migration += "ALTER TABLE plans ADD COLUMN needs_recheck INTEGER NOT NULL DEFAULT 0;\n"
        self._connection.executescript("BEGIN IMMEDIATE;\n" + _SCHEMA + migration + "\nPRAGMA user_version = 4;\nCOMMIT;")
        self.recover_turns()

    def close(self):
        with self._lock:
            self._connection.close()

    @contextmanager
    def _write(self):
        with self._lock:
            connection = self._connection
            connection.execute("BEGIN IMMEDIATE")
            try:
                yield connection
                connection.commit()
            except BaseException:
                connection.rollback()
                raise

    @contextmanager
    def _action_write(self, domain, turn_id):
        started = monotonic()
        log.info("turn_id=%s stage=storage domain=%s event=start", turn_id, domain)
        try:
            with self._write() as db:
                yield db
        except Exception as error:
            log.warning("turn_id=%s stage=storage domain=%s status=failed code=%s elapsed_ms=%d",
                        turn_id, domain, getattr(error, "code", type(error).__name__), (monotonic() - started) * 1000)
            raise
        log.info("turn_id=%s stage=storage domain=%s status=committed elapsed_ms=%d",
                 turn_id, domain, (monotonic() - started) * 1000)

    @contextmanager
    def _read(self):
        with self._lock:
            yield self._connection

    def _require_profile(self, db, scope):
        if not db.execute("SELECT 1 FROM save_profiles WHERE id=?", (scope,)).fetchone():
            raise StoreError("not_found", "未找到可用的存档。")

    def register_save(self, directory_name, display_name=None, source="smapi"):
        directory_name = _text(directory_name, "存档目录", 300)
        name = _text(display_name, "存档名称", 300) if display_name is not None else directory_name
        with self._write() as db:
            db.execute(
                """INSERT INTO save_profiles(id,directory_name,display_name,source,updated_at) VALUES(?,?,?,?,?)
                   ON CONFLICT(directory_name) DO UPDATE SET
                    display_name=CASE WHEN excluded.display_name=excluded.directory_name
                                      THEN save_profiles.display_name ELSE excluded.display_name END,
                    source=excluded.source,updated_at=excluded.updated_at""",
                (_id(), directory_name, name, source, _now()),
            )
            return dict(db.execute("SELECT * FROM save_profiles WHERE directory_name=?", (directory_name,)).fetchone())

    def save_profiles(self):
        with self._read() as db:
            return {"items": [dict(row) for row in db.execute(
                "SELECT * FROM save_profiles ORDER BY updated_at DESC,id"
            )]}

    def settings(self):
        with self._read() as db:
            rows = {row["key"]: row for row in db.execute("SELECT * FROM app_settings")}
            return {"items": [
                {"key": key, "value": _load(rows[key]["value"]), "version": rows[key]["version"]}
                if key in rows else {"key": key, "value": value, "version": 0}
                for key, value in DEFAULT_SETTINGS.items()
            ]}

    def change_settings(self, key, value, expected_version):
        if key not in DEFAULT_SETTINGS:
            raise StoreError("invalid_input", "该设置暂不可修改。")
        if key == "companion_enabled" and type(value) is not bool:
            raise StoreError("invalid_input", "陪玩开关必须是布尔值。")
        if key == "timezone":
            _text(value, "时区", 100)
            try:
                ZoneInfo(value)
            except (ValueError, ZoneInfoNotFoundError) as error:
                raise StoreError("invalid_input", "请填写有效的 IANA 时区。") from error
        version = _integer(expected_version, "版本")
        with self._write() as db:
            row = db.execute("SELECT version FROM app_settings WHERE key=?", (key,)).fetchone()
            if (row["version"] if row else 0) != version:
                raise StoreError("conflict", "设置已更新，请刷新后重试。")
            db.execute(
                """INSERT INTO app_settings(key,value,version,updated_at) VALUES(?,?,?,?)
                   ON CONFLICT(key) DO UPDATE SET value=excluded.value,version=excluded.version,updated_at=excluded.updated_at""",
                (key, _json(value), version + 1, _now()),
            )
            return {"key": key, "value": value, "version": version + 1}

    def _require_conversation(self, db, conversation_id, scope):
        clause, args = _visible(scope, include_unbound=True)
        row = db.execute(
            f"""SELECT * FROM conversations WHERE id=? AND (
                    NOT EXISTS(SELECT 1 FROM conversation_messages WHERE conversation_id=conversations.id)
                    OR EXISTS(SELECT 1 FROM conversation_messages WHERE conversation_id=conversations.id AND {clause})
                )""",
            (conversation_id, *args),
        ).fetchone()
        if row is None:
            raise StoreError("not_found", "未找到可访问的会话。")
        return row

    def conversation(self, resume_id=None, scope=None):
        with self._write() as db:
            if resume_id is None:
                resume_id = _id()
                created_at = _now()
                db.execute(
                    "INSERT INTO conversations(id,created_at,updated_at) VALUES(?,?,?)",
                    (resume_id, created_at, created_at),
                )
            row = dict(self._require_conversation(db, resume_id, scope))
            return {**row, "conversation_id": resume_id}

    def conversations(self, scope, cursor=None, limit=20):
        limit = _integer(limit, "每页条数", 1, 100)
        offset = self._offset(cursor)
        clause, args = _visible(scope, include_unbound=True, alias="m")
        with self._read() as db:
            rows = db.execute(
                f"""SELECT c.id,c.created_at,c.updated_at,
                  (SELECT m.text FROM conversation_messages m WHERE m.conversation_id=c.id
                       AND m.role='user' AND {clause} ORDER BY m.message_seq LIMIT 1) AS first_visible
                  FROM conversations c
                  WHERE NOT EXISTS(SELECT 1 FROM conversation_messages m WHERE m.conversation_id=c.id)
                     OR EXISTS(SELECT 1 FROM conversation_messages m WHERE m.conversation_id=c.id AND {clause})
                  ORDER BY c.updated_at DESC,c.id LIMIT ? OFFSET ?""",
                (*args, *args, limit + 1, offset),
            ).fetchall()
            items = [
                {"id": row["id"], "conversation_id": row["id"], "created_at": row["created_at"],
                 "updated_at": row["updated_at"], "title": (row["first_visible"] or "新会话")[:45]}
                for row in rows[:limit]
            ]
            return {"items": items, "next_cursor": offset + limit if len(rows) > limit else None}

    @staticmethod
    def _offset(cursor):
        if cursor is None:
            return 0
        if isinstance(cursor, str) and cursor.isascii() and cursor.isdigit() and len(cursor) <= 10:
            cursor = int(cursor)
        return _integer(cursor, "翻页游标")

    def _message(self, row):
        data = dict(row)
        diagnostics = _load(data.pop("turn_diagnostics")) or {}
        data.pop("diagnostics")
        data.update(diagnostics)
        if data["role"] == "user":
            data["turn_id"] = data["id"]
        data["request_id"] = data.pop("source_request_id") or data["request_id"]
        data["receipts"] = _load(data["receipts"])
        data["sources"] = _load(data["sources"])
        data["error"] = _load(data["error"])
        return data

    def messages(self, conversation_id, scope, before_seq=None, limit=20):
        limit = _integer(limit, "每页条数", 1, 100)
        clause, args = _visible(scope, include_unbound=True, alias="m")
        boundary = ""
        if before_seq is not None:
            boundary = "AND m.message_seq<?"
            args.append(self._offset(before_seq))
        with self._read() as db:
            self._require_conversation(db, conversation_id, scope)
            rows = db.execute(
                f"""SELECT m.*, u.request_id AS source_request_id, u.diagnostics AS turn_diagnostics,
                           (SELECT json_group_array(json(result)) FROM
                               (SELECT r.result FROM action_receipts r WHERE r.source='chat'
                                AND r.conversation_id=u.conversation_id AND r.request_id=u.request_id
                                ORDER BY r.rowid)) AS receipts
                    FROM conversation_messages m LEFT JOIN conversation_messages u
                      ON u.id=COALESCE(m.turn_id,m.id) AND u.role='user'
                      AND (m.role='assistant' OR m.status!='completed')
                    WHERE m.conversation_id=? AND {clause} {boundary}
                    ORDER BY m.message_seq DESC LIMIT ?""",
                (conversation_id, *args, limit + 1),
            ).fetchall()
            items = [self._message(row) for row in reversed(rows[:limit])]
            cursor = items[0]["message_seq"] if len(rows) > limit else None
            return {"items": items, "before_seq": cursor, "next_cursor": cursor}

    def _allocate_message_seq(self, db, conversation_id):
        return db.execute(
            """UPDATE conversations SET next_message_seq=next_message_seq+1,updated_at=? WHERE id=?
               RETURNING next_message_seq-1""",
            (_now(), conversation_id),
        ).fetchone()[0]

    def _validate_reply_notice(self, db, notice_id, conversation_id, scope, epoch):
        clause, args = _visible(scope)
        row = db.execute(
            f"""SELECT * FROM notices WHERE id=? AND conversation_id=? AND {clause} AND kind='opportunity'""",
            (notice_id, conversation_id, *args),
        ).fetchone()
        if row is None:
            raise StoreError("not_found", "未找到当前会话可回复的主动提示。")
        if row["state"] != "delivered" or (epoch is not None and row["epoch"] != str(epoch)):
            raise StoreError("context_changed", "这条主动提示已失效，请明确要修改的目标。")
        self._check_notice_plan(db, row)
        return row

    def begin_turn(self, conversation_id, request_id, text, scope, reply_to_notice_id=None, retry=False, *, epoch=None):
        _text(request_id, "请求 ID", 160)
        _text(text, "消息")
        with self._write() as db:
            self._require_conversation(db, conversation_id, scope)
            prepared = db.execute(
                """SELECT * FROM conversation_messages
                   WHERE conversation_id=? AND request_id=? AND role='user'""",
                (conversation_id, request_id),
            ).fetchone()
            material_scope, material_save, scope_key = _scope_tuple("save" if scope is not None else "unbound", scope)
            if prepared:
                if prepared["text"] != text or prepared["reply_to_notice_id"] != reply_to_notice_id:
                    raise StoreError("conflict", "此请求 ID 已用于不同的消息。")
                if prepared["scope_key"] != scope_key:
                    raise StoreError("context_changed", "存档范围已变化，请发送一条新消息。")
                if retry and prepared["status"] == "failed":
                    current_epoch = str(epoch) if epoch is not None else None
                    if prepared["epoch"] != current_epoch:
                        raise StoreError("context_changed", "读档代次已变化，原轮次的回执仍可查询。")
                    if reply_to_notice_id:
                        self._validate_reply_notice(db, reply_to_notice_id, conversation_id, scope, epoch)
                    db.execute(
                        """UPDATE conversation_messages SET status='pending',error=NULL,epoch=?,retry_count=retry_count+1,
                           diagnostics='{"stage":"queued"}' WHERE id=?""",
                        (str(epoch) if epoch is not None else None, prepared["id"]),
                    )
                    return {"turn_id": prepared["id"], "status": "pending", "started": True}
                return {"turn_id": prepared["id"], "status": prepared["status"], "started": False}
            if scope is not None:
                self._require_profile(db, scope)
            if reply_to_notice_id:
                self._validate_reply_notice(db, reply_to_notice_id, conversation_id, scope, epoch)
            turn_id = _id()
            seq = self._allocate_message_seq(db, conversation_id)
            db.execute(
                """INSERT INTO conversation_messages(
                    id,conversation_id,request_id,message_seq,role,text,scope,save_profile_id,scope_key,
                    created_at,status,reply_to_notice_id,epoch,diagnostics
                   ) VALUES(?,?,?,?,'user',?,?,?,?,?,'pending',?,?,'{"stage":"queued"}')""",
                (turn_id, conversation_id, request_id, seq, text, material_scope, material_save, scope_key,
                 _now(), reply_to_notice_id, str(epoch) if epoch is not None else None),
            )
            return {"turn_id": turn_id, "status": "pending", "started": True}

    def _authorized_turn(self, db, turn_id, scope):
        clause, args = _visible(scope, include_unbound=True)
        user = db.execute(
            f"SELECT * FROM conversation_messages WHERE id=? AND role='user' AND {clause}",
            (turn_id, *args),
        ).fetchone()
        if user is None:
            raise StoreError("not_found", "未找到可访问的问答轮次。")
        return user

    def get_turn(self, turn_id, scope):
        with self._read() as db:
            row = self._authorized_turn(db, turn_id, scope)
            response = db.execute("SELECT * FROM conversation_messages WHERE turn_id=?", (turn_id,)).fetchone()
            receipts = db.execute(
                "SELECT result FROM action_receipts WHERE source_message_id=? ORDER BY rowid", (turn_id,)
            )
            return {
                "turn_id": turn_id, "conversation_id": row["conversation_id"], "request_id": row["request_id"],
                "text": row["text"], "status": row["status"], "reply": response["text"] if response else None,
                "sources": _load(response["sources"]) if response else None, "error": _load(row["error"]),
                "receipts": [_load(receipt["result"]) for receipt in receipts],
                "reply_to_notice_id": row["reply_to_notice_id"], "epoch": row["epoch"],
                **(_load(row["diagnostics"]) or {}),
            }

    def set_turn_diagnostics(self, turn_id, diagnostics):
        with self._write() as db:
            db.execute(
                """UPDATE conversation_messages SET diagnostics=?
                   WHERE id=? AND role='user' AND status IN ('pending','running')""",
                (_json(diagnostics), turn_id),
            )

    def finish_turn(self, turn_id, status, reply=None, sources=None, error=None):
        if status not in {"running", "completed", "failed", "superseded"}:
            raise StoreError("invalid_input", "问答轮次状态无效。")
        with self._write() as db:
            user = db.execute("SELECT * FROM conversation_messages WHERE id=? AND role='user'", (turn_id,)).fetchone()
            if user is None:
                raise StoreError("not_found", "未找到问答轮次。")
            if user["status"] not in {"pending", "running"}:
                return False
            if status == "completed":
                _text(reply, "答复", 60000)
                seq = self._allocate_message_seq(db, user["conversation_id"])
                db.execute(
                    """INSERT INTO conversation_messages(
                       id,conversation_id,message_seq,role,text,scope,save_profile_id,scope_key,created_at,status,
                       turn_id,epoch,sources
                       ) VALUES(?,?,?,'assistant',?,?,?,?,?,'completed',?,?,?)""",
                    (_id(), user["conversation_id"], seq, reply, user["scope"], user["save_profile_id"], user["scope_key"],
                     _now(), turn_id, user["epoch"], _json(sources) if sources is not None else None),
                )
            db.execute(
                "UPDATE conversation_messages SET status=?,error=? WHERE id=?",
                (status, _json(error) if error is not None else None, turn_id),
            )
            return True

    def recover_turns(self):
        with self._write() as db:
            return db.execute(
                """UPDATE conversation_messages SET status='failed',error=?
                   WHERE role='user' AND status IN ('pending','running')""",
                (_json({"code": "interrupted", "message": "服务已重启，可以重试此条消息。", "retryable": True}),),
            ).rowcount

    def _plan_row(self, db, plan_id, scope):
        clause, args = _visible(scope)
        row = db.execute(f"SELECT * FROM plans WHERE id=? AND {clause}", (plan_id, *args)).fetchone()
        if row is None:
            raise StoreError("not_found", "未找到当前范围内的计划。")
        return row

    def _plan(self, db, row):
        data = dict(row)
        data["constraints"] = _load(data.pop("constraints_value"))
        data["trigger"] = _load(data["trigger"])
        data["expires"] = _load(data["expires"])
        data["tag_codes"] = [
            tag["tag_code"] for tag in db.execute(
                "SELECT tag_code FROM plan_tags WHERE plan_id=? ORDER BY tag_code", (row["id"],)
            )
        ]
        return data

    def get_plan(self, plan_id, scope, expected_version=None):
        with self._read() as db:
            row = self._plan_row(db, plan_id, scope)
            if expected_version is not None and row["version"] != expected_version:
                raise StoreError("conflict", "计划已更新，请刷新后重试。")
            return self._plan(db, row)

    @staticmethod
    def _tags(values, selection=True):
        if values is None:
            return []
        if not isinstance(values, (list, tuple)) or len(values) > 30:
            raise StoreError("invalid_input", "标签必须是标签列表。")
        if any(not isinstance(tag, str) or tag not in TAGS for tag in values):
            raise StoreError("invalid_input", "包含未知标签。")
        result = list(dict.fromkeys(values))
        if selection and "other" in result and len(result) != 1:
            raise StoreError("invalid_input", "「其他」只能单独选用。")
        return result

    def search_plans(self, scope, kind="all", states=None, keywords=None, tag_codes=None, exact_ref=None,
                     cursor=None, limit=5):
        accepted_kinds = ("goal", "reminder") if kind == "all" else (kind,)
        if any(value not in STATES for value in accepted_kinds):
            raise StoreError("invalid_input", "计划种类无效。")
        if isinstance(states, str):
            states = [states]
        if states is not None and (
            not isinstance(states, (tuple, list, set))
            or any(state not in set().union(*(STATES[value] for value in accepted_kinds)) for state in states)
        ):
            raise StoreError("invalid_input", "计划状态与所选种类不匹配。")
        filters, params = [], []
        for accepted in accepted_kinds:
            accepted_states = sorted(STATES[accepted].intersection(states)) if states is not None else [
                DEFAULT_PLAN_STATE[accepted]
            ]
            if accepted_states:
                filters.append(f"(kind=? AND state IN ({','.join('?' for _ in accepted_states)}))")
                params.extend((accepted, *accepted_states))
        offset = self._offset(cursor)
        limit = _integer(limit, "每页条数", 1, 20)
        if not filters:
            return {"items": [], "next_cursor": None}
        words = _terms(keywords)
        tags = set(self._tags(tag_codes, selection=False))
        clause, scoped = _visible(scope)
        exact = "AND id=?" if exact_ref is not None else ""
        with self._read() as db:
            rows = db.execute(
                f"SELECT * FROM plans WHERE {clause} AND ({' OR '.join(filters)}) {exact}",
                (*scoped, *params, *((exact_ref,) if exact_ref is not None else ())),
            )
            ranked = []
            for row in rows:
                data = self._plan(db, row)
                title, body = row["title"].casefold(), row["original_text"].casefold()
                title_matches = [word for word in words if word in title]
                text_matches = [word for word in words if word in body and word not in title_matches]
                tag_matches = sorted(tags.intersection(data["tag_codes"]))
                if exact_ref is None and (words or tags) and not (title_matches or text_matches or tag_matches):
                    continue
                data["matches"] = {"keywords": title_matches + text_matches, "tag_codes": tag_matches,
                                   "exact_ref": exact_ref is not None}
                rank = (-len(title_matches), -len(text_matches), -len(tag_matches), row["id"])
                ranked.append((rank, data))
            ranked.sort(key=lambda item: item[0])
            items = [data for _, data in ranked[offset:offset + limit]]
            return {"items": items, "next_cursor": offset + limit if len(ranked) > offset + limit else None}

    def _validate_game_day(self, day):
        if not isinstance(day, Mapping):
            raise StoreError("invalid_input", "需要明确的游戏日期。")
        if day.get("season") not in {"spring", "summer", "fall", "winter"}:
            raise StoreError("invalid_input", "游戏季节无效。")
        return {
            "year": _integer(day.get("year"), "游戏年份", 1),
            "season": day["season"],
            "day": _integer(day.get("day"), "游戏日期", 1, 28),
        }

    def _normalize_trigger(self, trigger, scope):
        if not isinstance(trigger, Mapping):
            raise StoreError("clarification_required", "请明确提醒时间或条件。")
        kind = trigger.get("kind")
        if kind == "wall_at":
            zone = _text(trigger.get("timezone"), "时区", 100)
            try:
                ZoneInfo(zone)
            except (ValueError, ZoneInfoNotFoundError) as error:
                raise StoreError("invalid_input", "提醒时区无效。") from error
            return {"kind": kind, "due_at_utc": _utc(trigger.get("due_at_utc")).replace(".000000Z", "Z"),
                    "timezone": zone}
        if kind not in {"game_day", "game_at", "money_ge"}:
            raise StoreError("invalid_input", "首版暂不支持该提醒条件。")
        if scope != "save":
            raise StoreError("clarification_required", "游戏时间或条件提醒需要绑定存档。")
        if kind == "money_ge":
            return {"kind": kind, "min_gold": _integer(trigger.get("min_gold"), "余额阈值")}
        result = {"kind": kind, **self._validate_game_day(trigger)}
        if kind == "game_at":
            time = _integer(trigger.get("time_hhmm"), "游戏时刻", 600, 2600)
            if time % 100 > 59:
                raise StoreError("invalid_input", "游戏时刻的分钟无效。")
            result["time_hhmm"] = time
        return result

    def _normalize_expires(self, expires, scope, trigger):
        if expires is None:
            return None
        if not isinstance(expires, Mapping):
            raise StoreError("invalid_input", "提醒截止条件无效。")
        if set(expires) == {"expires_at_utc"}:
            until = _utc(expires["expires_at_utc"])
            if trigger["kind"] == "wall_at" and until <= _utc(trigger["due_at_utc"]):
                raise StoreError("invalid_input", "提醒的截止时间必须晚于通知时间。")
            return {"expires_at_utc": until.replace(".000000Z", "Z")}
        if set(expires) == {"game_day"} and scope == "save":
            return {"game_day": self._validate_game_day(expires["game_day"])}
        raise StoreError("invalid_input", "提醒截止条件与记录范围不匹配。")

    @staticmethod
    def _constraints(value):
        if value is None:
            return None
        if not isinstance(value, Mapping) or set(value) - {"reserve_gold"}:
            raise StoreError("invalid_input", "目标预算约束无效。")
        amount = value.get("reserve_gold")
        return {"reserve_gold": _integer(amount, "要保留的金币")} if amount is not None else None

    def _chosen_scope(self, db, requested, scope):
        if requested not in {"global", "save"}:
            raise StoreError("clarification_required", "请确认这是全局计划还是当前存档的计划。")
        keys = _scope_tuple(requested, scope)
        if requested == "save":
            self._require_profile(db, scope)
        return keys

    def _evidence_user(self, db, command, scope, turn_id):
        turn = self._authorized_turn(db, turn_id, scope)
        if turn["status"] not in {"running", "pending"}:
            raise StoreError("context_changed", "问答轮次已经结束，不能再修改记录。")
        evidence = command.get("evidence")
        quote = evidence.get("quote") if isinstance(evidence, Mapping) else None
        if not isinstance(quote, str) or not quote.strip() or quote not in turn["text"]:
            raise StoreError("clarification_required", "请用这次消息里的明确原话确认变更。")
        return turn, quote

    def _action(self, db, command, scope, turn_id, request_id, domain):
        fields = {name: value for name, value in command.items() if name != "evidence"}
        if isinstance(fields.get("tag_codes"), list):
            fields["tag_codes"] = sorted(set(fields["tag_codes"]))
        if fields.get("op") == "create":
            fields = {name: value for name, value in fields.items() if value is not None}
        canonical = _json({"domain": domain, "scope": scope, "command": fields})
        if turn_id:
            turn, quote = self._evidence_user(db, command, scope, turn_id)
            key = sha256(canonical.encode()).hexdigest()
            action = ("chat", turn["conversation_id"], turn_id, turn["request_id"], key, canonical, quote)
            previous = db.execute(
                """SELECT * FROM action_receipts WHERE source='chat' AND conversation_id=? AND request_id=?
                   AND action_key=?""", (turn["conversation_id"], turn["request_id"], key)
            ).fetchone()
            if not previous and turn["retry_count"] and domain == "plan" and fields.get("op") == "create":
                previous = self._matching_create(db, turn, scope, fields)
        else:
            request_id = _text(request_id, "请求 ID", 160) if request_id is not None else _id()
            key = sha256(canonical.encode()).hexdigest()
            action = ("ui", None, None, request_id, key, canonical, None)
            previous = db.execute(
                "SELECT * FROM action_receipts WHERE source='ui' AND request_id=?", (request_id,)
            ).fetchone()
            if previous and previous["request_body"] != canonical:
                raise StoreError("conflict", "请求 ID 已用于不同的界面操作。")
        if turn_id and not previous and domain == "plan" and turn["reply_to_notice_id"]:
            notice = self._validate_reply_notice(
                db, turn["reply_to_notice_id"], turn["conversation_id"], scope, turn["epoch"]
            )
            target = command.get("plan_id")
            if target and target != notice["plan_id"]:
                other = self._plan_row(db, target, scope)
                if other["title"] not in quote:
                    raise StoreError("clarification_required", "这条回复指向刚显示的目标，请明确你要修改哪一条。")
        return action, _load(previous["result"]) if previous else None

    @staticmethod
    def _matching_create(db, turn, scope, fields):
        def intent(body):
            return {name: value for name, value in body.items() if name not in {"title", "tag_codes"}}

        for row in db.execute(
            "SELECT * FROM action_receipts WHERE source='chat' AND conversation_id=? AND request_id=? ORDER BY created_at,id",
            (turn["conversation_id"], turn["request_id"]),
        ):
            prior = _load(row["request_body"])
            if prior["domain"] != "plan" or prior["scope"] != scope:
                continue
            prior_intent = intent(prior["command"])
            # Older chat clients supplied original_text separately from the verified quote.
            if fields.get("original_text") and _load(row["result"]).get("evidence_quote") == fields["original_text"]:
                prior_intent["original_text"] = fields["original_text"]
            if prior_intent != intent(fields):
                continue
            old_title = prior["command"].get("title") or ""
            new_title = fields.get("title") or ""
            original = fields.get("original_text") or ""
            # Two separately named targets in the original speech can share an evidence quote.
            separate = (old_title and new_title and old_title in original and new_title in original
                        and old_title not in new_title and new_title not in old_title)
            if separate:
                continue
            if old_title and new_title and (old_title in new_title or new_title in old_title):
                return row
            raise StoreError("clarification_required", "这个请求已有相近的提交记录，请确认是否是另一条新计划。")
        return None

    def _record_receipt(self, db, action, result):
        source, conversation_id, turn_id, request_id, key, canonical, quote = action
        receipt_id = _id()
        result = {**result, "receipt_id": receipt_id}
        if quote is not None:
            result["evidence_quote"] = quote
        db.execute(
            """INSERT INTO action_receipts(
                id,source,conversation_id,source_message_id,request_id,action_key,request_body,
                object_id,object_version,result,created_at
               ) VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (receipt_id, source, conversation_id, turn_id, request_id, key, canonical, result["id"],
             result["version"], _json(result), _now()),
        )
        return result

    def _edit_tags(self, db, plan_id, version, values, provided, text_changed, source):
        rows = db.execute("SELECT tag_code,source FROM plan_tags WHERE plan_id=?", (plan_id,)).fetchall()
        existing = {row["tag_code"]: row["source"] for row in rows}
        if not provided and not text_changed and existing:
            db.execute("UPDATE plan_tags SET plan_version=? WHERE plan_id=?", (version, plan_id))
            return
        proposed = self._tags(values)
        if provided and source == "ui":
            result = {tag: "user" for tag in proposed}
        else:
            result = {tag: origin for tag, origin in existing.items() if origin == "user"}
            if result.get("other") == "user":
                result = {"other": "user"}
            else:
                for tag in proposed:
                    if tag != "other" or not result:
                        result.setdefault(tag, "default" if tag == "other" else "ai")
        result = result or {"other": "default"}
        db.execute("DELETE FROM plan_tags WHERE plan_id=?", (plan_id,))
        db.executemany(
            "INSERT INTO plan_tags(plan_id,tag_code,source,plan_version,updated_at) VALUES(?,?,?,?,?)",
            ((plan_id, tag, origin, version, _now()) for tag, origin in result.items()),
        )

    def _check_goal(self, db, goal_id, scope_key):
        if goal_id is None:
            return
        if not isinstance(goal_id, str) or not db.execute(
            "SELECT 1 FROM plans WHERE id=? AND scope_key=? AND kind='goal' AND state IN ('active','paused')",
            (goal_id, scope_key),
        ).fetchone():
            raise StoreError("not_found", "未找到同范围内可关联的目标。")

    def _record_plan_history(self, db, plan_row, op, from_state, to_state, *,
                             game_clock=None, load_epoch=None, timeline_bound=False,
                             snapshot_payload=None, source_utterance=None, created_at=None):
        day_idx, hhmm = _clock_coords(game_clock)
        epoch_str = str(load_epoch) if load_epoch is not None else None
        save_id = plan_row["save_profile_id"]
        if save_id and (day_idx is None or epoch_str is None):
            prof = db.execute(
                "SELECT last_epoch,last_game_date_index,last_game_time_hhmm FROM save_profiles WHERE id=?",
                (save_id,),
            ).fetchone()
            if prof:
                if day_idx is None:
                    day_idx, hhmm = prof["last_game_date_index"], prof["last_game_time_hhmm"]
                if epoch_str is None:
                    epoch_str = prof["last_epoch"]
        db.execute(
            """INSERT INTO plan_state_history(
                id,plan_id,save_profile_id,op,from_state,to_state,
                game_date_index,game_time_hhmm,load_epoch,timeline_bound,
                needs_recheck,rolled_back,snapshot_payload,source_utterance,created_at
               ) VALUES(?,?,?,?,?,?,?,?,?,?,0,0,?,?,?)""",
            (_id(), plan_row["id"], save_id, op, from_state, to_state,
             day_idx, hhmm, epoch_str, 1 if timeline_bound else 0,
             _json(snapshot_payload) if snapshot_payload is not None else None,
             source_utterance[:2000] if isinstance(source_utterance, str) and source_utterance.strip() else None,
             created_at or _now()),
        )

    def _change_plan_row(self, db, command, auth_scope, action, *,
                         game_clock=None, load_epoch=None, source_utterance=None):
        source, _, turn_id, _, _, _, quote = action
        utterance = source_utterance if source_utterance is not None else quote
        op = command["op"]
        now = _now()
        if op == "create":
            kind = command.get("kind")
            if kind not in STATES:
                raise StoreError("invalid_input", "计划种类无效。")
            scope, save_id, scope_key = self._chosen_scope(db, command.get("scope"), auth_scope)
            title = _text(command.get("title"), "计划标题", 160)
            original = _text(command.get("original_text"), "计划内容", 2000)
            goal_id = command.get("goal_id")
            trigger = self._normalize_trigger(command.get("trigger"), scope) if kind == "reminder" else None
            expires = self._normalize_expires(command.get("expires"), scope, trigger) if trigger else None
            constraints = self._constraints(command.get("constraints")) if kind == "goal" else None
            forbidden = {"trigger", "expires", "goal_id"} if kind == "goal" else {"constraints"}
            if any(command.get(key) is not None for key in forbidden):
                raise StoreError("invalid_input", "该计划种类不接受指定字段。")
            self._check_goal(db, goal_id, scope_key)
            plan_id = _id()
            db.execute(
                """INSERT INTO plans(
                      id,kind,scope,save_profile_id,scope_key,title,original_text,state,version,source,
                      source_message_id,evidence_quote,constraints_value,trigger,expires,due_at_utc,
                      goal_id,created_at,updated_at
                   ) VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?)""",
                (plan_id, kind, scope, save_id, scope_key, title, original, DEFAULT_PLAN_STATE[kind], source,
                 turn_id, quote, _json(constraints) if constraints else None, _json(trigger) if trigger else None,
                 _json(expires) if expires else None, _utc(trigger["due_at_utc"]) if trigger and kind == "reminder"
                 and trigger["kind"] == "wall_at" else None, goal_id, now, now),
            )
            self._edit_tags(db, plan_id, 1, command.get("tag_codes"), "tag_codes" in command, True, source)
            created_row = db.execute("SELECT * FROM plans WHERE id=?", (plan_id,)).fetchone()
            is_timeline = scope == "save" and (kind == "goal" or (trigger and trigger.get("kind") != "wall_at"))
            self._record_plan_history(
                db, created_row, "create", None, DEFAULT_PLAN_STATE[kind],
                game_clock=game_clock, load_epoch=load_epoch, timeline_bound=bool(is_timeline),
                source_utterance=utterance, created_at=now,
            )
            return plan_id

        row = self._plan_row(db, command.get("plan_id"), auth_scope)
        previous = _integer(command.get("expected_version"), "版本", 1)
        if row["version"] != previous:
            raise StoreError("conflict", "计划版本已更新，请刷新后重试。")
        if row["state"] in TERMINAL_STATES:
            raise StoreError("conflict", "计划已结束，无法再修改。")
        plan_id, kind, scope_key = row["id"], row["kind"], row["scope_key"]
        version = previous + 1
        editable = {"title", "original_text", "tag_codes", "constraints"} if kind == "goal" else {
            "title", "original_text", "tag_codes", "trigger", "expires", "goal_id"
        }
        fields = set(command) - {"op", "plan_id", "expected_version", "evidence"}
        if fields - editable or (op != "edit" and fields):
            raise StoreError("invalid_input", "该操作包含不可修改的字段。")
        prev_state = row["state"]
        state = prev_state
        prev_snapshot = None
        if op == "edit":
            if not fields:
                raise StoreError("invalid_input", "请提供要修改的计划内容。")
            prev_snapshot = {
                "title": row["title"], "original_text": row["original_text"],
                "constraints": _load(row["constraints_value"]),
                "trigger": _load(row["trigger"]), "expires": _load(row["expires"]),
                "goal_id": row["goal_id"],
            }
            title = _text(command.get("title", row["title"]), "计划标题", 160)
            original = _text(command.get("original_text", row["original_text"]), "计划内容", 2000)
            trigger = _load(row["trigger"])
            expires = _load(row["expires"])
            if "trigger" in fields:
                trigger = self._normalize_trigger(command["trigger"], row["scope"])
            if trigger is not None:
                expires = self._normalize_expires(command.get("expires", expires), row["scope"], trigger)
            constraints = self._constraints(command.get("constraints", _load(row["constraints_value"])))
            goal_id = command.get("goal_id", row["goal_id"])
            if "goal_id" in fields:
                self._check_goal(db, goal_id, scope_key)
            db.execute(
                """UPDATE plans SET title=?,original_text=?,version=?,constraints_value=?,trigger=?,expires=?,
                        due_at_utc=?,goal_id=?,needs_recheck=0,updated_at=? WHERE id=?""",
                (title, original, version, _json(constraints) if constraints else None,
                 _json(trigger) if trigger else None, _json(expires) if expires else None,
                 _utc(trigger["due_at_utc"]) if trigger and trigger["kind"] == "wall_at" else None,
                 goal_id, now, plan_id),
            )
        else:
            transitions = {
                "pause": ({"active", "pending"}, "paused"),
                "resume": ({"paused"}, DEFAULT_PLAN_STATE[kind]),
                "complete": ({"active", "paused"} if kind == "goal" else set(), "completed"),
                "cancel": ({"active", "pending", "paused"}, "cancelled"),
            }
            allowed, target = transitions[op]
            if state not in allowed:
                raise StoreError("conflict", "当前状态不支持这个操作。")
            state = target
            db.execute("UPDATE plans SET state=?,version=?,needs_recheck=0,updated_at=? WHERE id=?",
                       (state, version, now, plan_id))

        self._edit_tags(db, plan_id, version, command.get("tag_codes"), "tag_codes" in fields,
                        "original_text" in fields, source)
        self._invalidate_plan_notices(db, plan_id, include_dependents=kind == "goal")
        trig_obj = _load(row["trigger"])
        is_timeline = row["scope"] == "save" and (kind == "goal" or (trig_obj and trig_obj.get("kind") != "wall_at"))
        self._record_plan_history(
            db, row, op, prev_state, state,
            game_clock=game_clock, load_epoch=load_epoch, timeline_bound=bool(is_timeline),
            snapshot_payload=prev_snapshot, source_utterance=utterance, created_at=now,
        )
        if kind == "goal" and state in {"cancelled", "completed"}:
            dependents = db.execute(
                "SELECT * FROM plans WHERE goal_id=? AND state IN ('pending','paused')", (plan_id,)
            ).fetchall()
            for dependent in dependents:
                db.execute("UPDATE plans SET state='cancelled',version=version+1,updated_at=? WHERE id=?",
                           (now, dependent["id"]))
                self._edit_tags(db, dependent["id"], dependent["version"] + 1, None, False, False, source)
                dep_trig = _load(dependent["trigger"])
                dep_tl = dependent["scope"] == "save" and dep_trig and dep_trig.get("kind") != "wall_at"
                self._record_plan_history(
                    db, dependent, "cancel", dependent["state"], "cancelled",
                    game_clock=game_clock, load_epoch=load_epoch, timeline_bound=bool(dep_tl),
                    source_utterance=utterance, created_at=now,
                )
        return plan_id

    def change_plan(self, command, scope, *, turn_id=None, request_id=None,
                    game_clock=None, load_epoch=None, source_utterance=None):
        if not isinstance(command, Mapping) or command.get("op") not in {
            "create", "edit", "pause", "resume", "complete", "cancel"
        }:
            raise StoreError("invalid_input", "计划操作无效。")
        if command["op"] == "create" and set(command) - {
            "op", "kind", "title", "original_text", "scope", "tag_codes", "constraints",
            "trigger", "expires", "goal_id", "evidence",
        }:
            raise StoreError("invalid_input", "创建计划时包含无法识别的字段。")
        with self._action_write("plan", turn_id) as db:
            action, previous = self._action(db, command, scope, turn_id, request_id, "plan")
            if previous is not None:
                return previous
            plan_id = self._change_plan_row(
                db, command, scope, action,
                game_clock=game_clock, load_epoch=load_epoch, source_utterance=source_utterance,
            )
            row = self._plan_row(db, plan_id, scope)
            return self._record_receipt(db, action, {**self._plan(db, row), "plan_id": plan_id})

    def _pref(self, row):
        data = dict(row)
        data["value"] = _load(data["value"])
        return data

    def preferences(self, scope):
        clause, args = _visible(scope)
        with self._read() as db:
            rows = db.execute(f"""SELECT * FROM preferences WHERE state='active' AND {clause}
                                 ORDER BY key,scope='save' DESC,id""", args)
            result = []
            seen = set()
            for row in rows:
                pref = self._pref(row)
                pref["effective"] = row["key"] not in seen
                seen.add(row["key"])
                result.append(pref)
            return {"items": result}

    def change_preference(self, command, scope, *, turn_id=None, request_id=None):
        if not isinstance(command, Mapping) or command.get("op") not in {"set", "revoke"}:
            raise StoreError("invalid_input", "偏好操作无效。")
        preference_id = command.get("preference_id") or command.get("id")
        clause, args = _visible(scope)
        with self._action_write("preference", turn_id) as db:
            action, previous = self._action(db, command, scope, turn_id, request_id, "preference")
            if previous is not None:
                return previous
            op = command["op"]
            now = _now()
            if op == "set":
                key = _text(command.get("key"), "偏好类别", 100)
                if "value" not in command or command["value"] is None:
                    raise StoreError("invalid_input", "请明确要记住的偏好。")
                value = _json(command["value"])
                pref_scope, save_id, scope_key = self._chosen_scope(db, command.get("scope"), scope)
                old = db.execute(
                    "SELECT * FROM preferences WHERE scope_key=? AND key=? AND state='active'", (scope_key, key)
                ).fetchone()
            else:
                if preference_id is None:
                    raise StoreError("invalid_input", "请指定要撤销的偏好。")
                old = db.execute(f"SELECT * FROM preferences WHERE id=? AND {clause}", (preference_id, *args)).fetchone()
                if old is None:
                    raise StoreError("not_found", "未找到当前范围内的偏好。")
            if old:
                if preference_id is not None and preference_id != old["id"]:
                    raise StoreError("conflict", "偏好记录已变化，请刷新后重试。")
                if op == "set" and old["value"] == value and command.get("expected_version") is None:
                    return self._record_receipt(db, action, {**self._pref(old), "preference_id": old["id"]})
                version = _integer(command.get("expected_version"), "版本", 1)
                if old["version"] != version or old["state"] != "active":
                    raise StoreError("conflict", "偏好已调整，请刷新后重试。")
                db.execute(
                    "UPDATE preferences SET state='revoked',version=version+1,updated_at=? WHERE id=?",
                    (now, old["id"]),
                )
            elif preference_id is not None or command.get("expected_version") not in {None, 0}:
                raise StoreError("conflict", "此前的偏好已失效。")
            if op == "set":
                preference_id = _id()
                db.execute(
                    """INSERT INTO preferences(
                          id,scope,save_profile_id,scope_key,key,value,state,source_message_id,evidence_quote,version,updated_at
                       ) VALUES(?,?,?,?,?,?,'active',?,?,?,?)""",
                    (preference_id, pref_scope, save_id, scope_key, key, value, turn_id, action[-1],
                     old["version"] + 1 if old else 1, now),
                )
            result = db.execute("SELECT * FROM preferences WHERE id=?", (preference_id,)).fetchone()
            return self._record_receipt(db, action, {**self._pref(result), "preference_id": preference_id})

    def history_search(self, scope, query=None, message_ref=None, conversation_ref=None, cursor=None,
                       limit=5, start=None, end=None, conversation_id=None):
        if not query and not message_ref:
            raise StoreError("invalid_input", "请提供检索词或消息记录。")
        limit = _integer(limit, "每页条数", 1, 10)
        offset = self._offset(cursor)
        clause, params = _visible(scope)
        if scope is None and conversation_id is not None:
            clause = f"({clause} OR (scope_key='unbound' AND conversation_id=?))"
            params.append(conversation_id)
        filters = [clause]
        for column, value in (("id", message_ref), ("conversation_id", conversation_ref)):
            if value is not None:
                filters.append(column + "=?")
                params.append(value)
        for operator, value in ((">=", start), ("<=", end)):
            if value is not None:
                filters.append("created_at" + operator + "?")
                params.append(_utc(value))
        if start is not None and end is not None and _utc(start) > _utc(end):
            raise StoreError("invalid_input", "起始时间晚于截止时间。")
        words = _terms(query)
        if not words and message_ref is None:
            raise StoreError("invalid_input", "请提供明确的检索词。")
        with self._read() as db:
            rows = db.execute(
                f"""SELECT id,conversation_id,message_seq,role,text,scope,save_profile_id,created_at
                    FROM conversation_messages WHERE {' AND '.join(filters)}
                    ORDER BY created_at DESC,message_seq DESC,id""", params,
            )
            matches = []
            for row in rows:
                raw = row["text"]
                matches_for_row = [word for word in words if word in raw.casefold()]
                if words and not matches_for_row and not message_ref:
                    continue
                result = dict(row)
                if not message_ref and len(raw) > 360:
                    start_at = max(0, raw.casefold().find(matches_for_row[0]) - 80) if matches_for_row else 0
                    result["text"] = raw[start_at:start_at + 360]
                else:
                    result["text"] = raw[:2000]
                result["message_ref"] = row["id"]
                result["matches"] = matches_for_row
                matches.append((len(matches_for_row), result))
            matches.sort(key=lambda item: item[0], reverse=True)
            return {"items": [item for _, item in matches[offset:offset + limit]],
                    "next_cursor": offset + limit if len(matches) > offset + limit else None}

    def context(self, conversation_id, scope, limit=6, turn_id=None, epoch=None):
        limit = _integer(limit, "近期对话轮数", 1, 6)
        clause, scoped = _visible(scope, include_unbound=True)
        with self._read() as db:
            self._require_conversation(db, conversation_id, scope)
            current = self._authorized_turn(db, turn_id, scope) if turn_id else None
            if current is not None and current["conversation_id"] != conversation_id:
                raise StoreError("not_found", "该消息不属于当前会话。")
            summaries = db.execute(
                f"""SELECT * FROM conversation_summaries WHERE conversation_id=? AND {clause}
                    ORDER BY through_message_seq,scope_key""", (conversation_id, *scoped)
            ).fetchall()
            cover_by_scope = {row["scope_key"]: row["through_message_seq"] for row in summaries}
            cutoff = "AND m.message_seq<?" if current is not None else ""
            cutoff_args = (current["message_seq"],) if current is not None else ()
            visible_rows, args = _visible(scope, include_unbound=True, alias="m")
            rows = db.execute(
                f"""SELECT m.* FROM conversation_messages m WHERE m.conversation_id=? AND {visible_rows}
                    AND m.status='completed' {cutoff} ORDER BY m.message_seq DESC""",
                (conversation_id, *args, *cutoff_args),
            ).fetchall()
            kept = []
            recent_turns = 0
            for row in rows:
                if row["message_seq"] <= cover_by_scope.get(row["scope_key"], 0):
                    continue
                kept.append({"id": row["id"], "role": row["role"], "content": row["text"],
                             "message_seq": row["message_seq"]})
                if row["role"] == "user":
                    recent_turns += 1
                    if recent_turns >= limit:
                        break
                if len(kept) >= limit * 3:
                    break
            kept.reverse()
            notification = self._context_notice(db, conversation_id, scope, current, epoch)
            return {
                "messages": kept,
                "summary": "\n".join(row["summary"] for row in summaries),
                "preferences": [pref for pref in self.preferences(scope)["items"] if pref["effective"]],
                "notice_ref": notification,
                "through_message_seq": max(cover_by_scope.values(), default=0),
            }

    def _context_notice(self, db, conversation_id, scope, turn, epoch):
        if turn is None or scope is None:
            return None
        explicit = turn["reply_to_notice_id"]
        if explicit:
            try:
                row = self._validate_reply_notice(db, explicit, conversation_id, scope, epoch)
            except StoreError:
                return None
        else:
            if epoch is None:
                return None
            candidates = db.execute(
                """SELECT n.* FROM notices n JOIN conversation_messages m ON m.notice_id=n.id
                    WHERE n.conversation_id=? AND n.save_profile_id=? AND n.epoch=?
                    AND n.kind='opportunity' AND n.state='delivered' AND m.message_seq < ?
                    ORDER BY m.message_seq DESC LIMIT 1""",
                (conversation_id, scope, str(epoch), turn["message_seq"]),
            ).fetchone()
            if candidates is None:
                return None
            intervening_user = db.execute(
                """SELECT 1 FROM conversation_messages WHERE conversation_id=? AND role='user'
                   AND message_seq > (SELECT message_seq FROM conversation_messages WHERE notice_id=?)
                   AND message_seq < ? LIMIT 1""",
                (conversation_id, candidates["id"], turn["message_seq"]),
            ).fetchone()
            if intervening_user:
                return None
            try:
                self._check_notice_plan(db, candidates)
            except StoreError:
                return None
            row = candidates
        return {"notice_id": row["id"], "plan_id": row["plan_id"], "plan_version": row["plan_version"],
                "text": row["text"], "epoch": row["epoch"]}

    def summary_work(self, conversation_id, scope, keep=6, max_messages=60):
        keep = _integer(keep, "近期对话轮数", 1, 6)
        max_messages = _integer(max_messages, "摘要消息上限", 2, 200)
        scope_key = _scope_tuple("save" if scope is not None else "unbound", scope)[2]
        with self._read() as db:
            self._require_conversation(db, conversation_id, scope)
            old = db.execute(
                "SELECT * FROM conversation_summaries WHERE conversation_id=? AND scope_key=?",
                (conversation_id, scope_key),
            ).fetchone()
            original_boundary = old["through_message_seq"] if old else 0
            rows = db.execute(
                """SELECT * FROM conversation_messages
                   WHERE conversation_id=? AND scope_key=? AND status='completed' AND message_seq>?
                   ORDER BY message_seq""",
                (conversation_id, scope_key, original_boundary),
            ).fetchall()
            recent = [row["message_seq"] for row in rows if row["role"] == "user"]
            boundary = recent[-keep] if len(recent) > keep else 0
            older = [row for row in rows if row["message_seq"] < boundary][:max_messages]
            complete_through = max((row["message_seq"] for row in older if row["turn_id"] is not None), default=0)
            candidate = [
                {"id": row["id"], "role": row["role"], "content": row["text"], "message_seq": row["message_seq"]}
                for row in older if row["message_seq"] <= complete_through
            ]
            references = [row["id"] for row in candidate]
            return {
                "messages": candidate, "older": candidate, "summary": old["summary"] if old else "",
                "version": old["version"] if old else 0, "expected_version": old["version"] if old else 0,
                "through_message_seq": complete_through,
                "source_message_refs": references,
            }

    def save_summary(self, conversation_id, scope, through_message_seq, summary, source_message_refs,
                     expected_version=0):
        _text(summary, "摘要", 10000)
        _integer(through_message_seq, "摘要序号", 1)
        _integer(expected_version, "摘要版本")
        if not isinstance(source_message_refs, (list, tuple)) or not 1 <= len(source_message_refs) <= 200:
            raise StoreError("invalid_input", "摘要缺少可回查的消息。")
        refs = list(dict.fromkeys(source_message_refs))
        normalized, save_id, scope_key = _scope_tuple("save" if scope is not None else "unbound", scope)
        with self._write() as db:
            self._require_conversation(db, conversation_id, scope)
            old = db.execute(
                "SELECT * FROM conversation_summaries WHERE conversation_id=? AND scope_key=?",
                (conversation_id, scope_key),
            ).fetchone()
            version, through = (old["version"], old["through_message_seq"]) if old else (0, 0)
            if expected_version != version or through_message_seq <= through:
                raise StoreError("conflict", "摘要已更新。")
            actual = db.execute(
                f"""SELECT id,message_seq,turn_id FROM conversation_messages
                    WHERE conversation_id=? AND scope_key=? AND status='completed' AND message_seq<=?
                    AND id IN ({','.join('?' for _ in refs)})""",
                (conversation_id, scope_key, through_message_seq, *refs),
            ).fetchall()
            if len(actual) != len(refs) or not any(
                row["message_seq"] == through_message_seq and row["turn_id"] for row in actual
            ):
                raise StoreError("invalid_input", "摘要引用必须属于当前可访问范围的完整对话。")
            db.execute(
                """INSERT INTO conversation_summaries(conversation_id,scope,save_profile_id,scope_key,
                        through_message_seq,source_message_refs,summary,version,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(conversation_id,scope_key) DO UPDATE SET
                        through_message_seq=excluded.through_message_seq,source_message_refs=excluded.source_message_refs,
                        summary=excluded.summary,version=excluded.version,updated_at=excluded.updated_at""",
                (conversation_id, normalized, save_id, scope_key, through_message_seq, _json(refs),
                 summary, version + 1, _now()),
            )
            return {"version": version + 1, "through_message_seq": through_message_seq}

    def _notice_sequence(self, db):
        return db.execute("UPDATE notice_counter SET sequence=sequence+1 WHERE id=1 RETURNING sequence").fetchone()[0]

    @staticmethod
    def _notice(row):
        result = dict(row)
        result["conditions"] = _load(result["conditions"])
        result["evidence"] = _load(result["evidence"])
        return result

    def get_notice(self, notice_id):
        with self._read() as db:
            row = db.execute("SELECT * FROM notices WHERE id=?", (notice_id,)).fetchone()
            return self._notice(row) if row else None

    def notice_by_key(self, dedupe_key):
        with self._read() as db:
            row = db.execute("SELECT * FROM notices WHERE dedupe_key=?", (dedupe_key,)).fetchone()
            return self._notice(row) if row else None

    def _check_notice_plan(self, db, notice):
        plan_id = notice["plan_id"]
        if plan_id is None:
            raise StoreError("context_changed", "通知缺少有效计划。")
        row = db.execute("SELECT * FROM plans WHERE id=?", (plan_id,)).fetchone()
        expected_state = "active" if notice["kind"] == "opportunity" else "pending"
        expected_kind = "goal" if notice["kind"] == "opportunity" else "reminder"
        allowed_scopes = {notice["scope_key"]}
        if notice["kind"] == "opportunity":
            allowed_scopes.add("global")
        if (row is None or row["state"] != expected_state or row["kind"] != expected_kind
                or row["version"] != notice["plan_version"] or row["scope_key"] not in allowed_scopes):
            raise StoreError("context_changed", "通知关联的计划已修改。")
        if row["goal_id"]:
            linked = db.execute("SELECT state,version FROM plans WHERE id=?", (row["goal_id"],)).fetchone()
            if not linked or linked["state"] != "active" or linked["version"] != notice["goal_version"]:
                raise StoreError("context_changed", "通知依附的目标已修改。")
        return row

    def queue_notice(self, kind, dedupe_key, text, *, scope=None, epoch=None, plan_id=None, plan_version=None,
                     conversation_id=None, evidence=None, valid_until=None, conditions=None,
                     external_bridge: bool = False):
        if kind not in {"opportunity", "reminder"}:
            raise StoreError("invalid_input", "通知种类无效。")
        _text(text, "通知内容", 2000)
        _text(dedupe_key, "通知去重键", 450)
        if kind == "opportunity" and (scope is None or epoch is None or (not conversation_id and not external_bridge) or valid_until is None):
            raise StoreError("invalid_input", "主动机会必须有存档、语境和有效期限。")
        if valid_until is not None:
            valid_until = _utc(valid_until)
            if valid_until <= _now():
                raise StoreError("context_changed", "通知已过期。")
        if epoch is not None:
            epoch = str(epoch)
        with self._write() as db:
            old = db.execute("SELECT * FROM notices WHERE dedupe_key=?", (dedupe_key,)).fetchone()
            plan = self._plan_row(db, plan_id, scope)
            if kind == "opportunity" and scope is None:
                raise StoreError("context_changed", "主动机会缺少存档范围。")
            actual_scope, save_id, scope_key = _scope_tuple(
                "save" if kind == "opportunity" else plan["scope"],
                scope if kind == "opportunity" else plan["save_profile_id"],
            )
            if old and (old["kind"] != kind or old["plan_id"] != plan_id or old["scope_key"] != scope_key):
                raise StoreError("conflict", "通知去重键已用于其他计划。")
            if old and old["state"] == "delivered":
                return self._notice(old)
            if conversation_id:
                self._require_conversation(db, conversation_id, scope)
            if plan["goal_id"]:
                linked = db.execute("SELECT version FROM plans WHERE id=?", (plan["goal_id"],)).fetchone()
                goal_version = linked["version"] if linked else None
            else:
                goal_version = None
            candidate = {
                "kind": kind, "plan_id": plan_id, "plan_version": plan_version, "scope_key": scope_key,
                "goal_version": goal_version,
            }
            self._check_notice_plan(db, candidate)
            if (old and old["state"] == "queued" and old["plan_version"] == plan_version
                    and old["goal_version"] == goal_version and old["epoch"] == epoch
                    and old["conversation_id"] == conversation_id):
                return self._notice(old)
            notice_id = old["id"] if old else _id()
            attempt = old["attempt_version"] + 1 if old else 1
            seq = self._notice_sequence(db)
            now = _now()
            db.execute(
                """INSERT INTO notices(
                     id,kind,state,dedupe_key,attempt_version,change_seq,scope,save_profile_id,scope_key,
                     epoch,plan_id,plan_version,goal_version,conversation_id,evidence,conditions,text,valid_until,
                     created_at,updated_at
                   ) VALUES(?,?,'queued',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(dedupe_key) DO UPDATE SET state='queued',attempt_version=excluded.attempt_version,
                     change_seq=excluded.change_seq,epoch=excluded.epoch,plan_version=excluded.plan_version,
                     goal_version=excluded.goal_version,conversation_id=excluded.conversation_id,
                     evidence=excluded.evidence,conditions=excluded.conditions,text=excluded.text,
                     valid_until=excluded.valid_until,updated_at=excluded.updated_at""",
                (notice_id, kind, dedupe_key, attempt, seq, actual_scope, save_id, scope_key,
                 epoch, plan_id, plan_version, goal_version, conversation_id,
                 _json(evidence) if evidence is not None else None,
                 _json(conditions) if conditions is not None else None, text, valid_until, now, now),
            )
            return self._notice(db.execute("SELECT * FROM notices WHERE id=?", (notice_id,)).fetchone())

    @staticmethod
    def _notice_visibility(scope, alias=""):
        clause, params = _visible(scope, alias=alias)
        if scope is None:
            prefix = alias + "." if alias else ""
            clause = (
                f"({clause} OR ({prefix}kind='reminder' AND {prefix}epoch IS NULL"
                f" AND EXISTS(SELECT 1 FROM plans p WHERE p.id={prefix}plan_id AND p.due_at_utc IS NOT NULL)))"
            )
        return clause, params

    def events(self, scope, cursor=0, limit=20, conversation_id=None):
        start = self._offset(cursor)
        limit = _integer(limit, "每页条数", 1, 100)
        clause, params = self._notice_visibility(scope, "n")
        with self._read() as db:
            rows = db.execute(
                f"""SELECT n.* FROM notices n WHERE n.change_seq>? AND {clause}
                     AND (n.kind='reminder' OR n.conversation_id=?)
                     AND (n.state!='queued' OR n.valid_until IS NULL OR n.valid_until>?)
                    ORDER BY n.change_seq LIMIT ?""",
                (start, *params, conversation_id, _now(), limit),
            ).fetchall()
            items = [self._notice(row) for row in rows]
            return {"items": items, "next_cursor": items[-1]["change_seq"] if items else start}

    def open_notices(self, kind=None):
        with self._read() as db:
            sql = "SELECT * FROM notices WHERE state='queued'"
            if kind is None:
                rows = db.execute(sql + " ORDER BY change_seq")
            else:
                rows = db.execute(sql + " AND kind=? ORDER BY change_seq", (kind,))
            return [self._notice(row) for row in rows]

    def _revoke_notice_row(self, db, row, state):
        db.execute(
            """UPDATE notices SET state=?,attempt_version=attempt_version+1,change_seq=?,updated_at=?
               WHERE id=? AND state='queued'""",
            (state, self._notice_sequence(db), _now(), row["id"]),
        )

    def revoke_notice(self, notice_id, expected_attempt=None, state="revoked"):
        if state not in {"revoked", "expired"}:
            raise StoreError("invalid_input", "通知撤回状态无效。")
        with self._write() as db:
            row = db.execute("SELECT * FROM notices WHERE id=?", (notice_id,)).fetchone()
            if (row is None or row["state"] != "queued"
                    or (expected_attempt is not None and row["attempt_version"] != expected_attempt)):
                return False
            self._revoke_notice_row(db, row, state)
            return True

    def _invalidate_plan_notices(self, db, plan_id, include_dependents=False, state="revoked"):
        query = "SELECT * FROM notices WHERE state='queued' AND "
        if include_dependents:
            query += "(plan_id=? OR plan_id IN (SELECT id FROM plans WHERE goal_id=?))"
            args = (plan_id, plan_id)
        else:
            query += "plan_id=?"
            args = (plan_id,)
        for row in db.execute(query, args).fetchall():
            self._revoke_notice_row(db, row, state)

    def pending_reminders(self, include_suspended=False):
        plan_condition = "p.state IN ('pending','paused')" if include_suspended else "p.state='pending'"
        dependency_condition = "g.state IN ('active','paused')" if include_suspended else "g.state='active'"
        with self._read() as db:
            return [self._plan(db, row) for row in db.execute(
                f"""SELECT p.* FROM plans p LEFT JOIN plans g ON p.goal_id=g.id
                    WHERE p.kind='reminder' AND {plan_condition} AND (g.id IS NULL OR {dependency_condition})
                    ORDER BY p.due_at_utc NULLS LAST,p.created_at,p.id"""
            )]

    def expire_reminder(self, plan_id, expected_version, *, game_clock=None, load_epoch=None):
        with self._write() as db:
            row = db.execute(
                "SELECT * FROM plans WHERE id=? AND version=? AND kind='reminder' AND state IN ('pending','paused')",
                (plan_id, expected_version),
            ).fetchone()
            if row is None:
                return False
            now = _now()
            db.execute("UPDATE plans SET state='expired',version=version+1,updated_at=? WHERE id=?", (now, plan_id))
            self._edit_tags(db, plan_id, row["version"] + 1, None, False, False, "ui")
            self._invalidate_plan_notices(db, plan_id, state="expired")
            trig = _load(row["trigger"])
            is_tl = row["scope"] == "save" and trig and trig.get("kind") != "wall_at"
            self._record_plan_history(
                db, row, "expire", row["state"], "expired",
                game_clock=game_clock, load_epoch=load_epoch, timeline_bound=bool(is_tl), created_at=now,
            )
            return True

    def ack_notice(self, notice_id, attempt_version, scope=None, conversation_id=None, epoch=None, *,
                   game_clock=None, external_bridge: bool = False):
        attempt_version = _integer(attempt_version, "通知版本", 1)
        clause, params = self._notice_visibility(scope, "n")
        with self._write() as db:
            notice = db.execute(
                f"SELECT n.* FROM notices n WHERE n.id=? AND {clause}", (notice_id, *params)
            ).fetchone()
            if notice is None:
                raise StoreError("not_found", "未找到可访问的通知。")
            if notice["kind"] == "opportunity" and not external_bridge and (
                not conversation_id or notice["conversation_id"] != conversation_id
            ):
                raise StoreError("context_changed", "通知不属于当前显示的会话。")
            if notice["attempt_version"] != attempt_version or notice["state"] not in {"queued", "delivered"}:
                raise StoreError("conflict", "通知已失效或已替换。")
            if notice["state"] == "delivered":
                return self._notice(notice)
            if notice["valid_until"] is not None and notice["valid_until"] <= _now():
                raise StoreError("conflict", "通知已过期。")
            if notice["epoch"] is not None and (epoch is None or notice["epoch"] != str(epoch)):
                raise StoreError("context_changed", "游戏存档状态已变化。")
            plan = self._check_notice_plan(db, notice)
            now = _now()
            db.execute(
                "UPDATE notices SET state='delivered',change_seq=?,delivered_at=?,updated_at=? WHERE id=?",
                (self._notice_sequence(db), now, now, notice_id),
            )
            if notice["kind"] == "reminder":
                db.execute("UPDATE plans SET state='delivered',version=version+1,updated_at=? WHERE id=?",
                           (now, plan["id"]))
                self._edit_tags(db, plan["id"], plan["version"] + 1, None, False, False, "ui")
                trig = _load(plan["trigger"])
                is_tl = plan["scope"] == "save" and trig and trig.get("kind") != "wall_at"
                self._record_plan_history(
                    db, plan, "deliver", plan["state"], "delivered",
                    game_clock=game_clock, load_epoch=epoch or notice["epoch"],
                    timeline_bound=bool(is_tl), created_at=now,
                )
            elif conversation_id:
                seq = self._allocate_message_seq(db, conversation_id)
                db.execute(
                    """INSERT OR IGNORE INTO conversation_messages (
                       id,conversation_id,message_seq,role,text,scope,save_profile_id,scope_key,created_at,status,
                       notice_id,epoch
                       ) VALUES(?,?,?,'assistant',?,?,?,?,?,'completed',?,?)""",
                    (_id(), conversation_id, seq, notice["text"], notice["scope"], notice["save_profile_id"],
                     notice["scope_key"], now, notice_id, notice["epoch"]),
                )
            return self._notice(db.execute("SELECT * FROM notices WHERE id=?", (notice_id,)).fetchone())

    # ── Phase 1 (DSH + MCP) extensions: save cursor, SL rollback, screenshots, companion brief ──

    def update_save_cursor(self, save_id, epoch, game_clock=None, *,
                           player_name=None, balance=None, location=None, observed_at=None):
        day_idx, hhmm = _clock_coords(game_clock)
        epoch_str = str(epoch) if epoch is not None else None
        now = _now()
        with self._write() as db:
            self._require_profile(db, save_id)
            row = db.execute("SELECT * FROM save_profiles WHERE id=?", (save_id,)).fetchone()
            prev_epoch = row["last_epoch"]
            prev_day = row["last_game_date_index"]
            prev_time = row["last_game_time_hhmm"]
            rollback = False
            if (prev_epoch is not None and epoch_str is not None and prev_epoch != epoch_str
                    and prev_day is not None and day_idx is not None):
                if day_idx < prev_day or (day_idx == prev_day and (hhmm or 0) <= (prev_time or 0)):
                    rollback = True
            elif prev_day is not None and day_idx is not None:
                if day_idx < prev_day or (day_idx == prev_day and hhmm is not None and prev_time is not None and hhmm < prev_time):
                    rollback = True
            db.execute(
                """UPDATE save_profiles SET
                     last_epoch = COALESCE(?, last_epoch),
                     last_game_date_index = COALESCE(?, last_game_date_index),
                     last_game_time_hhmm = COALESCE(?, last_game_time_hhmm),
                     player_name = COALESCE(?, player_name),
                     display_name = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE display_name END,
                     last_balance = COALESCE(?, last_balance),
                     last_location = COALESCE(?, last_location),
                     last_observed_at = COALESCE(?, last_observed_at),
                     updated_at = ?
                   WHERE id = ?""",
                (epoch_str, day_idx, hhmm, player_name, player_name, player_name, player_name,
                 balance, location, observed_at, now, save_id),
            )
            return {
                "rollback_detected": rollback,
                "previous": {"epoch": prev_epoch, "game_date_index": prev_day, "game_time_hhmm": prev_time},
                "current": {"epoch": epoch_str, "game_date_index": day_idx, "game_time_hhmm": hhmm},
            }

    def rollback_save_timeline(self, save_id, current_epoch, current_clock):
        cur_day, cur_time = _clock_coords(current_clock)
        if cur_day is None:
            return {"rolled_back_reminders": [], "recheck_goals": [], "date_check_reminders": []}
        epoch_str = str(current_epoch) if current_epoch is not None else ""
        cur_time_val = cur_time if cur_time is not None else 600
        now = _now()
        rolled_back_reminders = []
        recheck_goals = []
        date_check_reminders = []
        with self._write() as db:
            self._require_profile(db, save_id)
            rows = db.execute(
                """SELECT h.*, p.kind, p.title, p.state AS current_plan_state, p.version AS current_plan_version
                   FROM plan_state_history h
                   JOIN plans p ON p.id = h.plan_id
                   WHERE h.save_profile_id = ? AND h.rolled_back = 0 AND h.timeline_bound = 1
                     AND p.scope = 'save' AND h.game_date_index IS NOT NULL
                     AND (
                         h.game_date_index > ?
                         OR (h.game_date_index = ? AND COALESCE(h.game_time_hhmm, 0) >= ? AND COALESCE(h.load_epoch, '') != ?)
                     )
                   ORDER BY h.created_at ASC, h.rowid ASC""",
                (save_id, cur_day, cur_day, cur_time_val, epoch_str),
            ).fetchall()
            if not rows:
                return {"rolled_back_reminders": [], "recheck_goals": [], "date_check_reminders": []}
            by_plan = {}
            for row in rows:
                by_plan.setdefault(row["plan_id"], []).append(row)
            for plan_id, items in by_plan.items():
                kind = items[0]["kind"]
                if kind == "reminder":
                    delivery_or_expiry = [item for item in items if item["to_state"] in {"delivered", "expired"}]
                    if delivery_or_expiry and items[0]["current_plan_state"] in {"delivered", "expired"}:
                        earliest_id = delivery_or_expiry[0]["id"]
                        prior = db.execute(
                            """SELECT to_state FROM plan_state_history
                               WHERE plan_id = ? AND rolled_back = 0 AND id != ?
                                 AND created_at <= ?
                                 AND NOT (
                                     game_date_index IS NOT NULL AND (
                                         game_date_index > ?
                                         OR (game_date_index = ? AND COALESCE(game_time_hhmm, 0) >= ? AND COALESCE(load_epoch, '') != ?)
                                     )
                                 )
                               ORDER BY created_at DESC, rowid DESC LIMIT 1""",
                            (plan_id, earliest_id, delivery_or_expiry[0]["created_at"],
                             cur_day, cur_day, cur_time_val, epoch_str),
                        ).fetchone()
                        target_state = (prior["to_state"] if prior and prior["to_state"] in {"pending", "paused"}
                                        else (delivery_or_expiry[0]["from_state"] if delivery_or_expiry[0]["from_state"] in {"pending", "paused"} else "pending"))
                        db.execute(
                            "UPDATE plans SET state=?, version=version+1, needs_recheck=0, updated_at=? WHERE id=?",
                            (target_state, now, plan_id),
                        )
                        self._edit_tags(db, plan_id, items[0]["current_plan_version"] + 1, None, False, False, "ui")
                        for item in delivery_or_expiry:
                            db.execute("UPDATE plan_state_history SET rolled_back=1 WHERE id=?", (item["id"],))
                        # Revoke any previously delivered/queued reminder notice so queue_notice can fire again.
                        db.execute(
                            """UPDATE notices SET state='revoked', attempt_version=attempt_version+1,
                                   change_seq=?, updated_at=?
                               WHERE plan_id=? AND kind='reminder' AND state IN ('delivered','queued','expired')""",
                            (self._notice_sequence(db), now, plan_id),
                        )
                        rolled_back_reminders.append({"plan_id": plan_id, "title": items[0]["title"], "restored_state": target_state})
                    cross_day_creates = [item for item in items if item["op"] == "create" and item["game_date_index"] > cur_day]
                    if cross_day_creates and items[0]["current_plan_state"] in {"pending", "paused"}:
                        db.execute("UPDATE plans SET needs_recheck=1, updated_at=? WHERE id=?", (now, plan_id))
                        date_check_reminders.append({"plan_id": plan_id, "title": items[0]["title"]})
                elif kind == "goal":
                    completed_items = [item for item in items if item["to_state"] == "completed"]
                    if completed_items and items[0]["current_plan_state"] == "completed":
                        db.execute("UPDATE plans SET needs_recheck=1, updated_at=? WHERE id=?", (now, plan_id))
                        for item in completed_items:
                            db.execute("UPDATE plan_state_history SET needs_recheck=1 WHERE id=?", (item["id"],))
                        recheck_goals.append({"plan_id": plan_id, "title": items[0]["title"]})
            return {
                "rolled_back_reminders": rolled_back_reminders,
                "recheck_goals": recheck_goals,
                "date_check_reminders": date_check_reminders,
            }

    def resolve_plan_recheck(self, plan_id, scope, action, *, game_clock=None, load_epoch=None):
        """Confirm a rollback-flagged goal ('restore' to active, or 'keep' completed)."""
        if action not in {"restore", "keep"}:
            raise StoreError("invalid_input", "确认动作必须是 restore 或 keep。")
        now = _now()
        with self._write() as db:
            row = self._plan_row(db, plan_id, scope)
            version = row["version"] + 1
            if action == "restore" and row["kind"] == "goal" and row["state"] == "completed":
                db.execute(
                    "UPDATE plans SET state='active', version=?, needs_recheck=0, updated_at=? WHERE id=?",
                    (version, now, plan_id),
                )
                self._edit_tags(db, plan_id, version, None, False, False, "ui")
                db.execute(
                    "UPDATE plan_state_history SET rolled_back=1, needs_recheck=0 WHERE plan_id=? AND needs_recheck=1",
                    (plan_id,),
                )
                self._record_plan_history(
                    db, row, "rollback_restore", "completed", "active",
                    game_clock=game_clock, load_epoch=load_epoch, timeline_bound=True, created_at=now,
                )
            else:
                db.execute("UPDATE plans SET needs_recheck=0, updated_at=? WHERE id=?", (now, plan_id))
                db.execute("UPDATE plan_state_history SET needs_recheck=0 WHERE plan_id=? AND needs_recheck=1", (plan_id,))
            return self._plan(db, self._plan_row(db, plan_id, scope))

    def save_screenshot_frame(self, save_id, file_path, frame_hash, byte_size, width, height, *,
                              load_epoch=None, game_clock=None, location=None, max_keep=30):
        day_idx, hhmm = _clock_coords(game_clock)
        now = _now()
        frame_id = _id()
        evicted_paths = []
        with self._write() as db:
            if save_id is not None:
                self._require_profile(db, save_id)
            db.execute(
                """INSERT INTO screenshot_frames(
                    id,save_profile_id,load_epoch,game_date_index,game_time_hhmm,location,
                    frame_hash,file_path,byte_size,width,height,captured_at
                   ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                (frame_id, save_id, str(load_epoch) if load_epoch is not None else None,
                 day_idx, hhmm, location, frame_hash, str(file_path), byte_size, width, height, now),
            )
            rows = db.execute(
                """SELECT id,file_path FROM screenshot_frames
                   WHERE save_profile_id IS ? ORDER BY captured_at DESC, rowid DESC""",
                (save_id,),
            ).fetchall()
            if len(rows) > max_keep:
                stale = rows[max_keep:]
                evicted_paths = [row["file_path"] for row in stale]
                db.executemany("DELETE FROM screenshot_frames WHERE id=?", ((row["id"],) for row in stale))
        return {"id": frame_id, "file_path": str(file_path), "evicted_paths": evicted_paths}

    def list_screenshots(self, save_id, limit=10):
        limit = _integer(limit, "截图数量", 1, 50)
        with self._read() as db:
            rows = db.execute(
                """SELECT * FROM screenshot_frames
                   WHERE save_profile_id IS ? ORDER BY captured_at DESC, rowid DESC LIMIT ?""",
                (save_id, limit),
            ).fetchall()
            return {"items": [dict(row) for row in rows]}

    def get_screenshot_frame(self, screenshot_id, save_id=None):
        with self._read() as db:
            if save_id is None:
                row = db.execute("SELECT * FROM screenshot_frames WHERE id=?", (screenshot_id,)).fetchone()
            else:
                row = db.execute(
                    "SELECT * FROM screenshot_frames WHERE id=? AND save_profile_id IS ?",
                    (screenshot_id, save_id),
                ).fetchone()
            return dict(row) if row else None

    def companion_brief(self, save_id=None, *, goal_limit=12, reminder_limit=8):
        goals = self.search_plans(save_id, kind="goal", states=["active", "paused"], limit=goal_limit)["items"]
        reminders = self.search_plans(save_id, kind="reminder", states=["pending", "paused"], limit=reminder_limit)["items"]
        rechecks = self.search_plans(save_id, kind="all", states=["active", "pending", "paused", "completed"], limit=20)["items"]
        recheck_items = [item for item in rechecks if item.get("needs_recheck")]
        prefs = [
            {"key": p["key"], "value": p["value"], "scope": p["scope"], "id": p["id"]}
            for p in self.preferences(save_id)["items"] if p.get("effective")
        ]
        profile = None
        if save_id:
            with self._read() as db:
                row = db.execute("SELECT * FROM save_profiles WHERE id=?", (save_id,)).fetchone()
                profile = dict(row) if row else None
        return {
            "save_profile": profile,
            "preferences": prefs,
            "goals": [
                {
                    "goal_id": g["id"], "title": g["title"], "state": g["state"], "scope": g["scope"],
                    "constraints": g["constraints"], "tag_codes": g["tag_codes"],
                    "needs_recheck": bool(g.get("needs_recheck")),
                }
                for g in goals
            ],
            "reminders": [
                {
                    "reminder_id": r["id"], "title": r["title"], "state": r["state"], "scope": r["scope"],
                    "trigger": r["trigger"], "goal_id": r["goal_id"],
                    "needs_recheck": bool(r.get("needs_recheck")),
                }
                for r in reminders
            ],
            "pending_rechecks": [
                {"plan_id": p["id"], "kind": p["kind"], "title": p["title"], "state": p["state"]}
                for p in recheck_items
            ],
        }
