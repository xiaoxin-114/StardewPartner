import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from stardew_partner.domain import PlansChange, utc_now
from stardew_partner.runtime import Runtime
from stardew_partner.sources import ModelClient, ModelConfig
from stardew_partner.store import Store
from stardew_partner.web import create_app
from test_app import TestGame, function, make_runtime, wait_turn


ORIGINAL = "我想攒钱买牛，留 1500 金。"
GOAL = {"op": "create", "kind": "goal", "scope": "save", "title": "攒钱买牛",
        "evidence": {"quote": ORIGINAL}}


@pytest.fixture
def chat():
    store = Store(":memory:")
    runtime = Runtime(store, TestGame(utc_now), None, None, None)
    scope = runtime.scope()
    conversation = store.conversation()["conversation_id"]
    turn = store.begin_turn(conversation, "goal", ORIGINAL, scope, epoch=1)["turn_id"]

    def call(command, name="plans_change"):
        return asyncio.run(runtime.tool(name, json.dumps(command), conversation, turn,
                                        ORIGINAL, scope, 1, {}))

    try:
        yield store, scope, conversation, turn, call
    finally:
        store.close()


def test_create_uses_verified_quote_and_returns_one_receipt(chat):
    store, scope, _, _, call = chat
    result = call({**GOAL, "expires": None, "expected_version": None, "plan_id": None, "goal_id": None})
    assert result["status"] == "ok", result
    assert result["data"]["original_text"] == ORIGINAL
    retry = call({**GOAL, "original_text": "模型生成的改写"})
    assert retry["data"]["receipt_id"] == result["data"]["receipt_id"]
    assert len(store.search_plans(scope)["items"]) == 1


def test_retry_matches_legacy_model_authored_original_text(chat):
    store, scope, conversation, turn, call = chat
    old = store.change_plan({**GOAL, "original_text": "之前模型写下的买牛计划"}, scope, turn_id=turn)
    store.recover_turns()
    store.begin_turn(conversation, "goal", ORIGINAL, scope, retry=True, epoch=1)
    assert call(GOAL)["data"]["receipt_id"] == old["receipt_id"]
    assert len(store.search_plans(scope)["items"]) == 1


def test_edits_keep_clear_distinct_from_omission(chat):
    _, _, _, _, call = chat
    budget = {"reserve_gold": 1500}
    goal = call({**GOAL, "constraints": budget})["data"]
    edit = {"op": "edit", "plan_id": goal["id"], "expected_version": goal["version"],
            "evidence": GOAL["evidence"]}
    renamed = call({**edit, "title": "买牛"})["data"]
    assert renamed["constraints"] == budget
    cleared = call({**edit, "expected_version": renamed["version"], "constraints": None})["data"]
    assert cleared["constraints"] is None
    paused = call({**edit, "op": "pause", "expected_version": cleared["version"]})["data"]
    assert paused["state"] == "paused"


@pytest.mark.parametrize("command", [
    {**GOAL, "trigger": {"kind": "money_ge", "min_gold": 100}},
    {**GOAL, "expected_version": 2},
    {**GOAL, "kind": "reminder"},
    {**GOAL, "kind": "reminder", "trigger": {"kind": "money_ge", "min_gold": 0},
     "constraints": {"reserve_gold": 0}},
    {**GOAL, "scope": None},
    {"op": "edit", "plan_id": "p", "evidence": GOAL["evidence"], "title": "买牛"},
    {"op": "edit", "plan_id": "p", "expected_version": 1, "evidence": GOAL["evidence"]},
    {"op": "pause", "plan_id": "p", "expected_version": 1, "title": "买牛", "evidence": GOAL["evidence"]},
])
def test_rejects_arguments_for_wrong_operation(command):
    with pytest.raises(ValidationError):
        PlansChange.model_validate(command)


