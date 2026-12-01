import asyncio
import logging
from pathlib import Path

import pytest

from stardew_partner.config import ENV_KEYS, LogSettings, load_config
from stardew_partner.diagnostics import PollAccessFilter, application_logs
from stardew_partner.web import build_runtime


@pytest.fixture(autouse=True)
def no_environment_overrides(monkeypatch):
    for key in ENV_KEYS:
        monkeypatch.delenv(key, raising=False)


def test_example_and_environment_precedence(tmp_path, monkeypatch):
    path = tmp_path / "config.local.toml"
    defaults = load_config(path)
    example = Path(__file__).resolve().parents[1] / "config.example.toml"
    assert load_config(example) == defaults
    path.write_text('[main]\napi_key="fixture-only"\ntimeout=12\n[server]\nport=8777\n[game]\nprobe_timeout=0.2\n[wiki]\ntimeout=7', encoding="utf-8-sig")
    monkeypatch.setenv("LLM_MODEL", "model-from-env")
    config = load_config(path)
    assert config.server.port == 8777
    service = build_runtime(tmp_path, config)
    try:
        assert (service.main.config.model, service.main.config.timeout) == ("model-from-env", 12)
        assert service.main.config.api_key == "fixture-only"
        assert service.game.probe_timeout == 0.2 and service.wiki.timeout == 7
        assert "fixture-only" not in repr(config)
    finally:
        asyncio.run(service.shutdown())


def test_invalid_configuration_reports_location_without_secret(tmp_path):
    path = tmp_path / "config.local.toml"
    path.write_text('[main]\ntimeout="invalid-sensitive-value"')
    with pytest.raises(ValueError, match=r"main\.timeout") as failure:
        load_config(path)
    assert "invalid-sensitive-value" not in str(failure.value)


def test_file_log_rotation_and_access_filter(tmp_path):
    with application_logs(LogSettings(max_bytes=140, backup_count=2), tmp_path) as path:
        for step in range(20):
            logging.getLogger("stardew_partner.test").info("turn_id=example step=%d", step)
    assert "step=19" in path.read_text(encoding="utf-8")
    assert len(list(tmp_path.glob("*.log.*"))) == 2
    poll = logging.makeLogRecord({"args": ("local", "GET", "/api/turns/example", "1.1", 200)})
    assert not PollAccessFilter().filter(poll)
    poll.args = ("local", "GET", "/api/turns/example", "1.1", 503)
    assert PollAccessFilter().filter(poll)
