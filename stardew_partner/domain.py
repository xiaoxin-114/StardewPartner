from __future__ import annotations

import re
from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, RootModel, model_validator
from pydantic.json_schema import SkipJsonSchema


class InputError(Exception):
    def __init__(self, code: str, message: str, *, fields: list[str] | None = None):
        super().__init__(message)
        self.code, self.message = code, message
        self.fields = fields or []


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


Text = Annotated[str, Field(min_length=1, max_length=6000)]
Label = Annotated[str, Field(min_length=1, max_length=120)]
Version = Annotated[int, Field(ge=1, strict=True)]
Tag = Literal["money", "crops", "livestock", "processing", "construction",
              "fishing", "mining", "foraging", "social", "collection", "other"]
GameField = Literal["balance", "inventory", "game_clock", "location", "shop", "crops", "farm"]
Season = Literal["spring", "summer", "fall", "winter"]
SEASONS = ("spring", "summer", "fall", "winter")


class RelativeDate(Input):
    relative_days: Annotated[int, Field(ge=0, le=3660, strict=True)]


class WallDate(Input):
    year: Annotated[int, Field(ge=1, le=9999, strict=True)]
    month: Annotated[int, Field(ge=1, le=12, strict=True)]
    day: Annotated[int, Field(ge=1, le=31, strict=True)]


class GameDate(Input):
    year: Annotated[int, Field(ge=1, strict=True)]
    season: Season
    day: Annotated[int, Field(ge=1, le=28, strict=True)]


class WallSpec(Input):
    date_spec: RelativeDate | WallDate
    local_hhmm: str
    timezone: str | None = None
    utc_offset: str | None = None


class WallTrigger(WallSpec):
    kind: Literal["wall_at"]


class GameDayTrigger(Input):
    kind: Literal["game_day"]
    date_spec: RelativeDate | GameDate


class GameAtTrigger(Input):
    kind: Literal["game_at"]
    date_spec: RelativeDate | GameDate
    game_hhmm: str


class MoneyTrigger(Input):
    kind: Literal["money_ge"]
    min_gold: Annotated[int, Field(ge=0, le=2_147_483_647, strict=True)]


Trigger = Annotated[WallTrigger | GameDayTrigger | GameAtTrigger | MoneyTrigger, Field(discriminator="kind")]


class WallExpiry(WallSpec):
    kind: Literal["wall"]


class GameExpiry(Input):
    kind: Literal["game_day"]
    date_spec: RelativeDate | GameDate


Expiry = Annotated[WallExpiry | GameExpiry, Field(discriminator="kind")]


class Constraints(Input):
    reserve_gold: Annotated[int, Field(ge=0, le=2_147_483_647, strict=True)]


class Evidence(Input):
    quote: Text


class PlanFields(Input):
    kind: Literal["goal", "reminder"] | None = None
    title: Label | None = None
    original_text: Text | None = None
    scope: Literal["global", "save"] | None = None
    tag_codes: Annotated[list[Tag], Field(max_length=11)] | None = None
    constraints: Constraints | None = None
    trigger: Trigger | None = None
    expires: Expiry | None = None
    goal_id: Label | None = None
    op: Literal["create", "edit", "pause", "resume", "complete", "cancel"] | None = None
    expected_version: Version | None = None


class PlanEvidence(Evidence):
    quote: Annotated[str, Field(min_length=1, max_length=2000, description="本轮用户消息中的连续原话。")]


class CreatePlan(Input):
    op: SkipJsonSchema[Literal["create"]] = "create"
    scope: Literal["global", "save"]
    title: Label
    tag_codes: Annotated[list[Tag], Field(max_length=11)] | None = None
    evidence: PlanEvidence
    # Older tool clients could supply this; the server always uses the verified quote.
    original_text: SkipJsonSchema[Text | None] = Field(default=None, exclude=True)

    @model_validator(mode="before")
    @classmethod
    def omit_unused_create_fields(cls, value):
        if isinstance(value, dict):
            # Some providers populate all optional tool keys with null.
            known = PlanFields.model_fields.keys() | {"plan_id"}
            return {k: v for k, v in value.items() if v is not None or k not in known}
        return value


class CreateGoal(CreatePlan):
    kind: SkipJsonSchema[Literal["goal"]] = "goal"
    constraints: Constraints | None = None


