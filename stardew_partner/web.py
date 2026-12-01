from __future__ import annotations

import logging
import os
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlparse
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import uvicorn
from fastapi import FastAPI, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import Field

from .config import CONFIG_PATH, Settings, load_config
from .diagnostics import application_logs
from .prompts_loader import load_prompts
from .domain import CompanionChange, Input, InputError, Label, Text, UIPlanChange, Version
from .runtime import KNOWN_ERRORS, Runtime, unpack_error
from .sources import GameSource, ModelClient, WikiSource
from .store import Store

PROJECT = Path(__file__).resolve().parent.parent


class ConversationRequest(Input):
    resume_id: Label | None = None


class TurnRequest(Input):
    conversation_id: Label
    request_id: Label
    text: Text
    reply_to_notice_id: Label | None = None
    retry: bool = False


class SettingRequest(Input):
    key: Literal["companion_enabled", "timezone"]
    value: bool | str
    expected_version: Annotated[int, Field(ge=0, strict=True)]


class AckRequest(Input):
    attempt_version: Version
    conversation_id: Label | None = None


def data_directory(config: Settings | None = None) -> Path:
    configured = (config or load_config()).server.data_dir
    if configured:
        return Path(configured).expanduser()
    local = os.getenv("LOCALAPPDATA")
    return Path(local) / "StardewPartner" if local else Path.home() / "Library" / "Application Support" / "StardewPartner"


def build_runtime(directory: Path, config: Settings | None = None) -> Runtime:
    config = config or load_config()
    directory.mkdir(parents=True, exist_ok=True)
    prompts = load_prompts()
    game = GameSource(log_path=Path(config.game.smapi_log).expanduser() if config.game.smapi_log else None,
                      port=config.game.port, timeout=config.game.timeout, probe_timeout=config.game.probe_timeout)
    judge = config.judge.client_config()
    return Runtime(
        Store(directory / "stardew-partner.sqlite3"),
        game,
        WikiSource(directory / "wiki-cache", timeout=config.wiki.timeout),
        ModelClient(config.main.client_config(), judge_prompt=prompts["judge"]),
        ModelClient(judge, judge_prompt=prompts["judge"]) if judge.configured else None,
        prompts=prompts, poll_seconds=config.game.poll_seconds,
    )


