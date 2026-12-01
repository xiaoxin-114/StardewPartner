from __future__ import annotations

import asyncio
import json
import logging
import re
import traceback
import unicodedata
from datetime import timedelta
from hashlib import sha256
from pathlib import Path
from time import monotonic
from uuid import UUID

from pydantic import ValidationError

from .domain import (TOOLS, CompanionChange, CreatePlan, ExistingPlanChange, InputError, PlansChange,
                     date_index, normalize_expiry, normalize_schedule, read_timestamp, timestamp,
                     tool_definitions, utc_now)
from .prompts_loader import load_prompts
from .sources import GameIdentity, SourceError
from .store import StoreError

log = logging.getLogger(__name__)
TOOLS_SCHEMA = tool_definitions()
# Pydantic locations also contain names of union branches, which are not JSON keys.
TOOL_FIELDS = set()
for definition in TOOLS_SCHEMA:
    parameters = definition["function"]["parameters"]
    for schema in (parameters, *parameters.get("$defs", {}).values()):
        TOOL_FIELDS.update(schema.get("properties", {}))
KNOWN_ERRORS = (InputError, SourceError, StoreError)


def unpack_error(error: Exception) -> dict:
    detail = {
        "code": getattr(error, "code", "internal"),
        "message": getattr(error, "message", "本机处理失败。"),
        "retryable": getattr(error, "retryable", False),
    }
    for key in ("fields", "cause", "http_status"):
        if value := getattr(error, key, None):
            detail[key] = value
    return detail


def log_request_id(request_id: str) -> str:
    try:
        return str(UUID(request_id))
    except ValueError:
        # Third-party callers may put personal text in their idempotency key.
        return "sha256/" + sha256(request_id.encode()).hexdigest()[:16]


def stack_locations(error: Exception) -> str:
    return " > ".join(f"{Path(frame.filename).name}:{frame.lineno}:{frame.name}"
                      for frame in traceback.extract_tb(error.__traceback__))


