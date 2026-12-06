"""Flattened Phase 1 MCP tool definitions and execution handlers."""

from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import datetime, time, timedelta
import json
from pathlib import Path
import re
from typing import Annotated, Any, Literal
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .domain import (
    InputError,
    SEASONS,
    Tag,
    date_index,
    game_hhmm,
    normalize_schedule,
    timestamp,
    utc_now,
)
from .sources import GameIdentity, SourceError
from .store import StoreError

STANDARD_PREFERENCE_SCOPES: dict[str, Literal["global", "save"] | None] = {
    "proactivity_level": "global",
    "reply_style": "global",
    "spoiler_policy": "global",
    "addressing": "global",
    "playstyle_focus": "save",
    "custom": None,
}

PreferenceKey = Literal[
    "proactivity_level",
    "reply_style",
    "spoiler_policy",
    "addressing",
    "playstyle_focus",
    "custom",
]
GameFieldArg = Literal["balance", "inventory", "game_clock", "location", "shop", "crops", "farm"]


class ToolInput(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CompanionBriefArgs(ToolInput):
    save_profile_id: str | None = Field(
        default=None,
        description="可选：未连接实时游戏时，指定要查看的存档 ID（可先通过 list_saves 获取）。",
    )


class ListSavesArgs(ToolInput):
    pass


class ObserveGameArgs(ToolInput):
    fields: Annotated[list[GameFieldArg], Field(min_length=1, max_length=7)] = Field(
        default=["balance", "game_clock", "location", "inventory"],
        description="按需读取的实时游戏字段：balance(金币), game_clock(日期时间), location(位置), inventory(背包), shop(商店菜单), crops(当前地图作物), farm(农场建筑)。",
    )


class WikiSearchArgs(ToolInput):
    query: Annotated[str, Field(min_length=1, max_length=120)]
    language: Literal["zh", "en"] | None = None
    limit: Annotated[int, Field(ge=1, le=10)] = 5


class WikiReadArgs(ToolInput):
    page_ref: Annotated[str, Field(min_length=1, max_length=850)]
    section: str | None = None


class SaveGoalArgs(ToolInput):
    op: Literal["create", "update", "complete", "pause", "resume", "cancel", "confirm_rollback"]
    scope: Literal["global", "save"] | None = Field(
        default=None,
        description="创建目标时必填：save 表示绑定当前/指定存档，global 表示跨存档通用。",
    )
    goal_id: str | None = Field(
        default=None,
        description="修改、完成、暂停、恢复、取消或确认回滚时填写对应目标 ID（可从记忆摘要读取）。",
    )
    title: Annotated[str, Field(min_length=1, max_length=120)] | None = None
    reserve_gold: Annotated[int, Field(ge=0, le=2_147_483_647)] | None = Field(
        default=None,
        description="仅当玩家明确说出预算/保留金币数额时填写。",
    )
    tags: Annotated[list[Tag], Field(max_length=11)] | None = None
    save_profile_id: str | None = Field(
        default=None,
        description="仅当游戏未启动/在标题页且 scope='save' 时，需显式指定目标存档 ID。",
    )
    rollback_action: Literal["restore", "keep"] | None = Field(
        default=None,
        description="当 op='confirm_rollback' 时指定：restore=恢复为进行中，keep=保持已完成。",
    )
    source_utterance: str | None = Field(
        default=None,
        description="触发本条操作的用户原意摘要，仅用于审计留档。",
    )


class CreateReminderArgs(ToolInput):
    title: Annotated[str, Field(min_length=1, max_length=120)]
    scope: Literal["global", "save"] = Field(
        description="游戏内日期/时间/金币提醒必须选 save；现实时间提醒可选 global 或 save。",
    )
    trigger_type: Literal["game_day", "game_time", "gold_reached", "wall_time"]
    relative_days: Annotated[int, Field(ge=0, le=3660)] | None = Field(
        default=None,
        description="相对天数：0=今天，1=明天，2=后天（用于 game_day / game_time / wall_time）。",
    )
    season: Literal["spring", "summer", "fall", "winter"] | None = None
    day: Annotated[int, Field(ge=1, le=28)] | None = None
    year: Annotated[int, Field(ge=1)] | None = None
    game_hhmm: str | None = Field(
        default=None,
        description="游戏时刻，格式 HH:MM（06:00 至次日 02:00，例如 09:00 或 23:30）。",
    )
    target_gold: Annotated[int, Field(ge=0, le=2_147_483_647)] | None = Field(
        default=None,
        description="当 trigger_type='gold_reached' 时填写目标金币数。",
    )
    wall_time_iso: str | None = Field(
        default=None,
        description="当 trigger_type='wall_time' 时填写本地日期时刻或 ISO8601（如 2026-12-06T22:00 或 22:00）。",
    )
    goal_id: str | None = None
    save_profile_id: str | None = None
    source_utterance: str | None = None


class UpdateReminderArgs(ToolInput):
    reminder_id: str
    op: Literal["cancel", "pause", "resume", "reschedule"]
    title: Annotated[str, Field(min_length=1, max_length=120)] | None = None
    trigger_type: Literal["game_day", "game_time", "gold_reached", "wall_time"] | None = None
    relative_days: Annotated[int, Field(ge=0, le=3660)] | None = None
    season: Literal["spring", "summer", "fall", "winter"] | None = None
    day: Annotated[int, Field(ge=1, le=28)] | None = None
    year: Annotated[int, Field(ge=1)] | None = None
    game_hhmm: str | None = None
    target_gold: Annotated[int, Field(ge=0, le=2_147_483_647)] | None = None
    wall_time_iso: str | None = None
    source_utterance: str | None = None


class SetPreferenceArgs(ToolInput):
    op: Literal["set", "revoke"] = "set"
    key: PreferenceKey
    custom_key: Annotated[str, Field(min_length=1, max_length=60)] | None = Field(
        default=None,
        description="当 key='custom' 时填写具体偏好键名。",
    )
    value: str | bool | None = Field(
        default=None,
        description="偏好值；op='set' 时必填。",
    )
    scope: Literal["global", "save"] | None = Field(
        default=None,
        description="proactivity_level/reply_style/spoiler_policy/addressing 固定为 global；playstyle_focus 固定为 save。",
    )
    save_profile_id: str | None = None
    source_utterance: str | None = None


class CompanionControlArgs(ToolInput):
    op: Literal["quiet", "unquiet"]
    duration_minutes: Annotated[int, Field(ge=1, le=1440)] | None = Field(
        default=None,
        description="安静时长（分钟）；省略则持续到解除或本次会话结束。",
    )


class HistorySearchArgs(ToolInput):
    query: Annotated[str, Field(min_length=1, max_length=120)]
    limit: Annotated[int, Field(ge=1, le=10)] = 5
    save_profile_id: str | None = None


class ListScreenshotsArgs(ToolInput):
    limit: Annotated[int, Field(ge=1, le=20)] = 8
    save_profile_id: str | None = None


class GetScreenshotArgs(ToolInput):
    target: str = Field(
        default="current",
        description="填 'current' 获取实时画面截图，或填 list_screenshots 返回的截图 id。",
    )
    save_profile_id: str | None = None


def _clean_schema(node: Any) -> Any:
    if isinstance(node, dict):
        node.pop("title", None)
        if node.get("default") is None:
            node.pop("default", None)
        for child in node.values():
            _clean_schema(child)
    elif isinstance(node, list):
        for child in node:
            _clean_schema(child)
    return node


def _normalize_hhmm(raw: str | None) -> str:
    if not raw or not isinstance(raw, str):
        raise InputError("invalid_input", "请提供游戏时刻，格式如 09:00。")
    cleaned = raw.strip()
    if re.fullmatch(r"\d{3,4}", cleaned):
        val = int(cleaned)
        cleaned = f"{val // 100:02d}:{val % 100:02d}"
    if not re.fullmatch(r"\d{2}:\d{2}", cleaned):
        raise InputError("invalid_input", "时刻格式应为 HH:MM（如 09:00）。")
    return cleaned


def _parse_wall_trigger(raw: str | None, relative_days: int | None, timezone: str, now_dt: datetime) -> dict:
    from .domain import RelativeDate, WallDate, WallTrigger

    zone = ZoneInfo(timezone)
    local_now = now_dt.astimezone(zone)
    if raw:
        text = raw.strip()
        # Handle "HH:MM" shorthand combined with relative_days (default today/tomorrow).
        if re.fullmatch(r"\d{1,2}:\d{2}", text):
            hh, mm = map(int, text.split(":"))
            rel = 0 if relative_days is None else relative_days
            target_date = local_now.date() + timedelta(days=rel)
            if relative_days is None and datetime.combine(target_date, time(hh, mm), zone) <= local_now:
                target_date += timedelta(days=1)
            return WallTrigger(
                kind="wall_at",
                date_spec=WallDate(year=target_date.year, month=target_date.month, day=target_date.day),
                local_hhmm=f"{hh:02d}:{mm:02d}",
                timezone=timezone,
            ).model_dump()
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError as err:
            raise InputError("invalid_input", "现实时间格式无效，请使用如 2026-12-06T21:30 或 21:30。") from err
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=zone)
        local_dt = dt.astimezone(zone)
        return WallTrigger(
            kind="wall_at",
            date_spec=WallDate(year=local_dt.year, month=local_dt.month, day=local_dt.day),
            local_hhmm=f"{local_dt.hour:02d}:{local_dt.minute:02d}",
            timezone=zone.key,
        ).model_dump()
    if relative_days is not None:
        return WallTrigger(
            kind="wall_at",
            date_spec=RelativeDate(relative_days=relative_days),
            local_hhmm=f"{local_now.hour:02d}:{local_now.minute:02d}",
            timezone=timezone,
        ).model_dump()
    raise InputError("clarification_required", "请提供具体的现实提醒时间。")


