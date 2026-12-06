import json
import logging
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime

logger = logging.getLogger("stardew_partner.model_trace")
logger.propagate = False
model_context: ContextVar[dict] = ContextVar("model_context", default={})


@contextmanager
def model_stage(**context):
    token = model_context.set({**model_context.get(), **context})
    try:
        yield
    finally:
        model_context.reset(token)


def _redact(value, secret):
    if isinstance(value, str):
        return value.replace(secret, "[redacted]") if secret else value
    if isinstance(value, dict):
        return {_redact(key, secret): _redact(item, secret) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_redact(item, secret) for item in value]
    return value


def trace_model(event: str, call_id: str, secret: str, **fields):
    if logger.handlers:
        entry = {"time": datetime.now(UTC).isoformat(), "event": event, "call_id": call_id,
                 **model_context.get(), **fields}
        logger.info("%s", json.dumps(_redact(entry, secret), ensure_ascii=False, separators=(",", ":")))
