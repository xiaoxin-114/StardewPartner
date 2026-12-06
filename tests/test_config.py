import asyncio
import json
import logging
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from stardew_partner.companion_service import build_coordinator, create_companion_app
from stardew_partner.config import ENV_KEYS, LogSettings, load_config
from stardew_partner.diagnostics import PollAccessFilter, application_logs, model_io_log
from stardew_partner.model_trace import model_stage
from stardew_partner.source_models import ModelClient


@pytest.fixture(autouse=True)
def no_environment_overrides(monkeypatch):
    for key in ENV_KEYS:
        monkeypatch.delenv(key, raising=False)


def test_example_and_environment_precedence(tmp_path, monkeypatch):
    path = tmp_path / "config.local.toml"
    defaults = load_config(path)
    example = Path(__file__).resolve().parents[1] / "config.example.toml"
    example_settings = load_config(example)
    assert example_settings.model_dump(exclude={"prompts"}) == defaults.model_dump(exclude={"prompts"})
    assert example_settings.prompts.resolved() == defaults.prompts.resolved()

    path.write_text(
        '[main]\napi_key="fixture-only"\ntimeout=12\n[server]\nport=8777\n[game]\nprobe_timeout=0.2\n[wiki]\ntimeout=7',
        encoding="utf-8-sig",
    )
    monkeypatch.setenv("LLM_MODEL", "model-from-env")
    config = load_config(path)
    assert config.server.port == 8777
    coord = build_coordinator(tmp_path, config)
    try:
        assert coord.main is not None
        assert (coord.main.config.model, coord.main.config.timeout) == ("model-from-env", 12)
        assert coord.main.config.api_key == "fixture-only"
        assert coord.game.probe_timeout == 0.2 and coord.wiki.timeout == 7
        assert "fixture-only" not in repr(config)
    finally:
        asyncio.run(coord.shutdown())


def test_invalid_configuration_reports_location_without_secret(tmp_path):
    path = tmp_path / "config.local.toml"
    path.write_text('[main]\ntimeout="invalid-sensitive-value"')
    with pytest.raises(ValueError, match=r"main\.timeout") as failure:
        load_config(path)
    assert "invalid-sensitive-value" not in str(failure.value)


def test_file_log_rotation_and_access_filter(tmp_path):
    with application_logs(LogSettings(max_bytes=140, backup_count=2), tmp_path) as path:
        for step in range(20):
            logging.getLogger("stardew_partner.test").info("step=%d", step)
    assert "step=19" in path.read_text(encoding="utf-8")
    assert len(list(tmp_path.glob("*.log.*"))) == 2

    poll = logging.makeLogRecord({"args": ("local", "GET", "/bridge/events?after=0", "1.1", 200)})
    assert not PollAccessFilter().filter(poll)
    status_poll = logging.makeLogRecord({"args": ("local", "POST", "/bridge/status", "1.1", 200)})
    assert not PollAccessFilter().filter(status_poll)
    poll.args = ("local", "GET", "/bridge/events", "1.1", 503)
    assert PollAccessFilter().filter(poll)


def test_prompt_reload_and_model_io_capture(tmp_path, caplog):
    path = tmp_path / "config.local.toml"
    before = '[main]\napi_key="test-top-secret"\ntemperature=0.2\ntop_p=0.95\n[prompts]\nproactive='
    path.write_text(before + '"原主动提示词"', encoding="utf-8")
    config = load_config(path)
    coord = build_coordinator(tmp_path, config, prompt_path=path)
    if coord.main:
        asyncio.run(coord.main.aclose())

    def respond(request):
        assert request.headers["Authorization"] == "Bearer test-top-secret"
        return httpx.Response(
            200,
            json={"choices": [{"message": {"role": "assistant", "content": "模型回复"}}], "usage": {"prompt_tokens": 123}},
        )

    http = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    coord.main = ModelClient(config.main.client_config(), http)
    try:
        async def run_calls():
            for idx, value in enumerate(('"原主动提示词"', '"新主动提示词"', '"未关闭的引号')):
                path.write_text(before + value, encoding="utf-8")
                prompt_text = coord._proactive_prompt()
                with model_stage(operation="proactive", round=idx + 1):
                    await coord.main.complete([
                        {"role": "system", "content": prompt_text},
                        {"role": "user", "content": "用户消息 test-top-secret"},
                    ])

        with model_io_log(config.logging, tmp_path) as trace_path:
            asyncio.run(run_calls())

        raw = trace_path.read_text(encoding="utf-8")
        assert "test-top-secret" not in raw and "Authorization" not in raw
        records = [json.loads(line) for line in raw.splitlines()]
        for index, expected_prompt in enumerate(("原主动提示词", "新主动提示词", "新主动提示词")):
            request, response = records[index * 2:index * 2 + 2]
            assert request["event"] == "request" and response["event"] == "response"
            assert request["call_id"] == response["call_id"]
            assert request["operation"] == "proactive"
            body = request["body"]
            assert body["temperature"] == 0.2 and body["top_p"] == 0.95
            assert body["messages"][0] == {"role": "system", "content": expected_prompt}
            assert body["messages"][-1] == {"role": "user", "content": "用户消息 [redacted]"}
        assert "继续使用上一次有效提示词" in caplog.text
    finally:
        asyncio.run(http.aclose())
        asyncio.run(coord.shutdown())


@pytest.mark.parametrize("enabled", [True, False])
def test_model_trace_file_follows_startup_configuration(tmp_path, enabled):
    config = load_config(tmp_path / "absent.toml")
    config.logging.model_trace = enabled
    with TestClient(create_companion_app(data_dir=tmp_path, config=config, background=False)):
        assert (tmp_path / "logs/model-io.jsonl").is_file() == enabled