def _build_trigger_spec(args: CreateReminderArgs | UpdateReminderArgs, timezone: str,
                        now_dt: datetime, clock: dict | None):
    from .domain import GameAtTrigger, GameDate, GameDayTrigger, MoneyTrigger, RelativeDate

    kind = args.trigger_type
    if kind == "gold_reached":
        if args.target_gold is None:
            raise InputError("clarification_required", "请提供要触发提醒的目标金币金额。")
        return MoneyTrigger(kind="money_ge", min_gold=args.target_gold)
    if kind == "wall_time":
        raw_wall = _parse_wall_trigger(args.wall_time_iso, args.relative_days, timezone, now_dt)
        from .domain import WallTrigger
        return WallTrigger.model_validate(raw_wall)
    if args.relative_days is not None:
        date_spec = RelativeDate(relative_days=args.relative_days)
    elif args.season and args.day:
        year = args.year or (clock.get("year") if isinstance(clock, dict) else None)
        if not year:
            raise InputError("clarification_required", "游戏未连接且未提供年份，请说明是第几年或先进入游戏。")
        date_spec = GameDate(year=int(year), season=args.season, day=args.day)
    else:
        raise InputError("clarification_required", "请明确提醒的游戏日期（相对天数如明天，或具体季节与日期）。")
    if kind == "game_day":
        return GameDayTrigger(kind="game_day", date_spec=date_spec)
    return GameAtTrigger(kind="game_at", date_spec=date_spec, game_hhmm=_normalize_hhmm(args.game_hhmm))