def test_public_tools_use_plain_object_parameters_and_commit_goal(tmp_path):
    arguments = {"title": "攒钱买牛", "scope": "save", "evidence": {"quote": ORIGINAL}}

    def serve(request):
        body = json.loads(request.content)
        schemas = {tool["function"]["name"]: tool["function"]["parameters"] for tool in body["tools"]}
        for schema in schemas.values():
            assert schema["type"] == "object" and schema["properties"]
            assert not ({"oneOf", "anyOf", "allOf"} & schema.keys())
        assert "plans_change" not in schemas
        assert set(schemas["plans_create_goal"]["required"]) == arguments.keys()
        assert "title" in schemas["plans_create_goal"]["properties"]
        assert "original_text" not in schemas["plans_create_goal"]["properties"]
        assert "trigger" not in schemas["plans_create_goal"]["properties"]
        assert "trigger" in schemas["plans_create_reminder"]["required"]
        assert "expected_version" in schemas["plans_edit"]["required"]
        assert "op" in schemas["plans_change_state"]["required"]
        last = body["messages"][-1]
        if last["role"] == "tool":
            result = json.loads(last["content"])
            assert last["tool_call_id"] == "call-1" and result["data"]["receipt_id"]
            reply = {"role": "assistant", "content": "已保存买牛目标。"}
        else:
            reply = function("plans_create_goal", arguments)
        return httpx.Response(200, json={"choices": [{"message": reply}]})

    runtime = make_runtime(tmp_path)
    http = httpx.AsyncClient(transport=httpx.MockTransport(serve))
    runtime.main = ModelClient(ModelConfig("https://test.invalid", "fixture", "test"), http)
    try:
        with TestClient(create_app(runtime, background=False)) as client:
            conversation = client.post("/api/conversations", json={}).json()["id"]
            turn = client.post("/api/turns", json={"conversation_id": conversation, "request_id": "wire",
                                                 "text": ORIGINAL}).json()["turn_id"]
            result = wait_turn(client, turn)
            assert result["status"] == "completed" and not result["tool_errors"], result
            goal, = client.get("/api/plans").json()["items"]
            receipt, = result["receipts"]
            assert receipt["plan_id"] == goal["id"] and receipt["original_text"] == ORIGINAL
    finally:
        asyncio.run(http.aclose())


def test_operation_specific_names_share_the_existing_write_path(chat):
    _, _, _, _, call = chat
    reminder = call({"scope": "save", "title": "金币提醒", "trigger": {"kind": "money_ge", "min_gold": 1500},
                     "evidence": GOAL["evidence"]}, "plans_create_reminder")["data"]
    edit = {"plan_id": reminder["id"], "expected_version": 1, "title": "攒够金币", "evidence": GOAL["evidence"]}
    changed = call(edit, "plans_edit")["data"]
    assert changed["version"] == 2 and changed["title"] == "攒够金币"
    cancelled = call({"op": "cancel", "expected_version": 2, "plan_id": changed["id"],
                      "evidence": GOAL["evidence"]}, "plans_change_state")["data"]
    assert cancelled["state"] == "cancelled"


@pytest.mark.parametrize(("name", "command", "fields"), [
    ("plans_change", {k: v for k, v in GOAL.items() if k != "scope"}, ["scope"]),
    ("plans_change", {**GOAL, "kind": "untrusted"}, ["kind"]),
    ("plans_change", {**GOAL, "op": "untrusted"}, ["op"]),
    ("plans_create_reminder", {"scope": "save", "title": "提醒", "trigger": {"kind": "untrusted"},
                               "evidence": GOAL["evidence"]}, ["trigger.kind"]),
    ("plans_create_reminder", {"scope": "save", "title": "提醒", "trigger": {"kind": "money_ge", "min_gold": "q"},
                               "evidence": GOAL["evidence"]}, ["trigger.min_gold"]),
])
def test_union_errors_show_json_fields(chat, name, command, fields):
    _, _, _, _, call = chat
    assert call(command, name)["error"]["fields"] == fields


def test_unverified_quote_does_not_write(chat):
    store, scope, _, _, call = chat
    invalid = call({**GOAL, "evidence": {"quote": "不是用户原话"}})
    assert invalid["error"]["code"] == "clarification_required"
    assert invalid["error"]["fields"] == ["evidence.quote"]
    assert not store.search_plans(scope)["items"]