class CreateReminder(CreatePlan):
    kind: SkipJsonSchema[Literal["reminder"]] = "reminder"
    trigger: Trigger
    expires: Expiry | None = None
    goal_id: Label | None = None


class ExistingPlanChange(Input):
    plan_id: Label
    expected_version: Version
    evidence: PlanEvidence


class ChangePlanState(ExistingPlanChange):
    op: Literal["pause", "resume", "complete", "cancel"]


class EditPlan(ExistingPlanChange):
    model_config = ConfigDict(json_schema_extra={"minProperties": 4})
    op: SkipJsonSchema[Literal["edit"]] = "edit"
    title: Label = Field(default=None)
    original_text: Text = Field(default=None)
    tag_codes: Annotated[list[Tag], Field(max_length=11)] | None = None
    constraints: Constraints | None = None
    trigger: Trigger = Field(default=None)
    expires: Expiry | None = None
    goal_id: Label | None = None

    @model_validator(mode="after")
    def require_edit(self):
        if not self.model_fields_set - {"op", "plan_id", "expected_version", "evidence"}:
            raise ValueError("至少提供一个要修改的字段。")
        return self


type PlanCreation = Annotated[CreateGoal | CreateReminder, Field(discriminator="kind")]
PlanAction = Annotated[PlanCreation | EditPlan | ChangePlanState, Field(discriminator="op")]


class PlansChange(RootModel[PlanAction]):
    """Parse the earlier combined tool for in-flight and older clients."""


class UIPlanChange(PlanFields):
    request_id: Label
    manage_save_id: Label | None = None


class PreferencesChange(Input):
    op: Literal["set", "revoke"]
    key: Label | None = None
    value: str | bool | None = None
    scope: Literal["global", "save"] | None = None
    preference_id: Label | None = None
    expected_version: Version | None = None
    evidence: Evidence


class Observe(Input):
    fields: Annotated[list[GameField], Field(min_length=1, max_length=7)]


class WikiSearch(Input):
    query: Label
    language: Literal["zh", "en"] | None = None
    limit: Annotated[int, Field(ge=1, le=10)] = 5


class WikiRead(Input):
    page_ref: Annotated[str, Field(min_length=1, max_length=850)]
    section: Label | None = None


class WikiLookup(Input):
    query: Annotated[str, Field(min_length=1, max_length=850)]


class PlansSearch(Input):
    kind: Literal["goal", "reminder", "all"] = "all"
    states: Annotated[list[Literal["active", "pending", "paused", "completed", "cancelled", "delivered", "expired"]], Field(max_length=7)] | None = None
    keywords: Annotated[list[Label], Field(max_length=8)] | None = None
    tag_codes: Annotated[list[Tag], Field(max_length=11)] | None = None
    exact_ref: Label | None = None
    cursor: str | int | None = None
    limit: Annotated[int, Field(ge=1, le=20)] = 5


class PlansGet(Input):
    plan_id: Label
    expected_version: Version | None = None


class HistorySearch(Input):
    query: Label | None = None
    message_ref: Label | None = None
    conversation_ref: Label | None = None
    start_at: str | None = None
    end_at: str | None = None
    cursor: str | int | None = None
    limit: Annotated[int, Field(ge=1, le=10)] = 5


class CompanionChange(Input):
    op: Literal["start", "stop", "quiet", "unquiet"]
    duration_minutes: Annotated[int, Field(ge=1, le=1440, strict=True)] | None = None


class CompanionTool(CompanionChange):
    op: Literal["quiet", "unquiet"]
    evidence: Evidence


class Clarify(Input):
    question: Annotated[str, Field(min_length=1, max_length=450)]
    pending_kind: Literal["plan_target", "scope", "reminder_time", "reminder_condition", "other"]
    candidate_refs: Annotated[list[Label], Field(max_length=5)] | None = None


