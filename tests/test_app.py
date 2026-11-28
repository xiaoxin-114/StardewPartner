import asyncio
import json
import time
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from stardew_partner.domain import CompanionChange, InputError, WallTrigger, normalize_schedule, timestamp
from stardew_partner.runtime import Runtime
from stardew_partner.sources import GameIdentity, GameObservation
from stardew_partner.store import Store
from stardew_partner.web import create_app


class TestGame:
    __test__ = False

    def __init__(self, now, status="loaded"):
        self.now = now
        self.status, self.directory_name, self.epoch = status, "farm_123", 1
        self.balance, self.location = 2050, "Town"

    def identity(self):
        return GameIdentity(self.status, self.directory_name if self.status == "loaded" else None, self.epoch)

    async def observe(self, fields, *, background=False):
        data = {
            "balance": self.balance,
            "location": self.location,
            "game_clock": {"year": 1, "season": "spring", "day": 12, "time_hhmm": 900},
            "inventory": [{"slot": 1, "name": "土豆种子", "quantity": 20}],
        }
        return GameObservation(self.identity(), timestamp(self.now()), {key: data[key] for key in fields if key in data}, [])


class TestWiki:
    __test__ = False


class TestModel:
    __test__ = False

    def __init__(self, replies):
        self.replies = iter(replies)
        self.calls = []

    async def complete(self, messages, tools=None):
        self.calls.append((json.loads(json.dumps(messages)), tools))
        return next(self.replies)


class TestJudge:
    __test__ = False

    def __init__(self, decisions):
        self.decisions = iter(decisions)
        self.calls = []

    async def should_start(self, candidate):
        self.calls.append(candidate)
        return next(self.decisions)


def make_runtime(tmp_path, replies=(), decisions=()):
    now = lambda: datetime.now(UTC)
    return Runtime(Store(tmp_path / "test.sqlite3"), TestGame(now), TestWiki(),
                   TestModel(replies), TestJudge(decisions), now=now)


def wait_turn(client, identifier):
    for _ in range(150):
        response = client.get(f"/api/turns/{identifier}")
        assert response.status_code == 200, response.json()
        detail = response.json()
        if detail["status"] not in {"pending", "running"}:
            return detail
        time.sleep(0.01)
    pytest.fail("轮次未结束")


def function(name, arguments):
    return {"role": "assistant", "content": None, "tool_calls": [
        {"id": "call-1", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}},
    ]}


def test_api_model_tool_roundtrip_and_plan_write(tmp_path):
    runtime = make_runtime(tmp_path, [
        function("game_observe", {"fields": ["balance"]}), {"role": "assistant", "content": "你现在有 2050 金。"},
        function("plans_change", {"op": "create", "kind": "goal", "scope": "save", "title": "攒钱买牛",
                                  "original_text": "我想攒钱买牛", "tag_codes": ["money", "livestock"],
                                  "evidence": {"quote": "我想攒钱买牛"}}),
        {"role": "assistant", "content": "已记下你的买牛目标。"},
    ])
    with TestClient(create_app(runtime, background=False)) as client:
        opened = client.post("/api/conversations", json={})
        assert opened.status_code == 201
        conversation = opened.json()["conversation_id"]
        assert client.get("/api/state").json()["game_ready"]
        turn = {"conversation_id": conversation, "request_id": "money", "text": "我现在有多少钱？"}
        response = client.post("/api/turns", json=turn)
        assert response.status_code == 202, response.json()
        result = wait_turn(client, response.json()["turn_id"])
        assert result["reply"] == "你现在有 2050 金。", result
        sent_to_model = runtime.main.calls[1][0][-1]
        assert sent_to_model["role"] == "tool"
        assert sent_to_model["tool_call_id"] == "call-1"
        assert json.loads(sent_to_model["content"])["data"]["fields"]["balance"] == 2050
        assert client.post("/api/turns", json={**turn, "text": "另一条"}).status_code == 409
        turn.update(request_id="create-goal", text="我想攒钱买牛")
        response = client.post("/api/turns", json=turn)
        assert response.status_code == 202, response.json()
        result = wait_turn(client, response.json()["turn_id"])
        assert result["status"] == "completed"
        listed = client.get("/api/plans").json()["items"]
        assert len(listed) == 1 and set(listed[0]["tag_codes"]) == {"money", "livestock"}
        assert result["receipts"]
        assert client.post("/api/settings", headers={"Origin": "https://example.org"}, json={}).status_code == 403


