"""Phase 1 MCP Streamable HTTP + Bridge Control Service for DeepSeek Harness (DSH)."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import ExitStack, asynccontextmanager, suppress
from datetime import timedelta
import json
import logging
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict
import uvicorn

from .config import CONFIG_PATH, Settings, load_config, watch_prompts
from .diagnostics import application_logs, model_io_log
from .domain import InputError, date_index, read_timestamp, timestamp, utc_now
from .mcp_tools import StardewToolset, _format_clock, _format_date_index
from .model_trace import model_stage
from .prompts_loader import load_prompt
from .sources import GameSource, ModelClient, SourceError, WikiSource
from .store import Store

log = logging.getLogger(__name__)

MCP_PROTOCOL_VERSION = "2025-03-26"
HIGH_VALUE_LOCATIONS = frozenset({
    "SeedShop",
    "AnimalShop",
    "ScienceHouse",
    "Blacksmith",
    "Mine",
    "SkullCavern",
})


class BridgeStatusPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    busy: bool = False
    session_id: str | None = None
    last_user_activity_ms: int | None = None


class BridgeEventPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    seq: int


def _jsonrpc_ok(req_id: Any, result: Any, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": req_id, "result": result}, headers=headers)


def _jsonrpc_err(req_id: Any, code: int, message: str, status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}},
        status_code=status_code,
    )


class CompanionCoordinator:
    """Owns domain tools, SL rollback, screenshot ring buffer, and proactive event queue."""

    def __init__(
        self,
        store: Store,
        game: GameSource,
        wiki: WikiSource,
        *,
        main: ModelClient | None = None,
        judge: ModelClient | None = None,
        proactive_prompt: str | Callable[[], str] | None = None,
        screenshot_dir: Path | None = None,
        poll_seconds: int = 30,
        expose_screenshot_tools: bool = False,
        now=utc_now,
    ):
        self.store = store
        self.game = game
        self.wiki = wiki
        self.main = main
        self.judge = judge
        self._proactive_prompt = proactive_prompt or load_prompt("proactive")
        self.screenshot_dir = screenshot_dir
        if self.screenshot_dir:
            self.screenshot_dir.mkdir(parents=True, exist_ok=True)
        self.poll_seconds = poll_seconds
        self.now = now

        self.quiet = False
        self.quiet_until = None
        self.proactive_revision = 0
        self.dsh_busy = False
        self.dsh_session_id: str | None = None
        self.last_user_activity = None

        self._active_save_id: str | None = None
        self._active_epoch: str | int | None = None
        self._last_obs = None
        self._last_screenshot_hash: str | None = None
        self._last_screenshot_at = None
        self._judged: set[str] = set()
        self._event_seq = 0
        self._events: list[dict[str, Any]] = []
        self._tasks: set[asyncio.Task] = set()

        self.toolset = StardewToolset(
            store,
            game,
            wiki,
            now=now,
            expose_screenshot_tools=expose_screenshot_tools,
            on_state_change=self._on_plan_or_pref_changed,
            on_control_quiet=self.control_quiet,
        )

    def spawn(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def shutdown(self) -> None:
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for client in (self.main, self.judge, self.wiki):
            closer = getattr(client, "aclose", None)
            if closer:
                await closer()
        self.store.close()

    def is_quiet(self) -> bool:
        if self.quiet and self.quiet_until and self.now() >= self.quiet_until:
            self.quiet, self.quiet_until = False, None
        return self.quiet

    def control_quiet(self, op: str, duration_minutes: int | None = None) -> dict[str, Any]:
        if op == "quiet":
            self.quiet = True
            self.quiet_until = (self.now() + timedelta(minutes=duration_minutes)) if duration_minutes else None
            self.proactive_revision += 1
            for notice in self.store.open_notices("opportunity"):
                self.store.revoke_notice(notice["id"], notice["attempt_version"])
            self._events = [
                ev for ev in self._events
                if ev["kind"] != "opportunity" or ev.get("delivered")
            ]
        else:
            self.quiet, self.quiet_until = False, None
            self.proactive_revision += 1
        return {
            "status": "ok",
            "quiet": self.is_quiet(),
            "quiet_until": timestamp(self.quiet_until) if self.quiet_until else None,
        }

    def update_bridge_status(self, payload: BridgeStatusPayload) -> dict[str, Any]:
        self.dsh_busy = payload.busy
        if payload.session_id:
            self.dsh_session_id = payload.session_id
        if payload.busy:
            self.last_user_activity = self.now()
        return {"ok": True, "dsh_busy": self.dsh_busy}

    def _push_event(self, kind: str, mode: str, text: str, *, save_id: str | None = None,
                    epoch: str | int | None = None, notice: dict | None = None,
                    metadata: dict | None = None) -> dict[str, Any]:
        self._event_seq += 1
        event = {
            "seq": self._event_seq,
            "kind": kind,
            "mode": mode,  # "followup" (wakes model & speaks) | "inject" (silent context delta)
            "text": text,
            "save_id": save_id,
            "epoch": str(epoch) if epoch is not None else None,
            "notice_id": notice["id"] if notice else None,
            "attempt_version": notice["attempt_version"] if notice else None,
            "revision": self.proactive_revision,
            "metadata": metadata or {},
            "created_at": timestamp(self.now()),
            "delivered": False,
        }
        self._events.append(event)
        if len(self._events) > 200:
            self._events = self._events[-200:]
        return event

    def _on_plan_or_pref_changed(self, domain_kind: str, obj: dict) -> None:
        if domain_kind == "goal" and obj.get("state") in {"completed", "cancelled"}:
            self.proactive_revision += 1

    def format_initial_brief(self) -> dict[str, Any]:
        brief = self.toolset._handle_brief(type("Args", (), {"save_profile_id": None})())
        lines = [f"[陪玩会话初始化上下文] 游戏连接状态：{brief['game_status']}"]
        prof = brief.get("save_profile")
        if prof:
            name = prof.get("player_name") or prof.get("display_name")
            clock_txt = prof.get("last_game_clock_text") or "未知"
            bal = prof.get("last_balance")
            bal_txt = f"{bal}G" if bal is not None else "未知"
            lines.append(f"当前存档：{name}（目录 {prof['directory_name']}，id={prof['id']}），上次记录：{clock_txt}，金币：{bal_txt}")
        else:
            saves = self.store.save_profiles()["items"]
            if saves:
                recent = saves[0]
                lines.append(
                    f"当前未进入存档；最近游玩存档为 {recent.get('player_name') or recent['display_name']}（id={recent['id']}）。"
                )
        prefs = brief.get("preferences") or []
        if prefs:
            pref_txt = "；".join(f"{p['key']}={p['value']}({p['scope']})" for p in prefs)
            lines.append(f"生效偏好：{pref_txt}")
        goals = brief.get("goals") or []
        if goals:
            g_txt = "；".join(
                f"{g['title']}[id={g['goal_id']}"
                + (f", 留款={g['constraints']['reserve_gold']}G" if g.get("constraints") else "")
                + (", 待回档确认" if g.get("needs_recheck") else "")
                + "]"
                for g in goals
            )
            lines.append(f"当前活跃目标：{g_txt}")
        rems = brief.get("reminders") or []
        if rems:
            r_txt = "；".join(f"{r['title']}[id={r['reminder_id']}]" for r in rems)
            lines.append(f"待触发提醒：{r_txt}")
        rechecks = brief.get("pending_rechecks") or []
        if rechecks:
            rc_txt = "、".join(f"{item['title']}(id={item['plan_id']})" for item in rechecks)
            lines.append(f"注意：以下目标因回档需向玩家确认是否恢复：{rc_txt}")
        return {
            "save_profile_id": prof["id"] if prof else None,
            "game_status": brief["game_status"],
            "brief_text": "\n".join(lines),
            "brief": brief,
        }

    def list_bridge_events(self, after: int = 0) -> dict[str, Any]:
        items = [ev for ev in self._events if ev["seq"] > after and not ev["delivered"]]
        return {"items": items, "next_cursor": self._event_seq}

    async def prepare_delivery(self, seq: int) -> dict[str, Any]:
        event = next((ev for ev in self._events if ev["seq"] == seq), None)
        if not event or event["delivered"]:
            return {"ready": False, "reason": "not_found_or_delivered"}
        if self.dsh_busy:
            return {"ready": False, "reason": "dsh_busy"}
        if event["mode"] == "inject":
            return {"ready": True}
        if event["kind"] == "opportunity":
            if self.is_quiet() or event["revision"] != self.proactive_revision:
                return {"ready": False, "reason": "revoked_or_quiet"}
            ident = self.game.identity()
            if ident.status != "loaded" or str(ident.generation) != str(event["epoch"]):
                return {"ready": False, "reason": "epoch_changed"}
            expected_loc = event["metadata"].get("location")
            if expected_loc:
                try:
                    obs = await self.game.observe(["location", "game_clock"], background=False)
                    if obs.data.get("location") != expected_loc:
                        return {"ready": False, "reason": "location_changed"}
                except SourceError:
                    return {"ready": False, "reason": "game_unavailable"}
        elif event["kind"] == "reminder" and event.get("notice_id"):
            notice = self.store.get_notice(event["notice_id"])
            if not notice or notice["state"] != "queued":
                return {"ready": False, "reason": "notice_closed"}
        return {"ready": True}

    def ack_delivery(self, seq: int) -> dict[str, Any]:
        event = next((ev for ev in self._events if ev["seq"] == seq), None)
        if not event:
            raise InputError("not_found", "未找到待确认事件。")
        if event["delivered"]:
            return {"ok": True, "already_delivered": True}
        if event.get("notice_id") and event.get("attempt_version"):
            try:
                self.store.ack_notice(
                    event["notice_id"],
                    event["attempt_version"],
                    scope=event.get("save_id"),
                    epoch=event.get("epoch"),
                    external_bridge=True,
                )
            except StoreError as err:
                if err.code not in {"conflict", "context_changed"}:
                    raise
        event["delivered"] = True
        return {"ok": True, "seq": seq}

    def _reconcile_reminders(self, scope: str | None, epoch: str | int | None, obs) -> bool:
        now = self.now()
        queued_any = False
        for plan in self.store.pending_reminders(include_suspended=True):
            own_scope = plan.get("save_profile_id")
            trigger = plan.get("trigger") or {}
            tkind = trigger.get("kind")
            is_wall = tkind == "wall_at"
            current_obs = obs if own_scope and own_scope == scope else None
            if self._is_expired(plan, current_obs, now):
                self.store.expire_reminder(
                    plan["id"], plan["version"],
                    game_clock=current_obs.data.get("game_clock") if current_obs else None,
                    load_epoch=epoch,
                )
                continue
            if plan["state"] != "pending":
                continue
            if not is_wall and (not own_scope or own_scope != scope):
                continue
            if not self._is_due(plan, current_obs, now):
                continue
            notice = self.store.queue_notice(
                "reminder",
                "reminder/" + plan["id"],
                "提醒：" + plan["title"],
                scope=own_scope,
                epoch=None if is_wall else epoch,
                plan_id=plan["id"],
                plan_version=plan["version"],
                evidence={"trigger": trigger},
                valid_until=(plan.get("expires") or {}).get("expires_at_utc"),
            )
            if notice and notice["state"] == "queued":
                already = any(ev.get("notice_id") == notice["id"] and ev.get("attempt_version") == notice["attempt_version"]
                              for ev in self._events)
                if not already:
                    self._push_event(
                        "reminder",
                        "followup",
                        f"[应用到期提醒] 请用简短自然的中文向玩家转达这条到期的提醒：{plan['title']}",
                        save_id=own_scope,
                        epoch=None if is_wall else epoch,
                        notice=notice,
                        metadata={"plan_id": plan["id"], "title": plan["title"]},
                    )
                    queued_any = True
        return queued_any

    @staticmethod
    def _is_expired(plan: dict, obs, now) -> bool:
        limit = plan.get("expires") or {}
        if limit.get("expires_at_utc") and now >= read_timestamp(limit["expires_at_utc"]):
            return True
        clock = obs.data.get("game_clock") if obs else None
        if not isinstance(clock, dict):
            return False
        idx = date_index(clock)
        trigger = plan.get("trigger") or {}
        if trigger.get("kind") in {"game_day", "game_at"} and idx > date_index(trigger):
            return True
        cutoff = limit.get("game_day")
        return bool(cutoff and idx > date_index(cutoff))

    @staticmethod
    def _is_due(plan: dict, obs, now) -> bool:
        trigger = plan.get("trigger") or {}
        kind = trigger.get("kind")
        if kind == "wall_at":
            due = trigger.get("due_at_utc")
            return bool(due and now >= read_timestamp(due))
        if not obs:
            return False
        if kind == "money_ge":
            bal = obs.data.get("balance")
            return type(bal) is int and bal >= trigger["min_gold"]
        clock = obs.data.get("game_clock")
        if not isinstance(clock, dict) or kind not in {"game_day", "game_at"}:
            return False
        if date_index(clock) != date_index(trigger):
            return False
        return kind == "game_day" or int(clock["time_hhmm"]) >= trigger["time_hhmm"]

    def _maybe_store_screenshot(self, save_id: str, epoch: str | int, obs, png_info, prev_obs) -> None:
        if not self.screenshot_dir or not png_info:
            return
        png_bytes, width, height, frame_hash = png_info
        if frame_hash == self._last_screenshot_hash:
            return
        prev_data = prev_obs.data if prev_obs else {}
        cur_data = obs.data
        prev_shop = (prev_data.get("shop") or {}).get("is_open")
        cur_shop = (cur_data.get("shop") or {}).get("is_open")
        prev_day = date_index(prev_data["game_clock"]) if isinstance(prev_data.get("game_clock"), dict) else None
        cur_day = date_index(cur_data["game_clock"]) if isinstance(cur_data.get("game_clock"), dict) else None
        significant_change = (
            prev_obs is None
            or prev_data.get("location") != cur_data.get("location")
            or prev_shop != cur_shop
            or prev_day != cur_day
        )
        elapsed = (self.now() - self._last_screenshot_at).total_seconds() if self._last_screenshot_at else 999
        if not significant_change and elapsed < max(15, self.poll_seconds):
            return
        save_folder = self.screenshot_dir / save_id
        save_folder.mkdir(parents=True, exist_ok=True)
        file_path = save_folder / f"{uuid4().hex[:16]}.png"
        file_path.write_bytes(png_bytes)
        res = self.store.save_screenshot_frame(
            save_id,
            file_path,
            frame_hash,
            len(png_bytes),
            width,
            height,
            load_epoch=epoch,
            game_clock=cur_data.get("game_clock"),
            location=cur_data.get("location"),
            max_keep=30,
        )
        for old_path in res.get("evicted_paths", []):
            with suppress(OSError):
                Path(old_path).unlink()
        self._last_screenshot_hash = frame_hash
        self._last_screenshot_at = self.now()

    def _detect_proactive_triggers(self, prev_obs, cur_obs) -> list[tuple[str, str]]:
        cur = cur_obs.data
        triggers: list[tuple[str, str]] = []
        loc = cur.get("location")
        prev_data = prev_obs.data if prev_obs else {}
        prev_loc = prev_data.get("location")
        cur_shop_open = bool((cur.get("shop") or {}).get("is_open"))
        prev_shop_open = bool((prev_data.get("shop") or {}).get("is_open"))
        if cur_shop_open and not prev_shop_open:
            triggers.append(("shop_opened", f"打开了商店界面（{loc or '未知地点'}）"))
        elif loc and loc != prev_loc and loc in HIGH_VALUE_LOCATIONS:
            triggers.append(("location_entered", f"进入了 {loc}"))
        cur_clock = cur.get("game_clock")
        prev_clock = prev_data.get("game_clock")
        if isinstance(cur_clock, dict):
            if isinstance(prev_clock, dict) and date_index(cur_clock) > date_index(prev_clock):
                triggers.append(("day_started", f"新的一天开始了（{_format_clock(cur_clock)}）"))
            if cur_clock.get("time_hhmm", 0) >= 2330 and loc and loc != "FarmHouse":
                triggers.append(("late_night", f"已到深夜 {_format_clock(cur_clock)}，玩家仍在 {loc}"))
        return triggers

    async def _evaluate_proactive(self, save_id: str, epoch: str | int, prev_obs, cur_obs) -> None:
        if self.is_quiet() or self.dsh_busy or not self.judge or not self.main:
            return
        if not self.judge.config.configured or not self.main.config.configured:
            return
        if self.store.open_notices("reminder"):
            return
        clock = cur_obs.data.get("game_clock")
        if not isinstance(clock, dict):
            return
        triggers = self._detect_proactive_triggers(prev_obs, cur_obs)
        goals = self.store.search_plans(save_id, kind="goal", states=["active"], limit=8)["items"]
        balance = cur_obs.data.get("balance")
        prev_balance = prev_obs.data.get("balance") if prev_obs else None
        if isinstance(balance, int) and isinstance(prev_balance, int):
            for g in goals:
                reserve = (g.get("constraints") or {}).get("reserve_gold")
                if isinstance(reserve, int) and prev_balance < reserve <= balance:
                    triggers.append(("budget_reached", f"金币刚攒够目标预算 {reserve}G"))
                    break
        if not triggers or not goals:
            return
        trigger_kind, trigger_desc = triggers[0]
        plan = goals[0]
        day_idx = date_index(clock)
        dedupe = f"opportunity/{save_id}/{day_idx}/{epoch}/{trigger_kind}/{plan['id']}/{plan['version']}"
        if dedupe in self._judged:
            return
        self._judged.add(dedupe)
        if self.store.notice_by_key(dedupe):
            return
        prefs = [
            {"key": p["key"], "value": p["value"]}
            for p in self.store.preferences(save_id)["items"]
            if p.get("effective") and p["key"] in {"proactivity_level", "proactivity", "reply_style", "陪玩频率"}
        ]
        short = {
            "event": trigger_desc,
            "location": cur_obs.data.get("location"),
            "balance": balance,
            "game_clock": _format_clock(clock),
            "goal": {
                "title": plan["title"],
                "constraints": plan.get("constraints"),
                "tag_codes": plan["tag_codes"],
            },
            "preferences": prefs,
        }
        revision = self.proactive_revision
        try:
            with model_stage(operation="judge"):
                if not await self.judge.should_start(short):
                    return
            if self.is_quiet() or self.dsh_busy or revision != self.proactive_revision:
                return
            proactive_text = self._proactive_prompt() if callable(self._proactive_prompt) else self._proactive_prompt
            with model_stage(operation="proactive"):
                resp = await self.main.complete([
                    {"role": "system", "content": proactive_text},
                    {"role": "user", "content": json.dumps(short, ensure_ascii=False)},
                ])
            text = (resp.get("content") or "").strip()
            if not text or resp.get("tool_calls"):
                return
            if self.is_quiet() or self.dsh_busy or revision != self.proactive_revision:
                return
            deadline = timestamp(self.now() + timedelta(seconds=max(self.poll_seconds, 60)))
            notice = self.store.queue_notice(
                "opportunity",
                dedupe,
                text[:450],
                scope=save_id,
                epoch=epoch,
                conversation_id=None,
                plan_id=plan["id"],
                plan_version=plan["version"],
                evidence={"event": trigger_desc, "location": cur_obs.data.get("location"), "game_clock": clock},
                valid_until=deadline,
                conditions={"location": cur_obs.data.get("location")},
                external_bridge=True,
            )
            if notice and notice["state"] == "queued":
                self._push_event(
                    "opportunity",
                    "followup",
                    f"[主动陪玩时机] {trigger_desc}（关联目标：{plan['title']}）。请顺势说一句简短自然的提示：{text[:200]}",
                    save_id=save_id,
                    epoch=epoch,
                    notice=notice,
                    metadata={"location": cur_obs.data.get("location"), "trigger_kind": trigger_kind},
                )
        except SourceError as err:
            log.debug("主动判定跳过：%s", err.code)

    async def poll_once(self) -> dict[str, Any]:
        ident = self.game.identity()
        profile = self.store.register_save(ident.directory_name) if ident.directory_name else None
        save_id = profile["id"] if profile else None

        if ident.status != "loaded" or not save_id:
            self._reconcile_reminders(None, None, None)
            if self._active_epoch is not None and ident.status == "title":
                self._active_epoch = None
                self._last_obs = None
            return {"status": ident.status, "save_id": None}

        try:
            obs, png_info, player_name = await self.game.observe_with_screenshot(
                ["location", "game_clock", "balance", "shop"], background=True
            )
        except SourceError as err:
            self._reconcile_reminders(None, None, None)
            return {"status": "unavailable", "reason": err.code}

        clock = obs.data.get("game_clock")
        epoch = obs.identity.generation
        prev_obs = self._last_obs if (self._active_save_id == save_id and self._active_epoch == epoch) else None

        if self._active_save_id and self._active_save_id != save_id:
            self._push_event(
                "save_changed",
                "inject",
                f"[系统状态切换] 玩家已从之前存档切换到新存档 {player_name or profile['directory_name']}（id={save_id}）。请重新使用新存档上下文。",
                save_id=save_id,
                epoch=epoch,
            )
            self._last_screenshot_hash = None

        cursor_res = self.store.update_save_cursor(
            save_id,
            epoch,
            clock,
            player_name=player_name,
            balance=obs.data.get("balance"),
            location=obs.data.get("location"),
            observed_at=obs.observed_at,
        )
        rollback_info = None
        if cursor_res["rollback_detected"] and isinstance(clock, dict):
            rollback_info = self.store.rollback_save_timeline(save_id, epoch, clock)
            parts = [
                f"[回档边界提示] 检测到玩家重新加载存档并回到 {_format_clock(clock)}，此前实时状态已作废，后续涉及实时状态必须重新调用 observe_game。"
            ]
            if rollback_info["rolled_back_reminders"]:
                names = "、".join(r["title"] for r in rollback_info["rolled_back_reminders"])
                parts.append(f"以下游戏内提醒已自动恢复待触发：{names}。")
            if rollback_info["recheck_goals"]:
                names = "、".join(f"{g['title']}(id={g['plan_id']})" for g in rollback_info["recheck_goals"])
                parts.append(f"以下目标在回档前刚标为完成，请适时向玩家确认是否恢复（确认后调 save_goal(op='confirm_rollback')）：{names}。")
            if rollback_info["date_check_reminders"]:
                names = "、".join(r["title"] for r in rollback_info["date_check_reminders"])
                parts.append(f"以下跨天新建的提醒请顺便核对触发日期：{names}。")
            self._push_event(
                "rollback",
                "followup" if (rollback_info["recheck_goals"] or rollback_info["date_check_reminders"]) else "inject",
                " ".join(parts),
                save_id=save_id,
                epoch=epoch,
                metadata=rollback_info,
            )

        self._active_save_id = save_id
        self._active_epoch = epoch
        self._last_obs = obs

        self._maybe_store_screenshot(save_id, epoch, obs, png_info, prev_obs)
        self._reconcile_reminders(save_id, epoch, obs)
        await self._evaluate_proactive(save_id, epoch, prev_obs, obs)
        return {"status": "ok", "save_id": save_id, "rollback": rollback_info}

    async def observer_loop(self) -> None:
        while True:
            try:
                await self.poll_once()
            except Exception as err:
                log.warning("陪玩后台观察异常：%s", type(err).__name__)
            await asyncio.sleep(self.poll_seconds)

    async def handle_mcp_message(self, payload: dict[str, Any]) -> tuple[dict[str, Any] | None, int, dict[str, str] | None]:
        if not isinstance(payload, dict) or payload.get("jsonrpc") != "2.0":
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid JSON-RPC request"}}, 400, None
        method = payload.get("method")
        req_id = payload.get("id")
        params = payload.get("params") or {}

        # Notifications do not expect a JSON-RPC result body.
        if req_id is None:
            return None, 202, None

        if method == "initialize":
            session_id = uuid4().hex
            result = {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "stardew-partner", "version": "0.2.0"},
                "instructions": (
                    "星露谷陪玩领域服务：实时游戏信息通过 observe_game 获取；目标、提醒、偏好使用 "
                    "save_goal / create_reminder / update_reminder / set_preference 管理；"
                    "原版物品价格与百科机制通过 wiki_search / wiki_read_page 查证。"
                ),
            }
            return {"jsonrpc": "2.0", "id": req_id, "result": result}, 200, {"Mcp-Session-Id": session_id}

        if method == "ping":
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}, 200, None

        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": self.toolset.list_tools()}}, 200, None

        if method == "tools/call":
            tool_name = params.get("name")
            arguments = params.get("arguments")
            if not isinstance(tool_name, str):
                return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "Missing tool name"}}, 200, None
            tool_res = await self.toolset.call_tool(tool_name, arguments if isinstance(arguments, dict) else {})
            return {"jsonrpc": "2.0", "id": req_id, "result": tool_res}, 200, None

        if method == "resources/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"resources": []}}, 200, None

        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}, 200, None


def data_directory(config: Settings | None = None) -> Path:
    configured = (config or load_config()).server.data_dir
    if configured:
        return Path(configured).expanduser()
    local = Path.home() / "Library" / "Application Support" / "StardewPartner"
    import os
    appdata = os.getenv("LOCALAPPDATA")
    return Path(appdata) / "StardewPartner" if appdata else local


def build_coordinator(directory: Path, config: Settings | None = None, *, prompt_path: Path | None = None) -> CompanionCoordinator:
    config = config or load_config()
    directory.mkdir(parents=True, exist_ok=True)
    if prompt_path is None:
        prompt_settings = config.prompts.resolved()
        def prompts():
            return prompt_settings
    else:
        prompts = watch_prompts(prompt_path, config.prompts)
    game = GameSource(
        log_path=Path(config.game.smapi_log).expanduser() if config.game.smapi_log else None,
        port=config.game.port,
        timeout=config.game.timeout,
        probe_timeout=config.game.probe_timeout,
    )
    judge_cfg = config.judge.client_config()
    main_cfg = config.main.client_config()
    return CompanionCoordinator(
        Store(directory / "stardew-partner.sqlite3"),
        game,
        WikiSource(directory / "wiki-cache", timeout=config.wiki.timeout),
        main=ModelClient(main_cfg) if main_cfg.configured else None,
        judge=ModelClient(judge_cfg, judge_prompt=lambda: prompts()["judge"]) if judge_cfg.configured else None,
        proactive_prompt=lambda: prompts()["proactive"],
        screenshot_dir=directory / "screenshots",
        poll_seconds=config.game.poll_seconds,
        expose_screenshot_tools=False,
    )


def create_companion_app(
    coordinator: CompanionCoordinator | None = None,
    *,
    data_dir: Path | None = None,
    background: bool = True,
    config: Settings | None = None,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        with ExitStack() as stack:
            service = coordinator
            if service is None:
                settings = config or load_config()
                directory = data_dir or data_directory(settings)
                log_dir = Path(settings.logging.directory).expanduser() if settings.logging.directory else directory / "logs"
                stack.enter_context(application_logs(settings.logging, log_dir))
                if settings.logging.model_trace:
                    stack.enter_context(model_io_log(settings.logging, log_dir))
                service = build_coordinator(directory, settings, prompt_path=CONFIG_PATH)
            app.state.coordinator = service
            try:
                if background:
                    service.spawn(service.observer_loop())
                yield
            finally:
                await service.shutdown()

    app = FastAPI(title="星露谷陪玩领域与 MCP 服务", version="0.2.0", lifespan=lifespan)

    def svc(request: Request) -> CompanionCoordinator:
        return request.app.state.coordinator

    @app.get("/health")
    async def health():
        return {"status": "ok"}

    @app.post("/mcp")
    async def mcp_post(request: Request):
        body = await request.json()
        coord = svc(request)
        if isinstance(body, list):
            responses = []
            headers = None
            for item in body:
                res, status, hdr = await coord.handle_mcp_message(item)
                if hdr:
                    headers = hdr
                if res is not None:
                    responses.append(res)
            if not responses:
                return Response(status_code=202)
            return JSONResponse(responses, headers=headers)
        res, status, headers = await coord.handle_mcp_message(body)
        if res is None:
            return Response(status_code=status, headers=headers)
        return JSONResponse(res, status_code=status, headers=headers)

    @app.get("/mcp")
    async def mcp_get():
        return Response(status_code=405)

    @app.delete("/mcp")
    async def mcp_delete():
        return Response(status_code=200)

    @app.get("/bridge/brief")
    async def bridge_brief(request: Request):
        return svc(request).format_initial_brief()

    @app.get("/bridge/events")
    async def bridge_events(request: Request, after: int = Query(0, ge=0)):
        return svc(request).list_bridge_events(after=after)

    @app.post("/bridge/ready")
    async def bridge_ready(request: Request, payload: BridgeEventPayload):
        return await svc(request).prepare_delivery(payload.seq)

    @app.post("/bridge/ack")
    async def bridge_ack(request: Request, payload: BridgeEventPayload):
        try:
            return svc(request).ack_delivery(payload.seq)
        except InputError as err:
            return JSONResponse({"ok": False, "code": err.code, "message": err.message}, status_code=404)

    @app.post("/bridge/status")
    async def bridge_status(request: Request, payload: BridgeStatusPayload):
        return svc(request).update_bridge_status(payload)

    return app


def main() -> None:
    import os
    config = load_config()
    port = int(os.getenv("STARDEW_COMPANION_PORT", str(config.server.port)))
    uvicorn.run(create_companion_app(config=config), host="127.0.0.1", port=port, workers=1)


if __name__ == "__main__":
    main()
