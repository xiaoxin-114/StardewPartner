"""OpenAI Chat Completions transport for the main model and proactive judge."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import json
import os
from urllib.parse import urlsplit

import httpx

from .prompts_loader import load_prompt


class SourceError(Exception):
    """A source error with a message safe to show in the local application."""

    def __init__(self, code: str, message: str, *, retryable: bool = False,
                 cause: str | None = None, http_status: int | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.cause = cause
        self.http_status = http_status


DEFAULT_MODEL_URL = "https://api.deepseek.com"
DEFAULT_MAIN_MODEL = "deepseek-flash"


@dataclass(frozen=True)
class ModelConfig:
    base_url: str
    api_key: str = field(repr=False)
    model: str
    timeout: float = 35

    @classmethod
    def main_from_env(cls) -> ModelConfig:
        return cls(
            os.getenv("LLM_BASE_URL", DEFAULT_MODEL_URL).strip() or DEFAULT_MODEL_URL,
            os.getenv("LLM_API_KEY", "").strip(),
            os.getenv("LLM_MODEL", DEFAULT_MAIN_MODEL).strip() or DEFAULT_MAIN_MODEL,
        )

    @classmethod
    def judge_from_env(cls) -> ModelConfig:
        return cls(
            os.getenv("PROACTIVE_JUDGE_BASE_URL", "").strip(),
            os.getenv("PROACTIVE_JUDGE_API_KEY", "").strip(),
            os.getenv("PROACTIVE_JUDGE_MODEL", "").strip(),
            timeout=5,
        )

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key and self.model)

    @property
    def target(self) -> tuple[str, str]:
        return self.base_url.rstrip("/"), self.model


def _unique_pairs(pairs: list[tuple]) -> dict:
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError("Duplicate key")
        result[name] = value
    return result


def strict_decision(content: object) -> bool:
    try:
        payload = json.loads(content, object_pairs_hook=_unique_pairs) if isinstance(content, str) else None
    except (ValueError, RecursionError):
        payload = None
    if (
        not isinstance(payload, dict)
        or set(payload) != {"should_start"}
        or type(payload["should_start"]) is not bool
    ):
        raise SourceError("invalid_response", "主动判断模型没有返回有效的布尔结果")
    return payload["should_start"]


class ModelClient:
    def __init__(self, config: ModelConfig, client: httpx.AsyncClient | None = None, *, judge_prompt: str | None = None):
        self.judge_prompt = judge_prompt if judge_prompt is not None else load_prompt("judge")
        self.config = config
        self._owned_client = client is None
        self._client = client or httpx.AsyncClient(follow_redirects=False)

    async def aclose(self) -> None:
        if self._owned_client:
            await self._client.aclose()

    async def complete(
        self, messages: Sequence[dict], tools: Sequence[dict] | None = None
    ) -> dict:
        if not self.config.configured:
            raise SourceError("unavailable", "模型地址、模型名或密钥未配置")
        try:
            url = urlsplit(self.config.base_url)
            valid_url = (
                url.scheme in {"http", "https"} and url.hostname
                and not any((url.username, url.password, url.query, url.fragment))
            )
        except ValueError:
            valid_url = False
        if not valid_url:
            raise SourceError("invalid_input", "模型地址须填写 HTTP 或 HTTPS API 根地址")

        base, model = self.config.target
        body: dict = {"model": model, "messages": list(messages)}
        if tools:
            body["tools"] = list(tools)
        if base == DEFAULT_MODEL_URL and model == DEFAULT_MAIN_MODEL:
            body["thinking"] = {"type": "disabled"}
        try:
            async with asyncio.timeout(self.config.timeout):
                response = await self._client.post(
                    f"{base}/chat/completions",
                    json=body,
                    headers={"Authorization": f"Bearer {self.config.api_key}"},
                    follow_redirects=False,
                    timeout=self.config.timeout,
                )
                response.raise_for_status()
        except httpx.HTTPStatusError as error:
            status = error.response.status_code
            if status in {401, 403}:
                message = "模型服务未接受当前凭据"
            elif status == 429:
                message = "模型服务请求过多，请稍后重试"
            else:
                message = f"模型服务请求失败（HTTP {status}）"
            raise SourceError("unavailable", message, retryable=status == 429 or status >= 500,
                              cause="http_status", http_status=status) from None
        except httpx.TimeoutException as error:
            timeout_causes = {
                httpx.ConnectTimeout: ("connect_timeout", "连接模型服务超时"),
                httpx.PoolTimeout: ("pool_timeout", "等待模型服务连接池超时"),
                httpx.ReadTimeout: ("read_timeout", "等待模型服务返回数据超时"),
                httpx.WriteTimeout: ("write_timeout", "向模型服务发送数据超时"),
            }
            cause, message = timeout_causes.get(type(error), ("transport_timeout", "模型请求传输超时"))
            raise SourceError("unavailable", message, retryable=True, cause=cause) from None
        except TimeoutError:
            raise SourceError("unavailable", f"模型调用超过 {self.config.timeout:g} 秒总时限",
                              retryable=True, cause="deadline") from None
        except (httpx.RequestError, ValueError):
            raise SourceError("unavailable", "模型请求连接或传输失败", retryable=True, cause="connection_error") from None

        try:
            message = response.json()["choices"][0]["message"]
            if not isinstance(message, dict) or message.get("role", "assistant") != "assistant":
                raise ValueError("Expected an assistant message")
            content = message.get("content")
            if content is not None and not isinstance(content, str):
                raise ValueError("Expected text content")
            calls = message.get("tool_calls")
            normalized = {"role": "assistant", "content": content}
            if calls:
                if not isinstance(calls, list) or len(calls) > 16:
                    raise ValueError("Expected a bounded list of tool calls")
                seen: set[str] = set()
                for call in calls:
                    call_id, function = call["id"], call["function"]
                    if (
                        call.get("type", "function") != "function"
                        or not isinstance(call_id, str) or not call_id.strip() or call_id in seen
                        or not isinstance(function["name"], str) or not function["name"].strip()
                        or not isinstance(function["arguments"], str)
                    ):
                        raise ValueError("Malformed tool call")
                    seen.add(call_id)
                normalized["tool_calls"] = calls
                if isinstance(message.get("reasoning_content"), str):
                    normalized["reasoning_content"] = message["reasoning_content"]
            if not calls and (not isinstance(content, str) or not content.strip()):
                raise ValueError("Empty assistant response")
            return normalized
        except (AttributeError, IndexError, KeyError, RecursionError, TypeError, ValueError):
            raise SourceError("invalid_response", "模型返回了不完整的聊天响应") from None

    async def should_start(self, candidate: Mapping) -> bool:
        message = await self.complete(
            [
                {
                    "role": "system",
                    "content": self.judge_prompt,
                },
                {"role": "user", "content": json.dumps(candidate, ensure_ascii=False)},
            ]
        )
        if message.get("tool_calls"):
            raise SourceError("invalid_response", "主动判断模型返回了意外的工具调用")
        return strict_decision(message.get("content"))