def test_schedule_dst_and_game_clock():
    spec = WallTrigger.model_validate({"kind": "wall_at", "date_spec": {"relative_days": 1}, "local_hhmm": "19:30"})
    trigger, expires = normalize_schedule(spec, None, "Asia/Shanghai", datetime(2026, 11, 27, 0, tzinfo=UTC), None)
    assert trigger["due_at_utc"] == "2026-11-28T11:30:00Z"
    assert expires["expires_at_utc"] == "2026-11-28T16:00:00Z"
    spec = WallTrigger.model_validate({"kind": "wall_at", "date_spec": {"year": 2026, "month": 11, "day": 1}, "local_hhmm": "01:30"})
    with pytest.raises(InputError, match="两个"):
        normalize_schedule(spec, None, "America/New_York", datetime(2026, 10, 31, 0, tzinfo=UTC), None)


def test_proactive_uses_two_models_and_writes_after_ack(tmp_path):
    async def run():
        runtime = make_runtime(tmp_path, [
            {"role": "assistant", "content": "给买牛留点钱吗？"},
            function("plans_change", {"op": "edit", "plan_id": "PLACEHOLDER", "expected_version": 1,
                                      "constraints": {"reserve_gold": 1500}, "evidence": {"quote": "好，留 1500"}}),
            {"role": "assistant", "content": "已记下保留 1500 金。"},
        ], [False, True])
        runtime.store.change_settings("companion_enabled", True, next(
            item["version"] for item in runtime.store.settings()["items"] if item["key"] == "companion_enabled"
        ))
        scope = runtime.scope()
        conversation = runtime.store.conversation()["conversation_id"]
        runtime.select_conversation(conversation)
        runtime.store.change_plan({"op": "create", "kind": "goal", "scope": "save", "title": "攒钱买牛",
                                   "tag_codes": ["money", "livestock"], "original_text": "攒钱买牛"},
                                  scope, request_id="g1")
        await runtime.poll_game(scope, 1)
        assert not runtime.judge.calls and not runtime.main.calls
        runtime.game.location = "SeedShop"
        await runtime.poll_game(scope, 1)
        await asyncio.gather(*list(runtime.tasks))
        assert len(runtime.judge.calls) == 1 and not runtime.main.calls
        runtime.game.now = lambda: runtime.now() + timedelta(seconds=1)
        runtime.game.location = "Town"
        await runtime.poll_game(scope, 1)
        runtime.game.location = "SeedShop"
        await runtime.poll_game(scope, 1)
        await asyncio.gather(*list(runtime.tasks))
        assert len(runtime.judge.calls) == 2
        assert len(runtime.main.calls) == 1 and runtime.main.calls[0][1] is None
        notifications = runtime.event_feed(0, 20)["items"]
        assert len(notifications) == 1
        notice = notifications[0]
        assert not runtime.store.messages(conversation, scope)["items"]
        await runtime.acknowledge(notice["id"], notice["attempt_version"], conversation)
        await runtime.acknowledge(notice["id"], notice["attempt_version"], conversation)
        messages = runtime.store.messages(conversation, scope)["items"]
        assert len(messages) == 1 and messages[0]["notice_id"] == notice["id"]
        runtime.game.location = "Town"
        await runtime.poll_game(scope, 1)
        runtime.game.location = "SeedShop"
        await runtime.poll_game(scope, 1)
        await asyncio.gather(*list(runtime.tasks))
        assert len(runtime.judge.calls) == 2
        next_call = next(runtime.main.replies)
        function_call = next_call["tool_calls"][0]["function"]
        function_call["arguments"] = function_call["arguments"].replace("PLACEHOLDER", notice["plan_id"])
        from itertools import chain
        runtime.main.replies = chain([next_call], runtime.main.replies)
        following = runtime.start_turn(conversation, "continue", "好，留 1500", notice["id"])
        await asyncio.gather(*list(runtime.tasks))
        turn = runtime.store.get_turn(following["turn_id"], scope)
        assert turn["status"] == "completed"
        assert runtime.store.get_plan(notice["plan_id"], scope)["constraints"]["reserve_gold"] == 1500
        assert notice["id"] in runtime.main.calls[1][0][0]["content"]
    asyncio.run(run())