def _format_clock(clock: dict | None) -> str | None:
    if not isinstance(clock, dict) or "year" not in clock:
        return None
    season_zh = {"spring": "春", "summer": "夏", "fall": "秋", "winter": "冬"}.get(
        str(clock.get("season", "")).lower(), clock.get("season", "")
    )
    hhmm = clock.get("time_hhmm")
    time_part = f" {int(hhmm) // 100:02d}:{int(hhmm) % 100:02d}" if isinstance(hhmm, int) else ""
    return f"第{clock['year']}年{season_zh}{clock['day']}日{time_part}"


def _format_date_index(day_index: int | None, time_hhmm: int | None = None) -> str | None:
    if day_index is None or day_index < 0:
        return None
    year, rem = divmod(day_index, 112)
    season_idx, day = divmod(rem, 28)
    season_zh = ("春", "夏", "秋", "冬")[season_idx]
    time_part = f" {time_hhmm // 100:02d}:{time_hhmm % 100:02d}" if isinstance(time_hhmm, int) else ""
    return f"第{year + 1}年{season_zh}{day + 1}日{time_part}"


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    model: type[ToolInput]
    requires_vision: bool = False


TOOL_SPECS: tuple[ToolSpec, ...] = (
    ToolSpec(
        "get_companion_brief",
        "获取当前存档身份、玩家长期偏好、活跃目标、待触发提醒以及回档待确认事项的轻量摘要。不消耗实时游戏锁。",
        CompanionBriefArgs,
    ),
    ToolSpec(
        "list_saves",
        "列出本机已记录过的所有星露谷存档（含存档目录名、角色名、上次记录时间与金币）。未进入游戏时用于确认存档归属。",
        ListSavesArgs,
    ),
    ToolSpec(
        "observe_game",
        "实时查询当前运行中的星露谷存档状态（金币、位置、时间、背包、商店菜单、当前地图作物、农场建筑）。若游戏未开或标题页，则返回原因与最近缓存档案。",
        ObserveGameArgs,
    ),
    ToolSpec(
        "wiki_search",
        "搜索星露谷官方 Wiki（中英文站点）以定位物品价格、NPC 喜好、节日、配方与机制页面。",
        WikiSearchArgs,
    ),
    ToolSpec(
        "wiki_read_page",
        "读取星露谷官方 Wiki 页面的正文与表格。page_ref 必须来自 wiki_search 结果或官方 Wiki 页面 URL。",
        WikiReadArgs,
    ),
    ToolSpec(
        "save_goal",
        "创建、修改、完成、暂停、恢复、取消目标，或确认 SL 回档后的目标恢复。无需传版本号。仅用户明确表达预算金额时填 reserve_gold。",
        SaveGoalArgs,
    ),
    ToolSpec(
        "create_reminder",
        "创建一次性提醒（支持游戏天数、游戏时刻、攒够金币或现实时间）。例如“明天提醒我收菜”传 trigger_type='game_day', relative_days=1, scope='save'。",
        CreateReminderArgs,
    ),
    ToolSpec(
        "update_reminder",
        "取消、暂停、恢复或改期一条已有提醒。传入 reminder_id 与 op 即可，无需版本号。",
        UpdateReminderArgs,
    ),
    ToolSpec(
        "set_preference",
        "保存或撤销玩家的长期偏好。沟通习惯/主动频率/剧透策略等使用标准 key（proactivity_level, reply_style, spoiler_policy, addressing 固定 global；playstyle_focus 固定 save）。",
        SetPreferenceArgs,
    ),
    ToolSpec(
        "companion_control",
        "响应玩家“安静一会/别插话”或“恢复陪玩提示”的运行时指令。仅暂停主动闲聊插话，用户明确设置的到期提醒仍会送达。",
        CompanionControlArgs,
    ),
    ToolSpec(
        "history_search",
        "按关键词检索过往保存的计划、操作记录或历史对话消息。",
        HistorySearchArgs,
    ),
    ToolSpec(
        "list_screenshots",
        "列出当前存档最近缓存的游戏截图索引（含截图 id、游戏时间与地点）。",
        ListScreenshotsArgs,
        requires_vision=True,
    ),
    ToolSpec(
        "get_screenshot",
        "获取当前游戏实时画面截图，或根据 screenshot_id 读取历史缓存截图。",
        GetScreenshotArgs,
        requires_vision=True,
    ),
)
TOOL_SPEC_MAP = {spec.name: spec for spec in TOOL_SPECS}


