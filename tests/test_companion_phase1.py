import base64
from datetime import UTC, datetime, timedelta
import json
from pathlib import Path
import sqlite3
import struct

from fastapi.testclient import TestClient
import pytest

from stardew_partner.companion_service import CompanionCoordinator, create_companion_app
from stardew_partner.source_game import extract_screenshot_png
from stardew_partner.sources import GameIdentity, GameObservation, SourceError
from stardew_partner.store import Store


class FakeGame:
    def __init__(self, ident=None, clock=None, balance=752, location="Farm", shop_open=False, player_name="小星"):
        self._identity = ident or GameIdentity("loaded", "Farm_123", 1)
        self.clock = clock or {"year": 1, "season": "spring", "day": 12, "time_hhmm": 600}
        self.balance = balance
        self.location = location
        self.shop_open = shop_open
        self.player_name = player_name
        self.png_pixel = b"\x20\x80\x40\xff"

    def identity(self):
        return self._identity

    async def observe(self, fields, *, background=False):
        if self._identity.status != "loaded":
            raise SourceError("unavailable", "游戏未加载存档")
        data = {}
        if "balance" in fields:
            data["balance"] = self.balance
        if "location" in fields:
            data["location"] = self.location
        if "game_clock" in fields:
            data["game_clock"] = dict(self.clock)
        if "shop" in fields:
            data["shop"] = {"location": self.location, "is_open": self.shop_open, "items": []}
        if "inventory" in fields:
            data["inventory"] = []
        return GameObservation(self._identity, "2026-12-06T07:00:00Z", data, [])

    async def observe_with_screenshot(self, fields, *, background=False, downsample=2):
        obs = await self.observe(fields, background=background)
        raw_rgba = self.png_pixel * (1280 * 720)
        raw_frame = {
            "ScreenShot": base64.b64encode(raw_rgba).decode("ascii"),
            "MetaData": {"ScreenWidth": 1280, "ScreenHeight": 720},
        }
        return obs, extract_screenshot_png(raw_frame, downsample=downsample), self.player_name


class FakeWiki:
    async def search(self, query, language=None, limit=5):
        return {"items": [{"title": "牛", "page_ref": "https://zh.stardewvalleywiki.com/牛"}], "cached": False}

    async def read_page(self, page_ref, section=None):
        return {"title": "牛", "url": page_ref, "text": "在玛妮的牧场购买，每头 1500g。", "cached": False}


class FakeJudge:
    def __init__(self, decision=True):
        self.decision = decision
        self.seen = []
        self.config = type("Cfg", (), {"configured": True})()

    async def should_start(self, candidate):
        self.seen.append(candidate)
        return self.decision


class FakeMainModel:
    def __init__(self, reply="刚进商店，别忘了给买牛留预算哦。"):
        self.reply = reply
        self.seen = []
        self.config = type("Cfg", (), {"configured": True})()

    async def complete(self, messages, tools=None):
        self.seen.append(messages)
        return {"role": "assistant", "content": self.reply}