def test_wall_reminder_when_title_and_without_models(tmp_path):
    runtime = make_runtime(tmp_path)
    runtime.game.status = "title"
    runtime.main = runtime.judge = None
    with TestClient(create_app(runtime, background=False)) as client:
        current = next(item for item in client.get("/api/settings").json()["items"] if item["key"] == "companion_enabled")
        assert client.patch("/api/settings", json={"key": current["key"], "value": True,
                                                     "expected_version": current["version"]}).status_code == 200
        due = runtime.now() - timedelta(minutes=5)
        ends = runtime.now() + timedelta(minutes=30)
        result = runtime.store.change_plan(
            {"op": "create", "kind": "reminder", "title": "休息", "original_text": "提醒我休息", "scope": "global",
             "trigger": {"kind": "wall_at", "due_at_utc": timestamp(due), "timezone": "Asia/Shanghai"},
             "expires": {"expires_at_utc": timestamp(ends)}}, None, request_id="reminder")
        runtime.reconcile_reminders()
        event = client.get("/api/events").json()["items"][0]
        assert event["text"] == "提醒：休息"
        acknowledgement = client.post(f'/api/notices/{event["id"]}/ack', json={"attempt_version": event["attempt_version"]})
        assert acknowledgement.status_code == 200, acknowledgement.json()
        runtime.reconcile_reminders()
        assert runtime.store.get_plan(result["plan_id"], None)["state"] == "delivered"
        assert client.get("/api/events").json()["items"][-1]["state"] == "delivered"

def test_cutoff_can_be_edited_without_replacing_trigger(tmp_path):
    runtime = make_runtime(tmp_path)
    with TestClient(create_app(runtime, background=False)) as client:
        response = client.post("/api/plans", json={
            "request_id": "create-reminder", "kind": "reminder", "scope": "global",
            "title": "休息", "original_text": "明晚七点提醒休息",
            "trigger": {"kind": "wall_at", "date_spec": {"relative_days": 1}, "local_hhmm": "19:00",
                        "timezone": "Asia/Shanghai"},
        })
        assert response.status_code == 201, response.json()
        plan = response.json()
        previous = runtime.store.get_plan(plan["plan_id"], None)["trigger"]
        response = client.patch(f'/api/plans/{plan["plan_id"]}', json={
            "request_id": "move-cutoff", "op": "edit", "expected_version": plan["version"],
            "expires": {"kind": "wall", "date_spec": {"relative_days": 1}, "local_hhmm": "22:00"},
        })
        assert response.status_code == 200, response.json()
        edited = runtime.store.get_plan(plan["plan_id"], None)
        assert edited["trigger"] == previous
        assert edited["expires"]["expires_at_utc"].endswith("T14:00:00Z")
        assert client.post("/api/companion", json={"op": "start"}).status_code == 422


@pytest.mark.parametrize("interrupt", ["leave", "quiet_then_resume"])
def test_late_approval_after_leaving_skips_the_main_model(tmp_path, interrupt):
    async def run(interrupt):
        runtime = make_runtime(tmp_path)
        queued = asyncio.Event()
        released = asyncio.Event()

        class LateJudge:
            async def should_start(self, candidate):
                queued.set()
                await released.wait()
                return True

        runtime.judge = LateJudge()
        runtime.store.change_settings("companion_enabled", True, next(
            item["version"] for item in runtime.store.settings()["items"] if item["key"] == "companion_enabled"
        ))
        scope = runtime.scope()
        conversation = runtime.store.conversation(scope=scope)["conversation_id"]
        runtime.select_conversation(conversation)
        runtime.store.change_plan({"op": "create", "kind": "goal", "scope": "save", "title": "攒钱",
                                   "original_text": "攒钱", "tag_codes": ["money"]}, scope)
        await runtime.poll_game(scope, 1)
        runtime.game.location = "SeedShop"
        await runtime.poll_game(scope, 1)
        await asyncio.wait_for(queued.wait(), 1)
        if interrupt == "leave":
            runtime.game.location = "Town"
        else:
            runtime.companion(CompanionChange(op="quiet"))
            runtime.companion(CompanionChange(op="unquiet"))
        released.set()
        await asyncio.gather(*list(runtime.tasks))
        assert not runtime.main.calls
        assert not runtime.event_feed(0, 20)["items"]

    asyncio.run(run(interrupt))