TOOLS = {
    "game_observe": (Observe, "只读当前游戏实时状态，按需取余额、背包、游戏日期、位置、菜单或作物。"),
    "wiki_lookup": (WikiLookup, "通过模型原生联网查证原版游戏资料。query 填需要核实的问题，或用户给出的官方页面链接。"),
    "wiki_search": (WikiSearch, "搜索星露谷官方 Wiki，结果用于定位需阅读的页面。"),
    "wiki_read_page": (WikiRead, "读取官方 Wiki 正文和表格。page_ref 必须是搜索返回的 page_ref，或完整官方 HTTPS 页面地址。"),
    "plans_search": (PlansSearch, "按词、标签及状态查保存的目标和提醒。money=金钱,crops=作物,livestock=畜牧,processing=加工,construction=建造,fishing=钓鱼,mining=采矿,foraging=采集,social=社交,collection=收集与捐赠,other=其他。"),
    "plans_get": (PlansGet, "查看一个已找到计划的原话、确认的约束、状态和版本。"),
    "history_search": (HistorySearch, "按词、时间或消息引用回查用户有权读取的历史原话。"),
    "plans_create_goal": (CreateGoal, "按用户明确原话创建一条目标；只有原话说出预算才填写约束。"),
    "plans_create_reminder": (CreateReminder, "按用户明确原话创建一次性提醒。游戏触发条件绑定已确认的存档。"),
    "plans_edit": (EditPlan, "按用户明确原话修改现有目标或提醒。提供当前版本和要修改的字段。"),
    "plans_change_state": (ChangePlanState, "按用户明确原话暂停、恢复、完成或取消计划。只有目标支持完成。"),
    "plans_change": (PlansChange, "兼容旧版计划变更调用。"),
    "preferences_change": (PreferencesChange, "保存、修改或撤销明确的长期对话偏好，应用设置由界面管理。"),
    "companion_control": (CompanionTool, "按用户明确要求暂时安静或解除临时静音。"),
    "turn_clarify": (Clarify, "记录需要用户澄清的对象、归属或时间，并提一个简短问题。"),
}


def _trim_schema_annotations(node):
    # Keep the validation keywords and property names; save chat history budget
    # by dropping generated labels, null defaults, and redundant union metadata.
    if isinstance(node, dict):
        if isinstance(node.get("title"), str):
            del node["title"]
        if node.get("default") is None:
            node.pop("default", None)
        if "oneOf" in node:
            node.pop("discriminator", None)
        for child in node.values():
            _trim_schema_annotations(child)
    elif isinstance(node, list):
        for child in node:
            _trim_schema_annotations(child)


def tool_definitions() -> list[dict]:
    tools = []
    for name, (model, description) in TOOLS.items():
        if name == "plans_change":
            continue
        schema = model.model_json_schema()
        _trim_schema_annotations(schema)
        tools.append({"type": "function", "function": {"name": name, "description": description, "parameters": schema}})
    return tools


def utc_now() -> datetime:
    return datetime.now(UTC)


