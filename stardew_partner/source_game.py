"""Read-only access to the original StarDojo bridge and local SMAPI log."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Collection, Mapping
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import datetime, timezone
from hashlib import sha256
import ipaddress
import json
import os
from pathlib import Path
import re
import struct
from typing import Literal
import zlib

from .source_models import SourceError

OBSERVE_REQUEST = b"observe_v2%3"
FRAME_END = b"<EOF>"
MAX_FRAME_BYTES = 64 * 1024 * 1024
OBSERVATION_FIELDS = frozenset(
    {"balance", "inventory", "game_clock", "location", "shop", "crops", "farm"}
)
_LOG_LOADED = re.compile(r"Context: loaded save ['\"](?P<directory>.+?)['\"](?:[.,; ]|$)")
_LOG_TITLE = re.compile(r"Context: returning to title\b")
_LOG_ANCHOR_BYTES = 256
_MAX_LOG_LINE_BYTES = 16 * 1024


@dataclass(frozen=True)
class GameIdentity:
    status: Literal["loaded", "title", "unknown"] = "unknown"
    directory_name: str | None = None
    epoch: int = 0
    marker: str | None = field(default=None, compare=False)

    @property
    def generation(self) -> str | int:
        return self.marker or self.epoch


@dataclass(frozen=True)
class GameObservation:
    identity: GameIdentity
    observed_at: str
    data: dict
    missing: list[str]


def default_smapi_path() -> Path | None:
    appdata = os.getenv("APPDATA")
    if appdata:
        return Path(appdata) / "StardewValley" / "ErrorLogs" / "SMAPI-latest.txt"
    return None


class SmapiIdentity:
    def __init__(self, log_path: Path | None):
        self.log_path = log_path
        self._file: tuple[int, int] | None = None
        self._offset = 0
        self._anchor = b""
        self._discard_partial = False
        self._state = GameIdentity()

    def _reset(self) -> None:
        if self._file is not None or self._state.status != "unknown":
            self._state = GameIdentity(epoch=self._state.epoch + 1)
        self._file = None
        self._offset = 0
        self._anchor = b""
        self._discard_partial = False

    def _accept_line(self, line: bytes) -> None:
        text = line.rstrip(b"\r\n").decode("utf-8-sig", errors="replace")
        loaded = _LOG_LOADED.search(text)
        marker = sha256(repr((self._file, self._offset)).encode() + line).hexdigest()[:24]
        if loaded:
            directory = loaded.group("directory").strip()
            if directory and directory not in {".", ".."} and Path(directory).name == directory and "\\" not in directory:
                self._state = GameIdentity("loaded", directory, self._state.epoch + 1, marker)
        elif _LOG_TITLE.search(text):
            self._state = GameIdentity("title", None, self._state.epoch + 1, marker)

    def read(self) -> GameIdentity:
        if self.log_path is None:
            return self._state
        try:
            with self.log_path.open("rb") as handle:
                info = os.fstat(handle.fileno())
                identity = (info.st_dev, info.st_ino)
                replaced = self._file != identity or info.st_size < self._offset
                if not replaced and self._anchor:
                    handle.seek(self._offset - len(self._anchor))
                    replaced = handle.read(len(self._anchor)) != self._anchor
                if replaced:
                    self._reset()
                    self._file = identity
                handle.seek(self._offset)
                while line := handle.readline(_MAX_LOG_LINE_BYTES + 1):
                    if line.endswith(b"\n"):
                        if not self._discard_partial and len(line) <= _MAX_LOG_LINE_BYTES:
                            self._accept_line(line)
                        self._discard_partial = False
                    elif len(line) > _MAX_LOG_LINE_BYTES or self._discard_partial:
                        self._discard_partial = True
                    else:
                        # The writer may still be writing this line. Read it next time.
                        break
                    self._offset = handle.tell()
                start = max(0, self._offset - _LOG_ANCHOR_BYTES)
                handle.seek(start)
                self._anchor = handle.read(self._offset - start)
        except OSError:
            self._reset()
        return self._state


def _integer(value: object, minimum: int, maximum: int | None = None) -> bool:
    return type(value) is int and value >= minimum and (maximum is None or value <= maximum)


def _plain_text(value: object, maximum: int = 240) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()[:maximum]
    return None


def project_observation(raw: Mapping, fields: Collection[str]) -> tuple[dict, list[str]]:
    """Project known StarDojo fields without exposing frames, images or menu prices."""
    player = raw.get("Player")
    player = player if isinstance(player, dict) else {}
    clock = raw.get("GameState")
    clock = clock if isinstance(clock, dict) else {}
    location = _plain_text(player.get("Location"))
    result = {}
    if "balance" in fields and _integer(player.get("Money"), 0):
        result["balance"] = player["Money"]
    if "location" in fields and location:
        result["location"] = location
    if "game_clock" in fields:
        year, season, day, time = (
            clock.get("Year"), clock.get("Season"), clock.get("DayOfMonth"), clock.get("Time")
        )
        if (
            _integer(year, 1)
            and isinstance(season, str) and season in {"spring", "summer", "fall", "winter"}
            and _integer(day, 1, 28)
            and _integer(time, 600, 2600) and time % 100 < 60 and time % 10 == 0
        ):
            result["game_clock"] = {"year": year, "season": season, "day": day, "time_hhmm": time}
    inventory = player.get("Inventory")
    if "inventory" in fields and isinstance(inventory, list):
        items = []
        for slot, item in enumerate(inventory[:120], 1):
            if isinstance(item, dict):
                name = _plain_text(item.get("Name"))
                if name and _integer(item.get("Quantity"), 1):
                    items.append({"slot": slot, "name": name, "quantity": item["Quantity"]})
        result["inventory"] = items
    menu = raw.get("CurrentMenuData")
    if "shop" in fields and isinstance(menu, dict) and isinstance(menu.get("type"), str):
        stock = menu.get("shopMenuData")
        items = (
            [{"name": name} for item in stock[:100]
             if isinstance(item, dict) and (name := _plain_text(item.get("name")))]
            if isinstance(stock, list) else []
        )
        result["shop"] = {"location": location, "is_open": menu["type"] == "ShopMenu", "items": items}

    crops = raw.get("Crops")
    if "crops" in fields and location and isinstance(crops, list):
        items = [
            {key: item[key] for key in ("id", "position", "isWatered", "isDead", "forage_crop", "current_phase")
             if key in item and (type(item[key]) in {int, bool} or _plain_text(item[key]))}
            for item in crops[:100] if isinstance(item, dict)
        ]
        result["crops"] = {"location": location, "items": items, "current_map_only": True, "truncated": len(crops) > 100}

    farm = raw.get("Farm")
    if "farm" in fields and isinstance(farm, dict) and isinstance(farm.get("Buildings"), list):
        buildings = []
        for item in farm["Buildings"][:100]:
            if isinstance(item, dict) and (name := _plain_text(item.get("type"))):
                building = {"type": name}
                position = _plain_text(item.get("position"))
                if position:
                    building["position"] = position
                if _integer(item.get("upgradeLevel"), 0):
                    building["upgrade_level"] = item["upgradeLevel"]
                buildings.append(building)
        result["farm"] = {"buildings": buildings, "animals_available": False}
    return result, sorted(set(fields) - result.keys())


def _png_chunk(tag: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)


def _encode_rgba_png(rgba: bytes, width: int, height: int, *, downsample: int = 2) -> tuple[bytes, int, int]:
    stride = width * 4
    if downsample > 1 and width >= downsample * 2 and height >= downsample * 2:
        new_w = width // downsample
        new_h = height // downsample
        step = downsample * 4
        rows = []
        for y in range(0, new_h * downsample, downsample):
            row_start = y * stride
            row_mv = memoryview(rgba)[row_start:row_start + new_w * step]
            sampled = bytearray(1 + new_w * 4)
            for x in range(new_w):
                src = x * step
                dst = 1 + x * 4
                sampled[dst:dst + 4] = row_mv[src:src + 4]
            rows.append(bytes(sampled))
        raw_scanlines = b"".join(rows)
        out_w, out_h = new_w, new_h
    else:
        raw_scanlines = b"".join(b"\x00" + rgba[y * stride:(y + 1) * stride] for y in range(height))
        out_w, out_h = width, height
    ihdr = struct.pack(">IIBBBBB", out_w, out_h, 8, 6, 0, 0, 0)
    compressed = zlib.compress(raw_scanlines, level=6)
    png = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", compressed) + _png_chunk(b"IEND", b"")
    return png, out_w, out_h


def extract_screenshot_png(raw: Mapping, *, downsample: int = 2) -> tuple[bytes, int, int, str] | None:
    """Decode StarDojo's ScreenShot base64 payload into a compressed PNG + (width, height, sha256)."""
    encoded = raw.get("ScreenShot") or raw.get("Screenshot") or raw.get("screenshot")
    if not isinstance(encoded, str) or len(encoded) < 32:
        return None
    try:
        blob = base64.b64decode(encoded, validate=False)
    except (ValueError, TypeError):
        return None
    if not blob:
        return None
    if blob.startswith(b"\x89PNG\r\n\x1a\n") and len(blob) >= 24:
        width, height = struct.unpack(">II", blob[16:24])
        return blob, width, height, sha256(blob).hexdigest()
    meta = raw.get("MetaData") if isinstance(raw.get("MetaData"), Mapping) else {}
    width = meta.get("ScreenWidth") if isinstance(meta.get("ScreenWidth"), int) else 1280
    height = meta.get("ScreenHeight") if isinstance(meta.get("ScreenHeight"), int) else 720
    if len(blob) != width * height * 4:
        # Fallback to common 16:9 resolutions if MetaData omits ScreenWidth/Height.
        matched = next(((w, h) for w, h in ((1280, 720), (1920, 1080), (2560, 1440), (800, 600))
                        if len(blob) == w * h * 4), None)
        if not matched:
            return None
        width, height = matched
    png_bytes, out_w, out_h = _encode_rgba_png(blob, width, height, downsample=downsample)
    return png_bytes, out_w, out_h, sha256(png_bytes).hexdigest()