def test_historical_load_log_does_not_prove_game_online(tmp_path):
    import socket

    from stardew_partner.sources import GameSource

    path = tmp_path / "SMAPI-latest.txt"
    path.write_text("[23:18:33 TRACE SMAPI] Context: loaded save 'farm_123', starting spring 12 Y1.\n")
    runtime = make_runtime(tmp_path)
    with socket.socket() as unlistening:
        unlistening.bind(("127.0.0.1", 0))
        runtime.game = GameSource(log_path=path, port=unlistening.getsockname()[1])
        with TestClient(create_app(runtime, background=False)) as client:
            state = client.get("/api/state").json()
            assert state["game_status"] == "unknown"
            assert not state["game_ready"] and state["save_profile"] is None
            assert not client.get("/api/save-profiles").json()["items"]


def test_chat_actions_distinguish_intents_and_reuse_same_effect(tmp_path):
    store = Store(tmp_path / "actions.sqlite3")
    profile = store.register_save("farm_123")["id"]
    conversation = store.conversation()["conversation_id"]
    original = "我想攒钱买牛，也想修桥"
    turn = store.begin_turn(conversation, "actions", original, profile, epoch="same")["turn_id"]
    request = {"op": "create", "kind": "goal", "scope": "save", "original_text": original,
               "title": "攒钱买牛", "evidence": {"quote": original}}
    first = store.change_plan(request, profile, turn_id=turn)
    other = store.change_plan({**request, "title": "修理桥"}, profile, turn_id=turn)
    assert first["plan_id"] != other["plan_id"]
    store.recover_turns()
    with pytest.raises(Exception, match="读档代次"):
        store.begin_turn(conversation, "actions", original, profile, retry=True, epoch="different")
    restarted = store.begin_turn(conversation, "actions", original, profile, retry=True, epoch="same")
    assert restarted["turn_id"] == turn
    replay = store.change_plan({**request, "evidence": {"quote": "我想攒钱买牛"}}, profile, turn_id=turn)
    assert replay["receipt_id"] == first["receipt_id"]
    assert len(store.search_plans(profile)["items"]) == 2

def test_pre_display_check_hides_a_queued_opportunity_after_leaving(tmp_path):
    async def run():
        runtime = make_runtime(tmp_path, [{"role": "assistant", "content": "给买牛留点钱？"}], [True])
        runtime.store.change_settings("companion_enabled", True, next(
            item["version"] for item in runtime.store.settings()["items"] if item["key"] == "companion_enabled"
        ))
        scope = runtime.scope()
        conversation = runtime.store.conversation(scope=scope)["conversation_id"]
        runtime.select_conversation(conversation)
        runtime.store.change_plan({"op": "create", "kind": "goal", "scope": "save", "title": "攒钱",
                                   "original_text": "攒钱", "tag_codes": ["money"]}, scope)
        await runtime.poll_game(scope, 1)
        runtime.game.location = "SeedShop"
        await runtime.poll_game(scope, 1)
        await asyncio.gather(*list(runtime.tasks))
        event = runtime.event_feed(0, 20)["items"][0]
        runtime.game.location = "Town"
        with pytest.raises(InputError, match="已不适用"):
            await runtime.prepare_notice(event["id"], event["attempt_version"], conversation)
        assert runtime.store.get_notice(event["id"])["state"] == "revoked"
        assert not runtime.store.messages(conversation, scope)["items"]

    asyncio.run(run())


def test_reminder_cursor_stays_before_a_temporarily_held_notification(tmp_path):
    runtime = make_runtime(tmp_path)
    runtime.store.change_settings("companion_enabled", True, next(
        item["version"] for item in runtime.store.settings()["items"] if item["key"] == "companion_enabled"
    ))
    runtime.store.change_plan(
        {"op": "create", "kind": "reminder", "scope": "global", "title": "休息", "original_text": "休息",
         "trigger": {"kind": "wall_at", "due_at_utc": timestamp(runtime.now()), "timezone": "Asia/Shanghai"},
         "expires": {"expires_at_utc": timestamp(runtime.now() + timedelta(hours=1))}}, None)
    runtime.reconcile_reminders()
    runtime.active_turns.add("question")
    assert runtime.event_feed(0, 20) == {"items": [], "next_cursor": 0}
    runtime.active_turns.clear()
    page = runtime.event_feed(0, 20)
    assert page["items"][0]["text"] == "提醒：休息" and page["next_cursor"] > 0