def timestamp(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def read_timestamp(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def wall_time(spec: WallSpec, timezone: str, now: datetime) -> tuple[datetime, ZoneInfo]:
    try:
        zone = ZoneInfo(spec.timezone or timezone)
        if isinstance(spec.date_spec, RelativeDate):
            day = now.astimezone(zone).date() + timedelta(days=spec.date_spec.relative_days)
        else:
            day = date(spec.date_spec.year, spec.date_spec.month, spec.date_spec.day)
        if not re.fullmatch(r"\d{2}:\d{2}", spec.local_hhmm):
            raise ValueError
        local = datetime.combine(day, time.fromisoformat(spec.local_hhmm))
    except (ValueError, OverflowError, ZoneInfoNotFoundError) as error:
        raise InputError("clarification_required", "请确认现实日期、时刻和时区。") from error
    possible = {}
    for fold in (0, 1):
        candidate = local.replace(tzinfo=zone, fold=fold)
        utc = candidate.astimezone(UTC)
        if utc.astimezone(zone).replace(tzinfo=None) == local:
            offset = candidate.strftime("%z")
            possible[utc] = offset[:3] + ":" + offset[3:]
    values = [instant for instant, offset in possible.items() if not spec.utc_offset or offset == spec.utc_offset]
    if len(values) != 1:
        raise InputError("clarification_required", "该当地时刻不存在或有两个可能的时区偏移，请确认。")
    return values[0], zone


def date_index(value: dict) -> int:
    return (int(value["year"]) - 1) * 112 + SEASONS.index(str(value["season"]).lower()) * 28 + int(value["day"]) - 1


def game_date(spec: RelativeDate | GameDate, clock: dict | None) -> dict:
    if isinstance(spec, GameDate):
        return spec.model_dump()
    try:
        if not clock:
            raise ValueError
        index = date_index(clock) + spec.relative_days
        year, offset = divmod(index, 112)
        season, day = divmod(offset, 28)
        if year < 0:
            raise ValueError
    except (KeyError, ValueError, TypeError) as error:
        raise InputError("clarification_required", "需要本档有效的游戏日期，才能理解今天或明天。") from error
    return {"year": year + 1, "season": SEASONS[season], "day": day + 1}


def game_hhmm(value: str) -> int:
    if not re.fullmatch(r"\d{2}:\d{2}", value):
        raise InputError("invalid_input", "游戏时刻格式应为 HH:MM。")
    hour, minute = map(int, value.split(":"))
    if hour <= 2:
        hour += 24
    if hour < 6 or hour > 26 or minute > 59 or (hour == 26 and minute):
        raise InputError("invalid_input", "请使用 06:00 至次日 02:00 的游戏时刻。")
    return hour * 100 + minute


def normalize_schedule(trigger: Trigger, expires: Expiry | None, timezone: str,
                       now: datetime, clock: dict | None) -> tuple[dict, dict | None]:
    if isinstance(trigger, WallTrigger):
        instant, zone = wall_time(trigger, timezone, now)
        if expires is not None and not isinstance(expires, WallExpiry):
            raise InputError("invalid_input", "现实提醒需要现实截止时间。")
        if isinstance(expires, WallExpiry):
            end, _ = wall_time(expires, zone.key, now)
        else:
            next_day = instant.astimezone(zone).date() + timedelta(days=1)
            end = datetime.combine(next_day, time.min, zone).astimezone(UTC)
        if end <= instant or end <= now:
            raise InputError("clarification_required", "请确认提醒的时间和仍有效的截止时间。")
        return {"kind": "wall_at", "due_at_utc": timestamp(instant), "timezone": zone.key}, {"expires_at_utc": timestamp(end)}
    if expires is not None and not isinstance(expires, GameExpiry):
        raise InputError("invalid_input", "游戏提醒需要游戏日期作为截止时间。")
    expiry = {"game_day": game_date(expires.date_spec, clock)} if isinstance(expires, GameExpiry) else None
    if isinstance(trigger, MoneyTrigger):
        return trigger.model_dump(), expiry
    day = game_date(trigger.date_spec, clock)
    if expiry and date_index(expiry["game_day"]) < date_index(day):
        raise InputError("clarification_required", "游戏提醒的有效期不能早于提醒日期。")
    normalized = {"kind": trigger.kind, **day}
    if isinstance(trigger, GameAtTrigger):
        normalized["time_hhmm"] = game_hhmm(trigger.game_hhmm)
    return normalized, expiry


def normalize_expiry(current: dict, expires: Expiry | None, timezone: str,
                     now: datetime, clock: dict | None) -> dict | None:
    if current["kind"] == "wall_at":
        try:
            instant = read_timestamp(current["due_at_utc"])
            zone = ZoneInfo(current.get("timezone") or timezone)
        except (ValueError, KeyError, ZoneInfoNotFoundError) as error:
            raise InputError("invalid_input", "现有提醒的时间或时区不可用。") from error
        if expires is None:
            next_day = instant.astimezone(zone).date() + timedelta(days=1)
            end = datetime.combine(next_day, time.min, zone).astimezone(UTC)
        elif isinstance(expires, WallExpiry):
            end, _ = wall_time(expires, zone.key, now)
        else:
            raise InputError("invalid_input", "现实提醒需要现实截止时间。")
        if end <= instant or end <= now:
            raise InputError("clarification_required", "请确认提醒的时间和仍有效的截止时间。")
        return {"expires_at_utc": timestamp(end)}
    if expires is None:
        return None
    if not isinstance(expires, GameExpiry):
        raise InputError("invalid_input", "游戏提醒需要游戏日期作为截止时间。")
    cutoff = game_date(expires.date_spec, clock)
    if current["kind"] in {"game_day", "game_at"} and date_index(cutoff) < date_index(current):
        raise InputError("clarification_required", "游戏提醒的有效期不能早于提醒日期。")
    return {"game_day": cutoff}