class StardewToolset:
    """Domain executor backing both MCP endpoints and local diagnostics."""

    def __init__(self, store, game, wiki, *, now=utc_now, expose_screenshot_tools: bool = False,
                 on_state_change=None, on_control_quiet=None):
        self.store = store
        self.game = game
        self.wiki = wiki
        self.now = now
        self.expose_screenshot_tools = expose_screenshot_tools
        self.on_state_change = on_state_change
        self.on_control_quiet = on_control_quiet
        self._last_clock: dict[str, tuple[str | int, dict]] = {}

    def list_tools(self) -> list[dict]:
        items = []
        for spec in TOOL_SPECS:
            if spec.requires_vision and not self.expose_screenshot_tools:
                continue
            schema = _clean_schema(spec.model.model_json_schema())
            items.append({
                "name": spec.name,
                "description": spec.description,
                "inputSchema": schema,
            })
        return items

    def _active_identity(self) -> tuple[GameIdentity, dict | None]:
        ident = self.game.identity()
        if not ident.directory_name:
            return ident, None
        profile = self.store.register_save(ident.directory_name)
        return ident, profile

    def _resolve_save_scope(self, requested_scope: str | None, explicit_save_id: str | None) -> tuple[str | None, str | None]:
        ident, active_profile = self._active_identity()
        active_id = active_profile["id"] if active_profile else None
        if requested_scope == "global":
            return active_id, None
        if explicit_save_id:
            profiles = self.store.save_profiles()["items"]
            if not any(item["id"] == explicit_save_id for item in profiles):
                raise InputError("not_found", f"未找到存档 {explicit_save_id}，请先调用 list_saves 查看可用存档。")
            return explicit_save_id, ident.generation if active_id == explicit_save_id else None
        if active_id and ident.status == "loaded":
            return active_id, ident.generation
        if requested_scope == "save":
            saves = self.store.save_profiles()["items"]
            if not saves:
                raise InputError("clarification_required", "当前未进入游戏且本机尚无存档记录，请先进入游戏存档或改用 global 范围。")
            summary = "、".join(f"{s['display_name']}(id={s['id']})" for s in saves[:5])
            raise InputError(
                "clarification_required",
                f"当前未连接实时游戏存档，请先向玩家确认要操作哪个存档并传入 save_profile_id。可选存档：{summary}",
            )
        return None, None

    def _timezone(self) -> str:
        items = self.store.settings()["items"]
        return next((item["value"] for item in items if item["key"] == "timezone"), "Asia/Shanghai")

    async def _current_clock(self, save_id: str | None, epoch: str | int | None) -> dict | None:
        if not save_id:
            return None
        cached = self._last_clock.get(save_id)
        if cached and cached[0] == epoch:
            return cached[1]
        ident = self.game.identity()
        if ident.status == "loaded":
            try:
                view = await self.game.observe(["game_clock"])
                clock = view.data.get("game_clock")
                if isinstance(clock, dict):
                    self._last_clock[save_id] = (view.identity.generation, clock)
                    return clock
            except SourceError:
                pass
        return None

    async def call_tool(self, name: str, arguments: dict | None) -> dict:
        spec = TOOL_SPEC_MAP.get(name)
        if not spec:
            return self._error_result("invalid_input", f"未知工具：{name}")
        if spec.requires_vision and not self.expose_screenshot_tools:
            return self._error_result("unavailable", "当前阶段未接入视觉能力，暂不开放截图查看工具。")
        try:
            args = spec.model.model_validate(arguments or {})
            payload = await self._dispatch(name, args)
            if name == "get_screenshot" and isinstance(payload, dict) and payload.get("image_base64"):
                b64 = payload.pop("image_base64")
                return {
                    "content": [
                        {"type": "text", "text": json.dumps(payload, ensure_ascii=False)},
                        {"type": "image", "data": b64, "mimeType": payload.get("mime_type", "image/png")},
                    ],
                    "isError": False,
                }
            return {
                "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
                "isError": False,
            }
        except ValidationError as err:
            fields = [".".join(map(str, item["loc"])) for item in err.errors(include_input=False)]
            return self._error_result("invalid_input", f"参数校验失败，请检查：{', '.join(fields)}")
        except (InputError, SourceError, StoreError) as err:
            return self._error_result(getattr(err, "code", "invalid_input"), str(err))

    async def call_tool_raw(self, name: str, arguments: dict | None) -> dict:
        """Internal helper returning structured dict for tests & bridge endpoints."""
        res = await self.call_tool(name, arguments)
        if res.get("content") and res["content"][0].get("type") == "text":
            return json.loads(res["content"][0]["text"])
        return res

    @staticmethod
    def _error_result(code: str, message: str) -> dict:
        return {
            "content": [{"type": "text", "text": json.dumps({"status": "error", "code": code, "message": message}, ensure_ascii=False)}],
            "isError": True,
        }

    async def _dispatch(self, name: str, args: ToolInput) -> Any:
        if name == "list_saves":
            return self._handle_list_saves()
        if name == "get_companion_brief":
            return self._handle_brief(args)  # type: ignore[arg-type]
        if name == "observe_game":
            return await self._handle_observe(args)  # type: ignore[arg-type]
        if name == "wiki_search":
            return await self.wiki.search(args.query, args.language, args.limit)  # type: ignore[attr-defined]
        if name == "wiki_read_page":
            return await self.wiki.read_page(args.page_ref, args.section)  # type: ignore[attr-defined]
        if name == "save_goal":
            return await self._handle_save_goal(args)  # type: ignore[arg-type]
        if name == "create_reminder":
            return await self._handle_create_reminder(args)  # type: ignore[arg-type]
        if name == "update_reminder":
            return await self._handle_update_reminder(args)  # type: ignore[arg-type]
        if name == "set_preference":
            return await self._handle_set_preference(args)  # type: ignore[arg-type]
        if name == "companion_control":
            return self._handle_companion_control(args)  # type: ignore[arg-type]
        if name == "history_search":
            return self._handle_history_search(args)  # type: ignore[arg-type]
        if name == "list_screenshots":
            return self._handle_list_screenshots(args)  # type: ignore[arg-type]
        if name == "get_screenshot":
            return await self._handle_get_screenshot(args)  # type: ignore[arg-type]
        raise InputError("invalid_input", f"未实现工具：{name}")

    def _handle_list_saves(self) -> dict:
        ident, active = self._active_identity()
        items = []
        for row in self.store.save_profiles()["items"]:
            items.append({
                "save_profile_id": row["id"],
                "directory_name": row["directory_name"],
                "player_name": row.get("player_name") or row["display_name"],
                "is_current_loaded": bool(active and active["id"] == row["id"] and ident.status == "loaded"),
                "last_game_clock": _format_date_index(row.get("last_game_date_index"), row.get("last_game_time_hhmm")),
                "last_balance": row.get("last_balance"),
                "last_location": row.get("last_location"),
                "updated_at": row["updated_at"],
            })
        return {"game_status": ident.status, "items": items}

    def _handle_brief(self, args: CompanionBriefArgs) -> dict:
        ident, active = self._active_identity()
        target_save = args.save_profile_id or (active["id"] if active and ident.status == "loaded" else None)
        brief = self.store.companion_brief(target_save)
        prof = brief.get("save_profile")
        if prof:
            prof["last_game_clock_text"] = _format_date_index(
                prof.get("last_game_date_index"), prof.get("last_game_time_hhmm")
            )
        return {
            "game_status": ident.status,
            "current_loaded_save_id": active["id"] if active and ident.status == "loaded" else None,
            "current_epoch": str(ident.generation) if ident.status == "loaded" else None,
            **brief,
        }

    async def _handle_observe(self, args: ObserveGameArgs) -> dict:
        ident, profile = self._active_identity()
        if ident.status != "loaded" or not profile:
            saves = self._handle_list_saves()["items"]
            return {
                "status": "offline",
                "game_status": ident.status,
                "message": "当前游戏处于标题界面" if ident.status == "title" else "当前未检测到已进入的星露谷存档（游戏可能未启动或未读档）。",
                "cached_saves": saves[:5],
            }
        try:
            obs, _, player_name = await self.game.observe_with_screenshot(args.fields, background=False)
        except SourceError as err:
            brief = self.store.companion_brief(profile["id"])
            return {
                "status": "unavailable",
                "game_status": ident.status,
                "save_profile_id": profile["id"],
                "message": str(err),
                "cached_save_profile": brief.get("save_profile"),
            }
        clock = obs.data.get("game_clock")
        if isinstance(clock, dict):
            self._last_clock[profile["id"]] = (obs.identity.generation, clock)
        cursor_info = self.store.update_save_cursor(
            profile["id"],
            obs.identity.generation,
            clock,
            player_name=player_name,
            balance=obs.data.get("balance"),
            location=obs.data.get("location"),
            observed_at=obs.observed_at,
        )
        rollback_info = None
        if cursor_info["rollback_detected"] and isinstance(clock, dict):
            rollback_info = self.store.rollback_save_timeline(profile["id"], obs.identity.generation, clock)
        result: dict[str, Any] = {
            "status": "ok",
            "save_profile_id": profile["id"],
            "directory_name": profile["directory_name"],
            "player_name": player_name,
            "epoch": str(obs.identity.generation),
            "observed_at": obs.observed_at,
            "fields": obs.data,
            "missing": obs.missing,
        }
        if isinstance(clock, dict):
            result["game_clock_text"] = _format_clock(clock)
        if rollback_info and any(rollback_info.values()):
            result["rollback_summary"] = rollback_info
        return result

    async def _handle_save_goal(self, args: SaveGoalArgs) -> dict:
        if args.op == "create":
            if not args.scope or not args.title:
                raise InputError("clarification_required", "创建目标需要明确 title 和 scope（global 或 save）。")
            save_id, epoch = self._resolve_save_scope(args.scope, args.save_profile_id)
            existing = self.store.search_plans(save_id, kind="goal", states=["active", "paused"], limit=20)["items"]
            norm = args.title.strip().casefold()
            for item in existing:
                if item["title"].strip().casefold() == norm and item["scope"] == args.scope:
                    return {"status": "already_exists", "goal": item, "message": f"已存在同名目标：{item['title']}"}
            clock = await self._current_clock(save_id, epoch)
            command: dict[str, Any] = {
                "op": "create",
                "kind": "goal",
                "scope": args.scope,
                "title": args.title,
                "original_text": args.source_utterance or args.title,
            }
            if args.tags:
                command["tag_codes"] = list(args.tags)
            if args.reserve_gold is not None:
                command["constraints"] = {"reserve_gold": args.reserve_gold}
            saved = self.store.change_plan(
                command, save_id, request_id=str(uuid4()),
                game_clock=clock, load_epoch=epoch, source_utterance=args.source_utterance,
            )
            if self.on_state_change:
                self.on_state_change("goal", saved)
            return {"status": "ok", "goal": saved}

        if not args.goal_id:
            raise InputError("clarification_required", "请提供要操作的 goal_id（可先用 get_companion_brief 查看）。")
        save_id, epoch = self._resolve_save_scope(args.scope, args.save_profile_id)
        current = self.store.get_plan(args.goal_id, save_id)
        clock = await self._current_clock(current.get("save_profile_id") or save_id, epoch)
        if args.op == "confirm_rollback":
            action = args.rollback_action or "restore"
            updated = self.store.resolve_plan_recheck(
                args.goal_id, save_id, action, game_clock=clock, load_epoch=epoch
            )
            if self.on_state_change:
                self.on_state_change("goal", updated)
            return {"status": "ok", "goal": updated}
        if args.op == "update":
            command = {
                "op": "edit",
                "plan_id": args.goal_id,
                "expected_version": current["version"],
            }
            if args.title is not None:
                command["title"] = args.title
            if args.tags is not None:
                command["tag_codes"] = list(args.tags)
            if args.reserve_gold is not None:
                command["constraints"] = {"reserve_gold": args.reserve_gold}
            if args.source_utterance is not None:
                command["original_text"] = args.source_utterance
        else:
            command = {
                "op": args.op,
                "plan_id": args.goal_id,
                "expected_version": current["version"],
            }
        saved = self.store.change_plan(
            command, save_id, request_id=str(uuid4()),
            game_clock=clock, load_epoch=epoch, source_utterance=args.source_utterance,
        )
        if self.on_state_change:
            self.on_state_change("goal", saved)
        return {"status": "ok", "goal": saved}

    async def _handle_create_reminder(self, args: CreateReminderArgs) -> dict:
        if args.trigger_type != "wall_time" and args.scope != "save":
            raise InputError("invalid_input", "游戏内日期、时刻或金币提醒的 scope 必须为 save。")
        save_id, epoch = self._resolve_save_scope(args.scope, args.save_profile_id)
        clock = await self._current_clock(save_id, epoch)
        timezone = self._timezone()
        trigger_spec = _build_trigger_spec(args, timezone, self.now(), clock)
        norm_trigger, norm_expires = normalize_schedule(trigger_spec, None, timezone, self.now(), clock)
        command: dict[str, Any] = {
            "op": "create",
            "kind": "reminder",
            "scope": args.scope,
            "title": args.title,
            "original_text": args.source_utterance or args.title,
            "trigger": norm_trigger,
        }
        if norm_expires:
            command["expires"] = norm_expires
        if args.goal_id:
            command["goal_id"] = args.goal_id
        saved = self.store.change_plan(
            command, save_id, request_id=str(uuid4()),
            game_clock=clock, load_epoch=epoch, source_utterance=args.source_utterance,
        )
        if self.on_state_change:
            self.on_state_change("reminder", saved)
        return {"status": "ok", "reminder": saved}

    async def _handle_update_reminder(self, args: UpdateReminderArgs) -> dict:
        save_id, epoch = self._resolve_save_scope(None, None)
        current = self.store.get_plan(args.reminder_id, save_id)
        if current["kind"] != "reminder":
            raise InputError("invalid_input", "指定的计划不是提醒。")
        eff_save = current.get("save_profile_id") or save_id
        clock = await self._current_clock(eff_save, epoch)
        if args.op == "reschedule":
            if not args.trigger_type:
                raise InputError("clarification_required", "改期需要提供新的 trigger_type 与时间参数。")
            timezone = self._timezone()
            trigger_spec = _build_trigger_spec(args, timezone, self.now(), clock)
            norm_trigger, norm_expires = normalize_schedule(trigger_spec, None, timezone, self.now(), clock)
            command: dict[str, Any] = {
                "op": "edit",
                "plan_id": args.reminder_id,
                "expected_version": current["version"],
                "trigger": norm_trigger,
            }
            if norm_expires:
                command["expires"] = norm_expires
            if args.title is not None:
                command["title"] = args.title
        else:
            command = {
                "op": args.op,
                "plan_id": args.reminder_id,
                "expected_version": current["version"],
            }
        saved = self.store.change_plan(
            command, save_id, request_id=str(uuid4()),
            game_clock=clock, load_epoch=epoch, source_utterance=args.source_utterance,
        )
        if self.on_state_change:
            self.on_state_change("reminder", saved)
        return {"status": "ok", "reminder": saved}

    async def _handle_set_preference(self, args: SetPreferenceArgs) -> dict:
        real_key = args.custom_key.strip() if args.key == "custom" and args.custom_key else args.key
        if args.key == "custom" and not args.custom_key:
            raise InputError("invalid_input", "当 key='custom' 时必须填写 custom_key。")
        enforced_scope = STANDARD_PREFERENCE_SCOPES.get(args.key)
        target_scope = args.scope or enforced_scope or "global"
        if enforced_scope and target_scope != enforced_scope:
            raise InputError("invalid_input", f"偏好 {args.key} 的作用域必须为 {enforced_scope}。")
        save_id, _ = self._resolve_save_scope(target_scope, args.save_profile_id)
        existing = next(
            (item for item in self.store.preferences(save_id)["items"]
             if item["key"] == real_key and item["scope"] == target_scope),
            None,
        )
        if args.op == "revoke":
            if not existing:
                return {"status": "not_found", "message": f"未找到生效中的偏好 {real_key}。"}
            saved = self.store.change_preference(
                {"op": "revoke", "preference_id": existing["id"], "expected_version": existing["version"]},
                save_id,
                request_id=str(uuid4()),
            )
            if self.on_state_change:
                self.on_state_change("preference", saved)
            return {"status": "ok", "preference": saved}

        if args.value is None:
            raise InputError("clarification_required", "设置偏好时必须提供 value。")
        command: dict[str, Any] = {
            "op": "set",
            "key": real_key,
            "value": args.value,
            "scope": target_scope,
        }
        if existing:
            command["expected_version"] = existing["version"]
        saved = self.store.change_preference(command, save_id, request_id=str(uuid4()))
        if self.on_state_change:
            self.on_state_change("preference", saved)
        return {"status": "ok", "preference": saved}

    def _handle_companion_control(self, args: CompanionControlArgs) -> dict:
        if self.on_control_quiet:
            return self.on_control_quiet(args.op, args.duration_minutes)
        return {"status": "ok", "quiet": args.op == "quiet", "duration_minutes": args.duration_minutes}

    def _handle_history_search(self, args: HistorySearchArgs) -> dict:
        save_id, _ = self._resolve_save_scope("save" if args.save_profile_id else "global", args.save_profile_id)
        ident, active = self._active_identity()
        effective_save = args.save_profile_id or (active["id"] if active and ident.status == "loaded" else save_id)
        plans = self.store.search_plans(
            effective_save, kind="all",
            states=["active", "pending", "paused", "completed", "cancelled", "delivered", "expired"],
            keywords=[args.query], limit=args.limit,
        )["items"]
        messages = self.store.history_search(effective_save, query=args.query, limit=args.limit)["items"]
        return {"plans": plans, "messages": messages}

    def _handle_list_screenshots(self, args: ListScreenshotsArgs) -> dict:
        save_id, _ = self._resolve_save_scope("save" if args.save_profile_id else None, args.save_profile_id)
        ident, active = self._active_identity()
        target = args.save_profile_id or (active["id"] if active and ident.status == "loaded" else save_id)
        items = self.store.list_screenshots(target, limit=args.limit)["items"]
        for item in items:
            item["game_clock_text"] = _format_date_index(item.get("game_date_index"), item.get("game_time_hhmm"))
        return {"items": items}

    async def _handle_get_screenshot(self, args: GetScreenshotArgs) -> dict:
        save_id, _ = self._resolve_save_scope("save" if args.save_profile_id else None, args.save_profile_id)
        ident, active = self._active_identity()
        target_save = args.save_profile_id or (active["id"] if active and ident.status == "loaded" else save_id)
        if args.target == "current":
            if ident.status != "loaded" or not active:
                raise InputError("unavailable", "当前未进入游戏存档，无法实时截图。")
            obs, png_info, _ = await self.game.observe_with_screenshot(["location", "game_clock"], background=False)
            if not png_info:
                raise InputError("unavailable", "当前游戏观察未包含截图数据。")
            png_bytes, w, h, _ = png_info
            return {
                "mime_type": "image/png",
                "width": w,
                "height": h,
                "game_clock_text": _format_clock(obs.data.get("game_clock")),
                "location": obs.data.get("location"),
                "image_base64": base64.b64encode(png_bytes).decode("ascii"),
            }
        row = self.store.get_screenshot_frame(args.target, target_save)
        if not row:
            raise InputError("not_found", "未找到指定的截图记录。")
        path = Path(row["file_path"])
        if not path.is_file():
            raise InputError("not_found", "截图文件已过期被清理。")
        return {
            "mime_type": "image/png",
            "width": row["width"],
            "height": row["height"],
            "game_clock_text": _format_date_index(row.get("game_date_index"), row.get("game_time_hhmm")),
            "location": row.get("location"),
            "image_base64": base64.b64encode(path.read_bytes()).decode("ascii"),
        }