def create_app(runtime: Runtime | None = None, *, data_dir: Path | None = None,
               background: bool = True, config: Settings | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(application):
        with ExitStack() as stack:
            service = runtime
            if service is None:
                settings = config or load_config()
                directory = data_dir or data_directory(settings)
                log_dir = Path(settings.logging.directory).expanduser() if settings.logging.directory else directory / "logs"
                log_path = stack.enter_context(application_logs(settings.logging, log_dir))
                logging.getLogger(__name__).info("config=%s loaded=%s log=%s", CONFIG_PATH, CONFIG_PATH.is_file(), log_path.resolve())
                service = build_runtime(directory, settings)
            application.state.runtime = service
            try:
                recover = getattr(service.store, "recover_turns", None)
                if recover:
                    recover()
                if background:
                    service.spawn(service.observer_loop())
                yield
            finally:
                await service.shutdown()

    app = FastAPI(title="星露谷陪玩助手", version="0.1.1", lifespan=lifespan)

    @app.middleware("http")
    async def local_writes(request: Request, call_next):
        if request.method in {"POST", "PATCH", "PUT", "DELETE"}:
            origin = request.headers.get("origin")
            if origin:
                parsed = urlparse(origin)
                if parsed.scheme not in {"http", "https"} or parsed.netloc != request.headers.get("host"):
                    return JSONResponse({"error": {"code": "forbidden", "message": "只接受本机界面的同源写请求。"}}, status_code=403)
            if request.headers.get("sec-fetch-site") == "cross-site":
                return JSONResponse({"error": {"code": "forbidden", "message": "只接受本机界面的同源写请求。"}}, status_code=403)
        if request.url.path.startswith("/api/"):
            await request.app.state.runtime.refresh_connection()
        return await call_next(request)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_, error):
        locations = [".".join(map(str, item["loc"])) for item in error.errors()]
        return JSONResponse({"error": {"code": "invalid_input", "message": "提交字段不完整或格式无效。", "fields": locations}}, status_code=422)

    async def business_error(_, error):
        detail = unpack_error(error)
        statuses = {
            "not_found": 404, "conflict": 409, "context_changed": 409, "already_exists": 409,
            "unavailable": 503, "model_unavailable": 503, "invalid_input": 422,
            "clarification_required": 422, "invalid_state": 422, "invalid_transition": 422,
        }
        return JSONResponse({"error": detail}, status_code=statuses.get(detail["code"], 422))

    for exception in KNOWN_ERRORS:
        app.add_exception_handler(exception, business_error)

    def service(request) -> Runtime:
        return request.app.state.runtime

    def managing(runtime: Runtime, requested: str | None):
        if not requested:
            return runtime.scope()
        profiles = runtime.store.save_profiles()
        items = profiles.get("items", []) if isinstance(profiles, dict) else profiles
        if not any(item["id"] == requested for item in items):
            raise InputError("not_found", "该存档未在本机登记。")
        return requested

    @app.get("/api/state")
    async def state(request: Request):
        return service(request).state()

    @app.get("/api/save-profiles")
    async def save_profiles(request: Request):
        profiles = service(request).store.save_profiles()
        return profiles if isinstance(profiles, dict) else {"items": profiles}

    @app.post("/api/conversations", status_code=201)
    async def conversation(request: Request, data: ConversationRequest, response: Response):
        runtime = service(request)
        result = runtime.store.conversation(data.resume_id, runtime.scope())
        runtime.select_conversation(result.get("conversation_id") or result["id"])
        if data.resume_id:
            response.status_code = 200
        return result

    @app.get("/api/conversations")
    async def conversations(request: Request, cursor: str | None = None, limit: int = Query(20, ge=1, le=100)):
        runtime = service(request)
        return runtime.store.conversations(runtime.scope(), cursor=cursor, limit=limit)

    @app.get("/api/conversations/{conversation_id}/messages")
    async def messages(request: Request, conversation_id: str, before_seq: int | None = Query(None, ge=0),
                       limit: int = Query(20, ge=1, le=100)):
        runtime = service(request)
        return runtime.store.messages(conversation_id, runtime.scope(), before_seq=before_seq, limit=limit)

    @app.post("/api/turns", status_code=202)
    async def create_turn(request: Request, data: TurnRequest):
        return service(request).start_turn(
            data.conversation_id, data.request_id, data.text, data.reply_to_notice_id, data.retry,
        )

    @app.get("/api/turns/{turn_id}")
    async def turn(request: Request, turn_id: str):
        runtime = service(request)
        return runtime.store.get_turn(turn_id, runtime.scope())

    @app.get("/api/plans")
    async def plans(request: Request, kind: Literal["goal", "reminder", "all"] = "all",
                    state: Annotated[list[str] | None, Query()] = None, manage_save_id: str | None = None,
                    cursor: str | None = None, limit: int = Query(20, ge=1, le=50)):
        runtime = service(request)
        return runtime.store.search_plans(managing(runtime, manage_save_id), kind=kind, states=state,
                                          cursor=cursor, limit=limit)

    @app.post("/api/plans", status_code=201)
    async def create_plan(request: Request, data: UIPlanChange):
        runtime = service(request)
        if data.op not in {None, "create"}:
            raise InputError("invalid_input", "创建入口只接受 create。")
        return await runtime.plan(data, managing(runtime, data.manage_save_id), runtime.identity()[0].generation, {})

    @app.patch("/api/plans/{plan_id}")
    async def edit_plan(request: Request, data: UIPlanChange, plan_id: str):
        runtime = service(request)
        if data.op in {None, "create"} or data.expected_version is None:
            raise InputError("invalid_input", "修改计划需指定操作及当前版本。")
        return await runtime.plan(data, managing(runtime, data.manage_save_id),
                                  runtime.identity()[0].generation, {}, plan_id=plan_id)

    @app.get("/api/preferences")
    async def preferences(request: Request):
        runtime = service(request)
        return runtime.store.preferences(runtime.scope())

    @app.delete("/api/preferences/{preference_id}")
    async def revoke_preference(request: Request, preference_id: str, expected_version: int = Query(..., ge=1)):
        runtime = service(request)
        return runtime.store.change_preference(
            {"op": "revoke", "preference_id": preference_id, "expected_version": expected_version},
            runtime.scope(),
        )

    @app.get("/api/settings")
    async def settings(request: Request):
        return service(request).store.settings()

    @app.patch("/api/settings")
    async def change_settings(request: Request, data: SettingRequest):
        runtime = service(request)
        if data.key == "timezone":
            try:
                if not isinstance(data.value, str):
                    raise ValueError
                ZoneInfo(data.value)
            except (ValueError, ZoneInfoNotFoundError) as error:
                raise InputError("invalid_input", "请提供有效的 IANA 时区，例如 Asia/Shanghai。") from error
        elif not isinstance(data.value, bool):
            raise InputError("invalid_input", "陪玩开关的值必须为布尔值。")
        updated = runtime.store.change_settings(data.key, data.value, data.expected_version)
        if data.key == "companion_enabled":
            runtime.invalidate_opportunities()
        if data.key == "companion_enabled" and not data.value:
            runtime.clear_notices()
            runtime.latest = runtime.latest_scope = None
        if data.key == "companion_enabled" and data.value:
            runtime.session_stopped = False
        return updated

    @app.post("/api/companion")
    async def companion(request: Request, data: CompanionChange):
        return service(request).companion(data)

    @app.get("/api/events")
    async def events(request: Request, after: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
        return service(request).event_feed(after, limit)

    @app.post("/api/notices/{notice_id}/ready")
    async def prepare_notice(request: Request, notice_id: str, data: AckRequest):
        return await service(request).prepare_notice(notice_id, data.attempt_version, data.conversation_id)

    @app.post("/api/notices/{notice_id}/ack")
    async def ack_notice(request: Request, notice_id: str, data: AckRequest):
        return await service(request).acknowledge(notice_id, data.attempt_version, data.conversation_id)

    frontend = PROJECT / "frontend" / "dist"
    if (frontend / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=frontend / "assets"), name="assets")

    @app.get("/", include_in_schema=False)
    async def homepage():
        index = frontend / "index.html"
        if index.is_file():
            return FileResponse(index)
        return Response("前端尚未构建。请在 frontend 目录运行 npm ci 和 npm run build。", status_code=503,
                        media_type="text/plain; charset=utf-8")

    return app


app = create_app()


def main():
    config = load_config()
    uvicorn.run(create_app(config=config), host="127.0.0.1", port=config.server.port, workers=1)


if __name__ == "__main__":
    main()
