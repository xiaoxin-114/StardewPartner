import logging
from contextlib import contextmanager
from logging.handlers import RotatingFileHandler
from pathlib import Path

from .config import LogSettings
from .model_trace import logger as model_logger


class PollAccessFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # Uvicorn access args: client, method, path, HTTP version, status.
        args = record.args
        if isinstance(args, tuple) and len(args) == 5:
            _, method, target, _, status = args
            path = str(target).partition("?")[0]
            poll = path in {"/health", "/bridge/events", "/bridge/status"}
            if method in {"GET", "POST"} and poll and isinstance(status, int) and 200 <= status < 300:
                return False
        return True


@contextmanager
def model_io_log(settings: LogSettings, directory: Path):
    path = directory / "model-io.jsonl"
    handler = RotatingFileHandler(path, maxBytes=settings.max_bytes, backupCount=settings.backup_count, encoding="utf-8")
    previous_level = model_logger.level
    model_logger.setLevel(logging.INFO)
    model_logger.addHandler(handler)
    try:
        yield path
    finally:
        model_logger.removeHandler(handler)
        handler.close()
        model_logger.setLevel(previous_level)


@contextmanager
def application_logs(settings: LogSettings, directory: Path):
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "stardew-partner.log"
    file = RotatingFileHandler(path, maxBytes=settings.max_bytes, backupCount=settings.backup_count, encoding="utf-8")
    console = logging.StreamHandler()
    logger = logging.getLogger("stardew_partner")
    access = logging.getLogger("uvicorn.access")
    previous_level = logger.level
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    poll_filter = PollAccessFilter()
    try:
        logger.setLevel(settings.level)
        for handler in (file, console):
            handler.setFormatter(formatter)
            logger.addHandler(handler)
        if settings.level != "DEBUG":
            access.addFilter(poll_filter)
        yield path
    finally:
        access.removeFilter(poll_filter)
        for handler in (file, console):
            logger.removeHandler(handler)
            handler.close()
        logger.setLevel(previous_level)
