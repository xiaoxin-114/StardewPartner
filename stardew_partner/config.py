"""启动时加载本机 TOML，兼容已有的环境变量。"""

import logging
import os
import tomllib
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from .prompts_loader import load_prompts
from .source_models import DEFAULT_MAIN_MODEL, DEFAULT_MODEL_URL, ModelConfig

CONFIG_PATH = Path(__file__).resolve().parent.parent / "config.local.toml"
Port = Annotated[int, Field(ge=1, le=65535)]
Seconds = Annotated[float, Field(gt=0, allow_inf_nan=False)]
PromptText = Annotated[str, StringConstraints(min_length=1, strip_whitespace=True)]
log = logging.getLogger(__name__)


class Section(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class ModelSettings(Section):
    base_url: str = ""
    model: str = ""
    api_key: str = Field(default="", repr=False)
    timeout: Seconds = 35
    temperature: Annotated[float, Field(ge=0, le=2, allow_inf_nan=False)] | None = None
    top_p: Annotated[float, Field(gt=0, le=1, allow_inf_nan=False)] | None = None

    def client_config(self) -> ModelConfig:
        return ModelConfig(self.base_url.strip(), self.api_key.strip(), self.model.strip(), self.timeout,
                           self.temperature, self.top_p)


class Server(Section):
    port: Port = 8766
    data_dir: str = ""


class Game(Section):
    port: Port = 10783
    smapi_log: str = ""
    timeout: Seconds = 5
    probe_timeout: Seconds = 0.5
    poll_seconds: Annotated[int, Field(gt=0)] = 60


class Wiki(Section):
    timeout: Seconds = 10


class LogSettings(Section):
    level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    directory: str = ""
    max_bytes: Annotated[int, Field(gt=0)] = 5242880
    backup_count: Annotated[int, Field(ge=1)] = 3
    model_trace: bool = True


class PromptSettings(Section):
    judge: PromptText | None = None
    proactive: PromptText | None = None

    def resolved(self) -> dict[str, str]:
        return {**load_prompts(), **self.model_dump(exclude_none=True)}


class MainModel(ModelSettings):
    base_url: str = DEFAULT_MODEL_URL
    model: str = DEFAULT_MAIN_MODEL


class JudgeModel(ModelSettings):
    timeout: Seconds = 5


class Settings(Section):
    main: MainModel = Field(default_factory=MainModel)
    judge: JudgeModel = Field(default_factory=JudgeModel)
    server: Server = Field(default_factory=Server)
    game: Game = Field(default_factory=Game)
    wiki: Wiki = Field(default_factory=Wiki)
    logging: LogSettings = Field(default_factory=LogSettings)
    prompts: PromptSettings = Field(default_factory=PromptSettings)


ENV_KEYS = {
    "LLM_BASE_URL": ("main", "base_url"),
    "LLM_MODEL": ("main", "model"),
    "LLM_API_KEY": ("main", "api_key"),
    "PROACTIVE_JUDGE_BASE_URL": ("judge", "base_url"),
    "PROACTIVE_JUDGE_MODEL": ("judge", "model"),
    "PROACTIVE_JUDGE_API_KEY": ("judge", "api_key"),
    "STARDEW_PARTNER_PORT": ("server", "port"),
    "STARDEW_PARTNER_DATA_DIR": ("server", "data_dir"),
    "STARDEW_PARTNER_STARDOJO_PORT": ("game", "port"),
    "STARDEW_PARTNER_SMAPI_LOG": ("game", "smapi_log"),
}


def load_config(path: Path = CONFIG_PATH) -> Settings:
    data = {}
    if path.is_file():
        try:
            data = tomllib.loads(path.read_text(encoding="utf-8-sig"))
        except (ValueError, UnicodeError) as error:
            line = getattr(error, "lineno", "?")
            raise ValueError(f"配置文件格式错误：{path}，行 {line}") from None
    for name, (section, key) in ENV_KEYS.items():
        if (value := os.getenv(name)) and value.strip():
            block = data.setdefault(section, {})
            if isinstance(block, dict):
                block[key] = value.strip()
    try:
        return Settings.model_validate(data)
    except ValidationError as error:
        fields = ", ".join(".".join(map(str, item["loc"])) for item in error.errors(include_input=False))
        raise ValueError(f"配置项无效：{path}，请检查 {fields}") from None


def watch_prompts(path: Path, initial: PromptSettings):
    def file_marker():
        try:
            info = path.stat()
            return info.st_ino, info.st_mtime_ns, info.st_size
        except FileNotFoundError:
            return None

    prompts = initial.resolved()
    last = file_marker()

    def current() -> dict[str, str]:
        nonlocal last, prompts
        try:
            marker = file_marker()
        except OSError:
            log.warning("无法读取提示词配置文件，继续使用上一次有效提示词。")
            return prompts
        if marker != last:
            last = marker
            try:
                prompts = load_config(path).prompts.resolved()
            except (ValueError, OSError) as error:
                log.warning("提示词配置未更新，继续使用上一次有效提示词。%s",
                            error if isinstance(error, ValueError) else type(error).__name__)
        return prompts

    return current