def test_store_v3_to_v4_migration(tmp_path):
    db_path = tmp_path / "legacy.sqlite3"
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE save_profiles (
            id TEXT PRIMARY KEY, directory_name TEXT UNIQUE NOT NULL,
            display_name TEXT NOT NULL, source TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE plans (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
            save_profile_id TEXT, scope_key TEXT NOT NULL, title TEXT NOT NULL,
            original_text TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL,
            source TEXT NOT NULL, source_message_id TEXT, evidence_quote TEXT,
            constraints_value TEXT, trigger TEXT, expires TEXT, due_at_utc TEXT,
            goal_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO save_profiles VALUES('s1', 'Farm_1', 'Farm_1', 'smapi', '2026-01-01T00:00:00Z');
        PRAGMA user_version = 3;
        """
    )
    conn.close()

    store = Store(db_path)
    cols = {row["name"] for row in store._connection.execute("PRAGMA table_info(save_profiles)")}
    assert {"last_epoch", "last_game_date_index", "last_game_time_hhmm", "player_name"} <= cols
    assert store._connection.execute("PRAGMA user_version").fetchone()[0] == 4
    assert store.save_profiles()["items"][0]["id"] == "s1"
    store.close()


def test_screenshot_rgba_compression_and_ring_eviction(tmp_path):
    raw_rgba = b"\x10\x20\x30\xff" * (1280 * 720)
    raw = {"ScreenShot": base64.b64encode(raw_rgba).decode("ascii")}
    res = extract_screenshot_png(raw, downsample=2)
    assert res is not None
    png_bytes, w, h, frame_hash = res
    assert (w, h) == (640, 360)
    assert png_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    assert struct.unpack(">II", png_bytes[16:24]) == (640, 360)
    assert len(png_bytes) < 50_000  # Much smaller than 4.9MB base64

    store = Store(":memory:")
    prof = store.register_save("Farm_123")
    files = []
    for idx in range(5):
        p = tmp_path / f"f{idx}.png"
        p.write_bytes(png_bytes)
        files.append(p)
        out = store.save_screenshot_frame(
            prof["id"], p, f"hash-{idx}", len(png_bytes), w, h,
            load_epoch="1", game_clock={"year": 1, "season": "spring", "day": 12, "time_hhmm": 600 + idx * 10},
            location="Farm", max_keep=3,
        )
        for evicted in out["evicted_paths"]:
            Path(evicted).unlink(missing_ok=True)
    listed = store.list_screenshots(prof["id"], limit=10)["items"]
    assert len(listed) == 3
    assert not files[0].exists() and not files[1].exists()
    assert files[4].exists()
    store.close()


@pytest.mark.anyio
async def test_sl_timeline_rollback_boundary_and_policies(tmp_path):
    store = Store(":memory:")
    now = datetime(2026, 12, 6, 12, 0, tzinfo=UTC)
    game = FakeGame(GameIdentity("loaded", "Farm_123", 1), clock={"year": 1, "season": "spring", "day": 12, "time_hhmm": 600})
    coord = CompanionCoordinator(store, game, FakeWiki(), now=lambda: now)
    prof = store.register_save("Farm_123")
    save_id = prof["id"]

    # 1. Create a game_day reminder for Spring 12 (triggers right at 06:00!)
    rem_res = await coord.toolset.call_tool_raw("create_reminder", {
        "title": "春12买草莓", "scope": "save", "trigger_type": "game_day", "relative_days": 0,
    })
    rem_id = rem_res["reminder"]["id"]

    # 2. Create a wall_at reminder & a global preference & a goal
    wall_res = await coord.toolset.call_tool_raw("create_reminder", {
        "title": "现实休息", "scope": "global", "trigger_type": "wall_time",
        "wall_time_iso": (now + timedelta(hours=2)).isoformat(),
    })
    wall_id = wall_res["reminder"]["id"]
    await coord.toolset.call_tool_raw("set_preference", {
        "key": "reply_style", "value": "short_spoken",
    })
    goal_res = await coord.toolset.call_tool_raw("save_goal", {
        "op": "create", "scope": "save", "title": "建造鸡舍", "reserve_gold": 4000,
    })
    goal_id = goal_res["goal"]["id"]

    # Poll at Spring 12 06:00 -> game_day reminder gets queued & delivered!
    await coord.poll_once()
    events = coord.list_bridge_events()["items"]
    rem_ev = next(ev for ev in events if ev["kind"] == "reminder")
    coord.ack_delivery(rem_ev["seq"])
    assert store.get_plan(rem_id, save_id)["state"] == "delivered"

    # At Spring 12 11:00, player marks goal completed
    game.clock = {"year": 1, "season": "spring", "day": 12, "time_hhmm": 1100}
    await coord.poll_once()
    await coord.toolset.call_tool_raw("save_goal", {"op": "complete", "goal_id": goal_id})
    assert store.get_plan(goal_id, save_id)["state"] == "completed"

    # Player SL reloads back to Spring 12 06:00 (epoch 1 -> epoch 2)!
    game._identity = GameIdentity("loaded", "Farm_123", 2)
    game.clock = {"year": 1, "season": "spring", "day": 12, "time_hhmm": 600}
    poll_res = await coord.poll_once()
    assert poll_res["rollback"] is not None
    # Game reminder auto-restored to pending (even though delivered at 06:00!)
    assert store.get_plan(rem_id, save_id)["state"] == "pending"
    # Goal marked needs_recheck, not blindly overwritten
    goal_after = store.get_plan(goal_id, save_id)
    assert goal_after["state"] == "completed"
    assert goal_after["needs_recheck"] == 1
    # wall_at reminder & global pref untouched
    assert store.get_plan(wall_id, save_id)["state"] == "pending"
    assert any(p["key"] == "reply_style" for p in store.preferences(save_id)["items"])

    # Confirm restoring the goal via MCP tool
    restored = await coord.toolset.call_tool_raw("save_goal", {
        "op": "confirm_rollback", "goal_id": goal_id, "rollback_action": "restore",
    })
    assert restored["goal"]["state"] == "active"
    assert restored["goal"]["needs_recheck"] == 0

    # Sleeping into Spring 13 (day 13 06:00) on epoch 3 does NOT trigger rollback
    game._identity = GameIdentity("loaded", "Farm_123", 3)
    game.clock = {"year": 1, "season": "spring", "day": 13, "time_hhmm": 600}
    poll_next = await coord.poll_once()
    assert poll_next["rollback"] is None
    await coord.shutdown()


@pytest.mark.anyio
async def test_mcp_tools_flattened_and_screenshot_gating(tmp_path):
    store = Store(":memory:")
    game = FakeGame(GameIdentity("title", None, 1))
    coord = CompanionCoordinator(store, game, FakeWiki(), expose_screenshot_tools=False)

    names = {tool["name"] for tool in coord.toolset.list_tools()}
    assert "save_goal" in names and "create_reminder" in names and "set_preference" in names
    assert "get_screenshot" not in names and "list_screenshots" not in names

    # Offline save write requires explicit save_profile_id if a save exists, or clear message
    store.register_save("Farm_A")
    err = await coord.toolset.call_tool("save_goal", {"op": "create", "scope": "save", "title": "买牛"})
    assert err["isError"] is True
    assert "save_profile_id" in err["content"][0]["text"]

    # Preference scope validation
    bad_pref = await coord.toolset.call_tool("set_preference", {
        "key": "proactivity_level", "value": "low", "scope": "save",
    })
    assert bad_pref["isError"] is True

    # Enable vision in Phase 2 -> screenshot tools appear and return image block
    coord.toolset.expose_screenshot_tools = True
    assert "get_screenshot" in {t["name"] for t in coord.toolset.list_tools()}
    game._identity = GameIdentity("loaded", "Farm_A", 2)
    shot = await coord.toolset.call_tool("get_screenshot", {"target": "current"})
    assert not shot["isError"]
    assert shot["content"][1]["type"] == "image"
    assert shot["content"][1]["mimeType"] == "image/png"
    await coord.shutdown()


def test_mcp_http_and_bridge_proactive_quiet_lifecycle(tmp_path):
    store = Store(":memory:")
    game = FakeGame(GameIdentity("loaded", "Farm_123", 1), balance=1200, location="Farm", shop_open=False)
    judge = FakeJudge(decision=True)
    main = FakeMainModel()
    coord = CompanionCoordinator(
        store, game, FakeWiki(), main=main, judge=judge, screenshot_dir=tmp_path / "shots", poll_seconds=30
    )
    app = create_companion_app(coord, background=False)

    with TestClient(app) as client:
        # 1. Streamable HTTP MCP initialize + tools/list + tools/call
        init = client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        assert init.status_code == 200
        assert "Mcp-Session-Id" in init.headers
        assert client.post("/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"}).status_code == 202

        created = client.post("/mcp", json={
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": "save_goal", "arguments": {
                "op": "create", "scope": "save", "title": "攒钱买牛", "reserve_gold": 1500, "tags": ["livestock", "money"],
            }},
        }).json()
        assert not created["result"]["isError"]

        # 2. Initial brief includes active goal
        brief = client.get("/bridge/brief").json()
        assert "攒钱买牛" in brief["brief_text"]

        # 3. Poll baseline then open shop -> enriched judge gets balance/clock/constraints
        import asyncio
        asyncio.run(coord.poll_once())
        game.location = "SeedShop"
        game.shop_open = True
        asyncio.run(coord.poll_once())
        assert len(judge.seen) == 1
        assert judge.seen[0]["balance"] == 1200
        assert judge.seen[0]["goal"]["constraints"] == {"reserve_gold": 1500}

        events = client.get("/bridge/events?after=0").json()["items"]
        opp = next(ev for ev in events if ev["kind"] == "opportunity")

        # 4. Quiet control immediately revokes queued opportunity
        quiet_res = client.post("/mcp", json={
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": {"name": "companion_control", "arguments": {"op": "quiet", "duration_minutes": 10}},
        }).json()
        assert not quiet_res["result"]["isError"]
        ready = client.post("/bridge/ready", json={"seq": opp["seq"]}).json()
        assert ready["ready"] is False
        assert ready["reason"] == "not_found_or_delivered"
        assert client.get("/bridge/events?after=0").json()["items"] == []

        # 5. Unquiet and switch save -> injects save_changed boundary
        client.post("/mcp", json={
            "jsonrpc": "2.0", "id": 4, "method": "tools/call",
            "params": {"name": "companion_control", "arguments": {"op": "unquiet"}},
        })
        game._identity = GameIdentity("loaded", "Farm_B", 2)
        game.player_name = "阿星B"
        asyncio.run(coord.poll_once())
        events_after = client.get(f"/bridge/events?after={opp['seq']}").json()["items"]
        assert any(ev["kind"] == "save_changed" and ev["mode"] == "inject" for ev in events_after)