def json_text(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def approximate_tokens(value: str) -> int:
    wide = sum(ord(character) > 127 for character in value)
    return int(wide * 1.25 + (len(value) - wide) / 3.5) + 1


def limited_data(data, text_limit: int = 2600, list_limit: int = 20):
    if isinstance(data, dict):
        compact = {key: limited_data(value, text_limit, list_limit) for key, value in data.items() if key != "sources"}
        return compact
    if isinstance(data, list):
        return [limited_data(item, text_limit, list_limit) for item in data[:list_limit]]
    if isinstance(data, str) and len(data) > text_limit:
        return data[:text_limit] + "…"
    return data


def amount_in_quote(value: int, quote: str) -> bool:
    compact = unicodedata.normalize("NFKC", quote).replace(",", "")
    if any(int(number) == value for number in re.findall(r"(?<![\d.])\d+(?![\d.])", compact)):
        return True
    digits = dict(zip("零一二三四五六七八九", range(10))) | {"两": 2, "〇": 0}
    units = {"十": 10, "百": 100, "千": 1000}
    for match in re.findall(r"[零〇一二两三四五六七八九十百千万]+", compact):
        total = segment = digit = 0
        for character in match:
            if character in digits:
                digit = digits[character]
            elif character == "万":
                total += max(1, segment + digit) * 10000
                segment = digit = 0
            else:
                segment += (digit or 1) * units[character]
                digit = 0
        if total + segment + digit == value:
            return True
    return False


def check_relative(spec, quote: str) -> None:
    days = getattr(getattr(spec, "date_spec", None), "relative_days", None)
    if days is not None:
        for word, expected in (("后天", 2), ("明天", 1), ("明晚", 1), ("今天", 0), ("今晚", 0)):
            if word in quote and days != expected:
                raise InputError("clarification_required", "请再确认提醒要在哪一天触发。")


class Runtime:
    def __init__(self, store, game, wiki, main, judge, *, now=utc_now, poll_seconds: int = 60, prompts=None):
        self.store, self.game, self.wiki = store, game, wiki
        self.main, self.judge = main, judge
        self.now = now
        self.prompts = load_prompts() if prompts is None else prompts
        self.poll_seconds = poll_seconds
        self.current_conversation: str | None = None
        self.active_turns: set[str] = set()
        self.turn_lock = asyncio.Lock()
        self.tasks: set[asyncio.Task] = set()
        self.compactions: set[tuple[str, str | None]] = set()
        self.quiet = False
        self.quiet_until = None
        self.session_stopped = False
        self._registered_profile = None
        self._reachability = None
        self._connection_check = asyncio.Lock()
        self.latest = None
        self.latest_scope = None
        self.pending = {}
        self.judged = {}
        self.proactive_revision = 0
        self.proactive_inflight = set()

    def spawn(self, awaitable):
        task = asyncio.create_task(awaitable)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    async def shutdown(self):
        tasks = list(self.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for client in (self.main, self.judge, self.wiki):
            closer = getattr(client, "aclose", None)
            if closer:
                await closer()
        self.store.close()

    async def refresh_connection(self):
        probe = getattr(self.game, "reachable", None)
        raw = self.game.identity()
        if not probe or raw.status != "loaded":
            return
        async with self._connection_check:
            current = self.game.identity()
            if current.status != "loaded":
                return
            prior = self._reachability
            if prior and prior[0] == current.generation and (self.now() - prior[1]).total_seconds() < 5:
                return
            connected = await probe()
            if self.game.identity().generation == current.generation:
                self._reachability = (current.generation, self.now(), connected)

    def identity(self):
        identity = self.game.identity()
        if identity.status == "loaded" and hasattr(self.game, "reachable"):
            known = self._reachability
            if not known or known[0] != identity.generation or not known[2]:
                identity = GameIdentity("unknown", None, identity.epoch, str(identity.generation) + "/offline")
        profile = self._registered_profile
        if not identity.directory_name:
            return identity, None
        if not profile or profile["directory_name"] != identity.directory_name:
            profile = self.store.register_save(identity.directory_name)
            self._registered_profile = profile
        return identity, profile

    def scope(self) -> str | None:
        _, profile = self.identity()
        return profile["id"] if profile else None

    def settings(self) -> dict:
        records = self.store.settings()
        return {item["key"]: item["value"] for item in records["items"]}

    def enabled(self):
        return bool(self.settings().get("companion_enabled")) and not self.session_stopped

    def muted(self):
        if self.quiet and self.quiet_until and self.now() >= self.quiet_until:
            self.quiet, self.quiet_until = False, None
        return self.quiet

    def state(self) -> dict:
        identity, profile = self.identity()
        quiet = self.muted()
        return {
            "game_status": identity.status,
            "game_ready": identity.status == "loaded",
            "save_profile": profile,
            "companion_enabled": self.enabled(),
            "quiet": quiet,
            "quiet_until": timestamp(self.quiet_until) if self.quiet_until else None,
            "model_configured": self.configured(self.main),
            "judge_configured": self.judge_configured(),
        }

    @staticmethod
    def configured(client) -> bool:
        if not client:
            return False
        config = getattr(client, "config", None)
        if config is None:  # 注入的本机测试客户端
            return True
        return bool(config.api_key and config.base_url and config.model)

    def judge_configured(self) -> bool:
        if not self.configured(self.judge):
            return False
        primary, secondary = getattr(self.main, "config", None), getattr(self.judge, "config", None)
        if primary and secondary:
            return (primary.base_url.rstrip("/"), primary.model) != (secondary.base_url.rstrip("/"), secondary.model)
        return True

    def companion(self, change: CompanionChange) -> dict:
        if change.op == "start" and not self.settings().get("companion_enabled"):
            raise InputError("invalid_input", "请先在设置中开启陪玩。")
        if change.op == "quiet":
            self.quiet = True
            self.quiet_until = self.now() + timedelta(minutes=change.duration_minutes) if change.duration_minutes else None
        elif change.op == "unquiet":
            self.quiet, self.quiet_until = False, None
        elif change.op == "stop":
            self.session_stopped = True
        else:
            self.session_stopped = False
        self.invalidate_opportunities()
        if self.muted() or not self.enabled():
            self.clear_notices()
        return self.state()

    def clear_notices(self, kind=None):
        for notice in self.store.open_notices(kind):
            self.store.revoke_notice(notice["id"], notice["attempt_version"])

    def invalidate_opportunities(self):
        self.proactive_revision += 1
        self.clear_notices("opportunity")

    def select_conversation(self, conversation_id: str):
        if self.current_conversation != conversation_id:
            self.invalidate_opportunities()
        self.current_conversation = conversation_id

    def _ensure_same_scope(self, scope, epoch):
        identity, profile = self.identity()
        if epoch != identity.generation or scope != (profile["id"] if profile else None):
            raise InputError("context_changed", "存档或读档代次已变化，请在当前场景重新询问。")

    def build_messages(self, conversation, scope, epoch, turn_id=None, *, candidate=None, original=None):
        context = self.store.context(conversation, scope, turn_id=turn_id, epoch=epoch)
        info = {
            "time_utc": timestamp(self.now()),
            "timezone": self.settings().get("timezone", "Asia/Shanghai"),
            "game_status": self.game.identity().status,
            "save_profile_id": scope,
            "quiet": self.muted(),
            "companion_enabled": self.enabled(),
            "preferences": context.get("preferences", []),
        }
        for key in ("summary", "notice_ref"):
            if context.get(key):
                info[key] = context[key]
        pending = self.pending.get(conversation)
        if pending and pending["scope"] == scope and pending["epoch"] == epoch:
            info["pending_clarification"] = {key: value for key, value in pending.items() if key not in {"scope", "epoch"}}
        if candidate:
            info["proactive_event"] = candidate
        result = [{"role": "system", "content": self.prompts["chat"] + " 以下是应用提供的资料：" + json_text(limited_data(info))}]
        included = []
        total = approximate_tokens(result[0]["content"]) + (0 if candidate else approximate_tokens(json_text(TOOLS_SCHEMA)))
        user_cost = approximate_tokens(original or "")
        for message in reversed(context.get("messages", [])):
            identifier = message.get("id") or message.get("message_id")
            if identifier == turn_id:
                continue
            text = message.get("text") or message.get("content") or message.get("original_text")
            role = message.get("role")
            if not text or role not in {"user", "assistant"}:
                continue
            cost = approximate_tokens(text)
            if total + cost + user_cost > 6500:
                break
            included.append({"role": role, "content": text})
            total += cost
        result.extend(reversed(included))
        if original is not None:
            result.append({"role": "user", "content": original})
        return result

    def start_turn(self, conversation_id, request_id, original, reply_to_notice_id=None, retry=False):
        if not original.strip():
            raise InputError("invalid_input", "请输入一句话。")
        identity, profile = self.identity()
        scope = profile["id"] if profile else None
        turn = self.store.begin_turn(conversation_id, request_id, original, scope,
                                     reply_to_notice_id=reply_to_notice_id, retry=retry, epoch=identity.generation)
        if turn.get("started"):
            self.select_conversation(conversation_id)
            identifier = turn["turn_id"]
            self.active_turns.add(identifier)
            self.invalidate_opportunities()
            log.info("turn_id=%s request_id=%s conversation_id=%s stage=queued retry=%s",
                     identifier, log_request_id(request_id), conversation_id, retry)
            self.spawn(self.run_turn(identifier, conversation_id, original, scope, identity.generation))
        return {"turn_id": turn["turn_id"], "status": turn["status"]}

    async def run_turn(self, turn_id, conversation, original, scope, epoch):
        sources = []
        started = stage_started = monotonic()
        diagnostics = {"stage": "queued", "round": None, "tool": None, "tool_errors": []}
        status = "failed"

        def log_duration():
            log.info("turn_id=%s stage=%s round=%s tool=%s elapsed_ms=%d",
                     turn_id, diagnostics["stage"], diagnostics["round"], diagnostics["tool"],
                     (monotonic() - stage_started) * 1000)

        def enter(stage, round_number=None, tool=None):
            nonlocal stage_started
            log_duration()
            stage_started = monotonic()
            diagnostics.update(stage=stage, round=round_number, tool=tool)
            self.store.set_turn_diagnostics(turn_id, diagnostics)
            log.info("turn_id=%s stage=%s round=%s tool=%s event=start", turn_id, stage, round_number, tool)

        try:
            async with self.turn_lock:
                enter("context")
                self._ensure_same_scope(scope, epoch)
                self.store.finish_turn(turn_id, "running")
                if not self.configured(self.main):
                    raise InputError("model_unavailable", "文字模型尚未配置。请在本机配置 API Key 后重启。")
                messages = self.build_messages(conversation, scope, epoch, turn_id, original=original)
                observation = {}
                for index in range(5):
                    enter("model", index + 1)
                    self._ensure_same_scope(scope, epoch)
                    if index == 4:
                        messages.append({"role": "system", "content": self.prompts["tool_limit"]})
                    response = await self.main.complete(messages, tools=TOOLS_SCHEMA if index < 4 else None)
                    self._ensure_same_scope(scope, epoch)
                    calls = response.get("tool_calls") or []
                    if not calls:
                        reply = response.get("content")
                        if not isinstance(reply, str) or not reply.strip():
                            raise InputError("model_unavailable", "模型没有返回有效文字。")
                        enter("save_reply", index + 1)
                        self.store.finish_turn(turn_id, "completed", reply=reply.strip(),
                                               sources=list({json_text(item): item for item in sources}.values()))
                        status = "completed"
                        self.request_summary(conversation, scope)
                        return
                    if index == 4 or len(calls) > 8:
                        raise InputError("tool_limit", "本轮工具调用次数过多，请缩小问题范围。")
                    messages.append(response)
                    for call in calls:
                        function = call.get("function") or {}
                        name = function.get("name")
                        tool = name if isinstance(name, str) and name in TOOLS else "unknown"
                        enter("tool", index + 1, tool)
                        result = await self.tool(function.get("name"), function.get("arguments"),
                                                 conversation, turn_id, original, scope, epoch, observation)
                        if failure := result.get("error"):
                            diagnostics["tool_errors"].append({"tool": tool, "round": index + 1, **failure})
                            self.store.set_turn_diagnostics(turn_id, diagnostics)
                            log.warning("turn_id=%s stage=tool round=%s tool=%s step=%s code=%s fields=%s",
                                        turn_id, index + 1, tool, failure.get("step"), failure["code"],
                                        failure.get("fields", []))
                        else:
                            data = result.get("data")
                            receipt = data.get("receipt_id") if isinstance(data, dict) else None
                            log.info("turn_id=%s stage=tool round=%s tool=%s status=ok receipt_id=%s",
                                     turn_id, index + 1, tool, receipt)
                        sources.extend(result.get("sources", []))
                        compact = limited_data(result, text_limit=1150, list_limit=20)
                        compact["sources"] = result.get("sources", [])[:8]
                        encoded = json_text(compact)
                        if approximate_tokens(encoded) > 1800:
                            summary = limited_data(result, text_limit=480, list_limit=8)
                            summary["sources"] = compact["sources"]
                            encoded = json_text(summary)
                        if approximate_tokens(encoded) > 1750:
                            encoded = json_text({"status": result["status"], "data_excerpt": encoded[:1900], "truncated": True,
                                                 "sources": compact["sources"][:3]})
                        messages.append({"role": "tool", "tool_call_id": call["id"], "content": encoded})
                    self._compact_tool_messages(messages)
        except asyncio.CancelledError:
            log.warning("turn_id=%s stage=%s code=interrupted", turn_id, diagnostics["stage"])
            self.store.finish_turn(turn_id, "failed", error={"code": "interrupted", "message": "应用已停止，可重试。", "retryable": True})
            raise
        except KNOWN_ERRORS as error:
            status = "superseded" if error.code == "context_changed" else "failed"
            detail = unpack_error(error)
            log.warning("turn_id=%s stage=%s round=%s code=%s cause=%s http_status=%s fields=%s",
                        turn_id, diagnostics["stage"], diagnostics["round"], detail["code"],
                        detail.get("cause"), detail.get("http_status"), detail.get("fields", []))
            self.store.finish_turn(turn_id, status, sources=sources, error=detail)
        except Exception as error:
            log.error("turn_id=%s stage=%s round=%s tool=%s exception=%s stack=%s",
                      turn_id, diagnostics["stage"], diagnostics["round"], diagnostics["tool"],
                      type(error).__name__, stack_locations(error))
            self.store.finish_turn(turn_id, "failed", error={"code": "internal", "message": "本机处理失败。"})
        finally:
            log_duration()
            log.info("turn_id=%s status=%s elapsed_ms=%d", turn_id, status, (monotonic() - started) * 1000)
            self.active_turns.discard(turn_id)

    @staticmethod
    def _compact_tool_messages(messages: list[dict]):
        while approximate_tokens(json_text(messages)) + approximate_tokens(json_text(TOOLS_SCHEMA)) > 7800:
            old_text = next((item for item in messages[1:] if item.get("role") == "tool" and len(item.get("content", "")) > 130), None)
            if old_text:
                try:
                    data = json.loads(old_text["content"])
                    old_text["content"] = json_text({"status": data.get("status"), "prior_result": "较早的工具结果已裁剪。", "sources": data.get("sources", [])[:1]})
                    if len(old_text["content"]) > 130:
                        old_text["content"] = '{"prior_result":"较早的工具结果已裁剪。"}'
                except (ValueError, TypeError):
                    old_text["content"] = '{"prior_result":"较早的工具结果已裁剪。"}'
                continue
            first = messages[1] if len(messages) > 1 else {}
            if first.get("role") in {"assistant", "user"} and not first.get("tool_calls") and any(
                item.get("role") == "user" for item in messages[2:]
            ):
                messages.pop(1)
            else:
                break

    def request_summary(self, conversation, scope):
        key = (conversation, scope)
        if key not in self.compactions and self.configured(self.main):
            self.compactions.add(key)
            self.spawn(self.summarize(conversation, scope))

    async def summarize(self, conversation, scope):
        try:
            work = self.store.summary_work(conversation, scope)
            if not work:
                return
            rows = work.get("messages") or []
            old = json_text(limited_data(rows, text_limit=1600, list_limit=60))
            if approximate_tokens(old) < 3000:
                return
            response = await self.main.complete([
                {"role": "system", "content": self.prompts["summary"]},
                {"role": "user", "content": json_text({"old_summary": work.get("summary"), "messages": old[:9500]})},
            ])
            text = response.get("content")
            if isinstance(text, str) and text.strip() and not response.get("tool_calls"):
                cursor = work.get("through_message_seq")
                if cursor is not None:
                    self.store.save_summary(conversation, scope, cursor, text.strip()[:1200],
                                            work.get("source_message_refs") or [row["id"] for row in rows],
                                            work.get("expected_version", 0))
        except KNOWN_ERRORS:
            return
        except Exception as error:
            log.debug("摘要失败 %s", type(error).__name__)
        finally:
            self.compactions.discard((conversation, scope))

    async def observe(self, fields, scope, epoch, cache):
        found = cache.get("observation")
        requested = list(dict.fromkeys(fields))
        if not found or not set(requested) <= cache.get("fields", set()):
            self._ensure_same_scope(scope, epoch)
            try:
                found = await self.game.observe(requested)
            finally:
                self._ensure_same_scope(scope, epoch)
            cache["observation"] = found
            cache["fields"] = set(requested)
        return found

    @staticmethod
    def evidence(arguments, original):
        quote = arguments.evidence.quote.strip()
        if not quote or quote not in original:
            raise InputError("clarification_required", "这项操作需要一段本轮用户原话作为依据。",
                             fields=["evidence.quote"])
        return quote

    async def plan(self, args, scope, epoch, cache, *, turn_id=None, quote=None, plan_id=None):
        op = args.op or "create"
        command = args.model_dump(exclude_unset=True, exclude_none=op == "create",
                                  exclude={"manage_save_id", "request_id", "evidence"})
        if quote is not None and (op == "create" or "original_text" in command):
            command["original_text"] = quote
        command["op"] = op
        identifier = plan_id or getattr(args, "plan_id", None)
        if identifier:
            command["plan_id"] = identifier
        original_plan = self.store.get_plan(identifier, scope) if op != "create" else None
        kind = args.kind if op == "create" else original_plan["kind"]
        selected_scope = args.scope if op == "create" else original_plan["scope"]
        if op == "create":
            command["kind"] = kind
            missing = [key for key in ("kind", "title", "original_text", "scope") if not command.get(key)]
            if missing:
                raise InputError("clarification_required", "请确认计划的内容、种类和适用存档。", fields=missing)
            if selected_scope == "save" and not scope:
                raise InputError("clarification_required", "请确认要使用的存档。", fields=["scope"])
        if op in {"create", "edit"}:
            incompatible = {"trigger", "expires", "goal_id"} if kind == "goal" else {"constraints"}
            invalid = sorted(command.keys() & incompatible)
            if invalid:
                raise InputError("invalid_input", "该计划种类不接受指定字段。", fields=invalid)
        if command.get("constraints") is not None and quote is not None:
            if not amount_in_quote(command["constraints"]["reserve_gold"], quote):
                raise InputError("clarification_required", "请直接说出要保留的金额。", fields=["constraints.reserve_gold"])
        trigger = getattr(args, "trigger", None)
        if trigger:
            if quote is not None:
                check_relative(trigger, quote)
                if trigger.kind == "money_ge" and not amount_in_quote(trigger.min_gold, quote):
                    raise InputError("clarification_required", "请直接说出触发提醒的金币金额。", fields=["trigger.min_gold"])
            if trigger.kind != "wall_at" and (selected_scope != "save" or not scope):
                raise InputError("clarification_required", "游戏提醒需要已确认的存档。", fields=["scope"])
            clock = None
            if trigger.kind != "wall_at" and self.scope() == scope and scope:
                needs_clock = hasattr(getattr(trigger, "date_spec", None), "relative_days") or hasattr(
                    getattr(args.expires, "date_spec", None), "relative_days"
                )
                if needs_clock:
                    clock = (await self.observe(["game_clock"], scope, epoch, cache)).data.get("game_clock")
            timezone = self.settings().get("timezone", "Asia/Shanghai")
            command["trigger"], command["expires"] = normalize_schedule(trigger, args.expires, timezone, self.now(), clock)
        elif op == "create" and kind == "reminder":
            raise InputError("clarification_required", "请确认提醒的时间或触发条件。", fields=["trigger"])
        elif "expires" in command:
            if not original_plan or original_plan["kind"] != "reminder":
                raise InputError("invalid_input", "只有提醒可以设置截止期。", fields=["expires"])
            current_trigger = original_plan["trigger"]
            clock = None
            if (current_trigger["kind"] != "wall_at" and scope and self.scope() == scope
                    and hasattr(getattr(args.expires, "date_spec", None), "relative_days")):
                clock = (await self.observe(["game_clock"], scope, epoch, cache)).data.get("game_clock")
            command["expires"] = normalize_expiry(current_trigger, args.expires,
                                                    self.settings().get("timezone", "Asia/Shanghai"),
                                                    self.now(), clock)
        if quote is not None:
            command["evidence"] = {"quote": quote}
        if turn_id:
            self._ensure_same_scope(scope, epoch)
        return self.store.change_plan(command, scope, turn_id=turn_id, request_id=getattr(args, "request_id", None))

    async def tool(self, name, raw, conversation, turn_id, original, scope, epoch, cache):
        try:
            if not isinstance(name, str) or name not in TOOLS or not isinstance(raw, str) or len(raw) > 25000:
                raise InputError("invalid_input", "该工具或参数不可用。")
            args = TOOLS[name][0].model_validate_json(raw)
            if isinstance(args, PlansChange):
                args = args.root
            self._ensure_same_scope(scope, epoch)
            sources = []
            if name == "game_observe":
                view = await self.observe(args.fields, scope, epoch, cache)
                data = {"fields": {key: view.data[key] for key in args.fields if key in view.data},
                        "missing": [field for field in args.fields if field not in view.data],
                        "observed_at": view.observed_at, "save_profile_id": scope}
                sources = [{"kind": "stardojo", "observed_at": view.observed_at, "save_profile_id": scope}]
            elif name == "wiki_search":
                data = await self.wiki.search(args.query, args.language, args.limit)
            elif name == "wiki_read_page":
                data = await self.wiki.read_page(args.page_ref, args.section)
                sources = data.get("sources") or [{"kind": "wiki", "url": data["url"], "title": data.get("title")}]
            elif name == "plans_search":
                data = self.store.search_plans(scope, **args.model_dump())
            elif name == "plans_get":
                data = self.store.get_plan(args.plan_id, scope, expected_version=args.expected_version)
            elif name == "history_search":
                if not args.query and not args.message_ref:
                    raise InputError("invalid_input", "回查需要关键词或消息引用。")
                data = self.store.history_search(scope, query=args.query, message_ref=args.message_ref,
                                                 conversation_ref=args.conversation_ref, cursor=args.cursor,
                                                 limit=args.limit, start=args.start_at, end=args.end_at,
                                                 conversation_id=conversation)
                sources = [{"kind": "history", "message_ref": item.get("id"), "created_at": item.get("created_at")}
                           for item in data.get("items", [])[:args.limit]]
            elif isinstance(args, (CreatePlan, ExistingPlanChange)):
                quote = self.evidence(args, original)
                if args.op == "edit" and args.constraints:
                    linked = self.store.context(conversation, scope, turn_id=turn_id, epoch=epoch).get("notice_ref")
                    if linked and args.plan_id != linked["plan_id"]:
                        other = self.store.get_plan(args.plan_id, scope)
                        if other["title"] not in quote:
                            raise InputError("clarification_required", "请确认这笔预算要用于哪条目标。")
                data = await self.plan(args, scope, epoch, cache, turn_id=turn_id, quote=quote)
                self.pending.pop(conversation, None)
            elif name == "preferences_change":
                self.evidence(args, original)
                data = self.store.change_preference(args.model_dump(exclude_unset=True), scope, turn_id=turn_id)
                self.pending.pop(conversation, None)
            elif name == "companion_control":
                self.evidence(args, original)
                data = self.companion(CompanionChange(op=args.op, duration_minutes=args.duration_minutes))
            else:
                refs = [self.store.get_plan(item, scope)["id"] for item in (args.candidate_refs or [])]
                self.pending[conversation] = {"scope": scope, "epoch": epoch, "question": args.question,
                                              "pending_kind": args.pending_kind, "candidate_refs": refs}
                data = {"question": args.question}
            self._ensure_same_scope(scope, epoch)
            return {"status": "ok", "data": data, "sources": sources, "error": None}
        except ValidationError as failure:
            fields = []
            for item in failure.errors(include_input=False, include_url=False):
                loc = item["loc"]
                extra = item["type"] == "extra_forbidden"
                if extra:
                    # The unexpected property name comes directly from model output.
                    loc = loc[:-1]
                loc = tuple(part for part in loc if isinstance(part, int) or part in TOOL_FIELDS)
                if extra:
                    loc = (*loc, "<extra>")
                if item["type"] in {"union_tag_invalid", "union_tag_not_found"}:
                    discriminator = item.get("ctx", {}).get("discriminator")
                    if discriminator in {"'kind'", "'op'"}:
                        loc = (*loc, discriminator.strip("'"))
                field = ".".join(map(str, loc)) or "arguments"
                if field not in fields:
                    fields.append(field)
            error = InputError("invalid_input", "请根据工具定义补全或修正参数。", fields=fields[:12])
            step = "schema"
        except StoreError as failure:
            error, step = failure, "storage"
        except SourceError as failure:
            error, step = failure, "source"
        except InputError as failure:
            error, step = failure, "validation"
        return {"status": "error", "data": None, "sources": [], "error": {**unpack_error(error), "step": step}}

    @staticmethod
    def expiry(plan: dict, view, now):
        limit = plan.get("expires") or {}
        wall = limit.get("expires_at_utc")
        if wall and now >= read_timestamp(wall):
            return True
        if not view or not isinstance(view.data.get("game_clock"), dict):
            return False
        index = date_index(view.data["game_clock"])
        trigger = plan.get("trigger") or {}
        cutoff = limit.get("game_day")
        if trigger.get("kind") in {"game_day", "game_at"} and index > date_index(trigger):
            return True
        return bool(cutoff and index > date_index(cutoff))

    @staticmethod
    def is_due(plan: dict, view, now) -> bool:
        trigger = plan.get("trigger") or {}
        kind = trigger.get("kind")
        if kind == "wall_at":
            instant = trigger.get("due_at_utc")
            return bool(instant and now >= read_timestamp(instant))
        if not view:
            return False
        if kind == "money_ge":
            balance = view.data.get("balance")
            return type(balance) is int and balance >= trigger["min_gold"]
        clock = view.data.get("game_clock")
        if not isinstance(clock, dict) or kind not in {"game_day", "game_at"}:
            return False
        if date_index(clock) != date_index(trigger):
            return False
        return kind == "game_day" or int(clock["time_hhmm"]) >= trigger["time_hhmm"]

    def fresh(self, view, scope, epoch):
        if not view or view.identity.generation != epoch or self.latest_scope != scope:
            return False
        age = (self.now() - read_timestamp(view.observed_at)).total_seconds()
        return -5 <= age <= self.poll_seconds + 5

    def reconcile_reminders(self):
        identity, profile = self.identity()
        scope = profile["id"] if profile else None
        now = self.now()
        view = self.latest if self.fresh(self.latest, scope, identity.generation) else None
        for plan in self.store.pending_reminders(include_suspended=True):
            try:
                own_scope = plan.get("save_profile_id")
                kind = (plan.get("trigger") or {}).get("kind")
                is_wall = kind == "wall_at"
                current_view = view if own_scope and own_scope == scope else None
                if self.expiry(plan, current_view, now):
                    self.store.expire_reminder(plan["id"], plan["version"])
                    continue
                if plan['state'] != 'pending' or not self.enabled() or self.muted() or self.active_turns:
                    continue
                if not is_wall and (not own_scope or own_scope != scope or identity.status != "loaded"):
                    continue
                if plan.get("goal_id"):
                    parent = self.store.get_plan(plan["goal_id"], own_scope)
                    if parent["state"] != "active":
                        continue
                if not self.is_due(plan, current_view, now):
                    continue
                notice = self.store.queue_notice(
                    "reminder", "reminder/" + plan["id"], "提醒：" + plan["title"],
                    scope=own_scope, epoch=None if is_wall else identity.generation,
                    plan_id=plan["id"], plan_version=plan["version"], evidence={"trigger": plan["trigger"]},
                    valid_until=(plan.get("expires") or {}).get("expires_at_utc"),
                )
                if notice and notice.get("state") == "queued":
                    self.clear_notices("opportunity")
            except KNOWN_ERRORS:
                continue
            except (TypeError, KeyError, ValueError) as error:
                log.debug("提醒资料读取异常 %s", type(error).__name__)

    def notice_open(self, notice: dict) -> bool:
        if not self.enabled() or self.muted() or self.active_turns:
            return False
        deadline = notice.get("valid_until")
        if deadline and self.now() >= read_timestamp(deadline):
            return False
        identity, profile = self.identity()
        scope = profile["id"] if profile else None
        evidence = notice.get("evidence") or {}
        trigger = evidence.get("trigger") or {}
        if notice["kind"] == "reminder" and trigger.get("kind") == "wall_at":
            return True
        if notice.get("save_profile_id") != scope or str(notice.get("epoch")) != str(identity.generation):
            return False
        if not self.fresh(self.latest, scope, identity.generation):
            return False
        if notice["kind"] == "opportunity":
            return notice.get("conversation_id") == self.current_conversation and self.latest.data.get("location") == evidence.get("location")
        return True

    def purge_invalid_notices(self):
        for notice in self.store.open_notices():
            if not self.notice_open(notice):
                self.store.revoke_notice(notice["id"], notice["attempt_version"])

    async def observer_loop(self):
        last_check = None
        last_identity = None
        while True:
            try:
                await self.refresh_connection()
                identity, profile = self.identity()
                current = (identity.generation, profile["id"] if profile else None)
                if current != last_identity:
                    last_identity = current
                    self.latest = self.latest_scope = None
                    last_check = None
                    self.judged.clear()
                    self.pending = {key: value for key, value in self.pending.items()
                                    if (value["epoch"], value["scope"]) == current}
                self.purge_invalid_notices()
                self.reconcile_reminders()
                if not self.enabled() or self.muted():
                    self.latest = self.latest_scope = None
                    last_check = None
                elif current[1] and identity.status == "loaded" and not self.active_turns:
                    if last_check is None or (self.now() - last_check).total_seconds() >= self.poll_seconds:
                        last_check = self.now()
                        await self.poll_game(current[1], current[0])
            except KNOWN_ERRORS as error:
                log.debug("陪玩周期 %s", error.code)
            except Exception as error:
                log.error("陪玩周期异常 %s", type(error).__name__)
            await asyncio.sleep(1)

    async def poll_game(self, scope, epoch):
        self._ensure_same_scope(scope, epoch)
        fresh = await self.game.observe(["location", "game_clock", "balance"], background=True)
        self._ensure_same_scope(scope, epoch)
        previous = self.latest if self.latest_scope == scope and self.latest and self.latest.identity.generation == epoch else None
        self.latest, self.latest_scope = fresh, scope
        self.purge_invalid_notices()
        self.reconcile_reminders()
        if not previous or previous.data.get("location") == fresh.data.get("location"):
            return
        if fresh.data.get("location") != "SeedShop" or not previous.data.get("location"):
            return
        clock = fresh.data.get("game_clock")
        if not clock or not self.current_conversation or not self.judge_configured() or not self.configured(self.main):
            return
        result = self.store.search_plans(scope, kind="goal", states=["active"], tag_codes=["crops", "money"], limit=5)
        for plan in result["items"]:
            key = (scope, date_index(clock), "SeedShop", plan["id"], plan["version"])
            event = (epoch, fresh.observed_at, key)
            if event in self.judged or key in self.proactive_inflight or not self.opportunity_available():
                continue
            self.judged[event] = self.now()
            limit = self.now() - timedelta(days=1)
            self.judged = {item: found_at for item, found_at in self.judged.items() if found_at >= limit}
            self.proactive_inflight.add(key)
            task = self.spawn(self.opportunity(scope, epoch, self.current_conversation, previous, fresh,
                                              key, plan, self.proactive_revision))
            task.add_done_callback(lambda _, candidate_key=key: self.proactive_inflight.discard(candidate_key))
            break

    def opportunity_available(self):
        return (self.enabled() and not self.muted() and not self.active_turns
                and not self.store.open_notices("reminder"))

    def check_opportunity(self, scope, epoch, conversation, plan, expected_location, deadline, revision) -> bool:
        identity, profile = self.identity()
        current_scope = profile["id"] if profile else None
        if (revision != self.proactive_revision or current_scope != scope
                or identity.generation != epoch or conversation != self.current_conversation
                or not self.opportunity_available() or self.now() >= deadline
                or not self.fresh(self.latest, scope, epoch) or self.latest.data.get("location") != expected_location):
            return False
        try:
            active = self.store.get_plan(plan["id"], scope, expected_version=plan["version"])
            return active["state"] == "active"
        except KNOWN_ERRORS:
            return False

    async def refresh_scene(self, scope, epoch, *, background=True):
        self._ensure_same_scope(scope, epoch)
        result = await self.game.observe(["location", "game_clock", "balance"], background=background)
        self._ensure_same_scope(scope, epoch)
        self.latest, self.latest_scope = result, scope
        return result

    async def verify_opportunity(self, scope, epoch, conversation, plan, location, deadline, game_day, revision):
        if not self.check_opportunity(scope, epoch, conversation, plan, location, deadline, revision):
            return False
        observation = await self.refresh_scene(scope, epoch)
        clock = observation.data.get("game_clock")
        if not clock or date_index(clock) != game_day:
            return False
        self.reconcile_reminders()
        return self.check_opportunity(scope, epoch, conversation, plan, location, deadline, revision)

    async def opportunity(self, scope, epoch, conversation, previous, fresh, key, plan, revision):
        deadline = read_timestamp(fresh.observed_at) + timedelta(seconds=self.poll_seconds)
        location = fresh.data["location"]
        if not self.check_opportunity(scope, epoch, conversation, plan, location, deadline, revision):
            return
        short = {
            "event": "进入种子店",
            "from_location": previous.data.get("location"),
            "location": location,
            "goal": {"title": plan["title"], "tag_codes": plan["tag_codes"]},
            "preferences": [item for item in self.store.preferences(scope)["items"]
                            if item.get("key") in {"proactivity", "陪玩频率", "主动交流", "提醒频率"}][:4],
        }
        try:
            dedupe = "opportunity/" + "/".join(map(str, key))
            lookup = getattr(self.store, "notice_by_key", None)
            if lookup and (stored := lookup(dedupe)) and stored["state"] == "delivered":
                return
            if not await self.judge.should_start(short):
                return
            if not await self.verify_opportunity(scope, epoch, conversation, plan, location, deadline, key[1], revision):
                return
            evidence = {
                "event": short["event"], "location": location, "observed_at": fresh.observed_at,
                "game_clock": fresh.data["game_clock"], "goal": plan["title"],
                "goal_id": plan["id"], "goal_version": plan["version"],
                "goal_constraints": plan.get("constraints"),
            }
            messages = self.build_messages(conversation, scope, epoch, candidate=evidence)
            messages.append({"role": "system", "content": self.prompts["proactive"]})
            response = await self.main.complete(messages)
            text = response.get("content")
            if not isinstance(text, str) or not text.strip() or response.get("tool_calls"):
                return
            if not await self.verify_opportunity(scope, epoch, conversation, plan, location, deadline, key[1], revision):
                return
            self.store.queue_notice("opportunity", dedupe, text.strip()[:450],
                                    scope=scope, epoch=epoch, conversation_id=conversation,
                                    plan_id=plan["id"], plan_version=plan["version"], evidence=evidence,
                                    valid_until=timestamp(deadline), conditions={"location": location})
        except KNOWN_ERRORS as error:
            log.debug("主动候选结束 %s", error.code)
        except Exception as error:
            log.error("主动候选异常 %s", type(error).__name__)

    def event_feed(self, cursor, limit):
        page = self.store.events(self.scope(), cursor=cursor, limit=limit,
                                 conversation_id=self.current_conversation)
        ready = []
        for notice in page["items"]:
            if notice["state"] == "queued" and not self.notice_open(notice):
                break
            ready.append(notice)
        return {"items": ready, "next_cursor": ready[-1]["change_seq"] if ready else cursor}

    async def validate_notice(self, notice_id, attempt_version, conversation_id):
        notice = self.store.get_notice(notice_id)
        if not notice:
            raise InputError("not_found", "未找到通知。")
        identity, profile = self.identity()
        scope = profile["id"] if profile else None
        wall = (notice.get("evidence") or {}).get("trigger", {}).get("kind") == "wall_at"
        if notice.get("save_profile_id") not in {None, scope} and not (wall and scope is None):
            raise InputError("not_found", "未找到当前范围的通知。")
        queued = notice["state"] == "queued" and notice["attempt_version"] == attempt_version
        if queued and notice["kind"] == "opportunity" and notice.get("conversation_id") != conversation_id:
            raise InputError("context_changed", "这条提示不属于当前会话。")
        if queued:
            valid = self.notice_open(notice)
            if valid and notice.get("epoch") is not None:
                try:
                    observation = await self.refresh_scene(scope, identity.generation, background=False)
                    valid = self.notice_open(notice)
                    if notice["kind"] == "reminder":
                        plan = self.store.get_plan(notice["plan_id"], scope, expected_version=notice["plan_version"])
                        valid = valid and not self.expiry(plan, observation, self.now()) and self.is_due(plan, observation, self.now())
                    else:
                        clock = observation.data.get("game_clock")
                        original_clock = (notice.get("evidence") or {}).get("game_clock")
                        valid = valid and bool(clock and original_clock and date_index(clock) == date_index(original_clock))
                except KNOWN_ERRORS:
                    valid = False
            if not valid:
                self.store.revoke_notice(notice_id, attempt_version)
                raise InputError("conflict", "这条通知已不适用。")
        return notice, scope, identity.generation

    async def prepare_notice(self, notice_id, attempt_version, conversation_id):
        notice, _, _ = await self.validate_notice(notice_id, attempt_version, conversation_id)
        if notice["state"] != "queued" or notice["attempt_version"] != attempt_version:
            raise InputError("conflict", "这条通知已经结束或被替换。")
        latest = self.store.get_notice(notice_id)
        if not latest or latest["state"] != "queued" or latest["attempt_version"] != attempt_version:
            raise InputError("conflict", "这条通知已经结束或被替换。")
        return {"ready": True}

    async def acknowledge(self, notice_id, attempt_version, conversation_id):
        _, scope, epoch = await self.validate_notice(notice_id, attempt_version, conversation_id)
        return self.store.ack_notice(notice_id, attempt_version, scope=scope,
                                     conversation_id=conversation_id, epoch=epoch)