class GameSource:
    def __init__(
        self, log_path: Path | None = None, host: str = "127.0.0.1",
        port: int = 10783, timeout: float = 5, max_bytes: int = MAX_FRAME_BYTES, *, probe_timeout: float = 0.5,
    ):
        if host != "localhost":
            try:
                local = ipaddress.ip_address(host).is_loopback
            except ValueError:
                local = False
            if not local:
                raise ValueError("StarDojo 地址必须是本机回环地址")
        self._identity = SmapiIdentity(Path(log_path) if log_path is not None else default_smapi_path())
        self.host = host
        self.port = port
        self.timeout = timeout
        self.probe_timeout = probe_timeout
        self.max_bytes = max_bytes
        self._lock = asyncio.Lock()
        self._foreground_waiters = 0

    def identity(self) -> GameIdentity:
        return self._identity.read()

    async def reachable(self) -> bool:
        writer = None
        try:
            async with asyncio.timeout(self.probe_timeout):
                _, writer = await asyncio.open_connection(self.host, self.port)
                return True
        except (OSError, TimeoutError):
            return False
        finally:
            if writer:
                writer.close()
                with suppress(OSError):
                    await writer.wait_closed()

    async def _read_frame(self) -> Mapping:
        writer = None
        reply = bytearray()
        try:
            async with asyncio.timeout(self.timeout):
                reader, writer = await asyncio.open_connection(self.host, self.port)
                writer.write(OBSERVE_REQUEST)
                await writer.drain()
                while not reply.endswith(FRAME_END):
                    chunk = await reader.read(65536)
                    if not chunk:
                        raise SourceError("unavailable", "StarDojo 响应未完整结束", retryable=True, cause="incomplete_frame")
                    reply.extend(chunk)
                    if len(reply) > self.max_bytes:
                        raise SourceError("unavailable", "StarDojo 响应超过大小限制")
        except TimeoutError:
            if writer is None:
                message, cause = "连接 StarDojo 超时", "connect_timeout"
            else:
                message, cause = "StarDojo 已连接，但等待游戏数据超时", "read_timeout"
            raise SourceError("unavailable", message, retryable=True, cause=cause) from None
        except OSError:
            raise SourceError("unavailable", "StarDojo 连接中断", retryable=True, cause="connection_error") from None
        finally:
            if writer is not None:
                writer.close()
        try:
            del reply[-len(FRAME_END):]
            payload = json.loads(reply)
        except (ValueError, RecursionError):
            raise SourceError("unavailable", "StarDojo 未返回有效的游戏观察", retryable=True, cause="invalid_frame") from None
        if not isinstance(payload, dict) or not isinstance(payload.get("Player"), dict):
            raise SourceError("unavailable", "StarDojo 缺少玩家观察", retryable=True)
        return payload

    async def _observe_raw(
        self, fields: Collection[str], *, background: bool = False
    ) -> tuple[GameObservation, Mapping]:
        if not fields or set(fields) - OBSERVATION_FIELDS:
            raise SourceError("invalid_input", "请求的游戏字段无效")
        if background and (self._foreground_waiters or self._lock.locked()):
            raise SourceError("busy", "正在处理用户的游戏查询", retryable=True)
        waiting = not background
        if waiting:
            self._foreground_waiters += 1
        try:
            async with self._lock:
                if waiting:
                    self._foreground_waiters -= 1
                    waiting = False
                before = self.identity()
                if before.status == "title":
                    raise SourceError("unavailable", "游戏正处于标题界面")
                if background and before.status != "loaded":
                    raise SourceError("unavailable", "还未确认当前存档")
                frame = await self._read_frame()
                observed_at = datetime.now(timezone.utc).isoformat()
                after = self.identity()
                if after != before or after.generation != before.generation:
                    raise SourceError("context_changed", "读取期间存档状态发生变化，请重新查询", retryable=True)
                data, missing = project_observation(frame, fields)
                return GameObservation(after, observed_at, data, missing), frame
        finally:
            if waiting:
                self._foreground_waiters -= 1

    async def observe(self, fields: Collection[str], *, background: bool = False) -> GameObservation:
        observation, _ = await self._observe_raw(fields, background=background)
        return observation

    async def observe_with_screenshot(
        self, fields: Collection[str], *, background: bool = False, downsample: int = 2
    ) -> tuple[GameObservation, tuple[bytes, int, int, str] | None, str | None]:
        """Observe game fields plus decoded PNG screenshot and raw player name."""
        observation, frame = await self._observe_raw(fields, background=background)
        player = frame.get("Player") if isinstance(frame.get("Player"), Mapping) else {}
        player_name = _plain_text(player.get("Name"))
        return observation, extract_screenshot_png(frame, downsample=downsample), player_name
