import asyncio
import logging
import sqlite3

import httpx
import pytest
from fastapi.testclient import TestClient

from stardew_partner.sources import ModelClient, ModelConfig, SourceError
from stardew_partner.store import Store
from stardew_partner.web import create_app
from test_app import function, make_runtime, wait_turn


def test_failed_tool_and_committed_receipt_survive_reply_and_reload(tmp_path, caplog):
    private = "私密原话想养牛"
    create = {"op": "create", "kind": "goal", "scope": "save", "title": "养牛", "evidence": {"quote": private}}
    invalid = {**create, "scope": "wrong", "secret-model-field-name": private}
    runtime = make_runtime(tmp_path, [
        function("plans_change", invalid),
        function("plans_change", create),
        {"role": "assistant", "content": "已保存。"},
    ])
    with caplog.at_level(logging.INFO, logger="stardew_partner"):
        with TestClient(create_app(runtime, background=False)) as client:
            conversation = client.post("/api/conversations", json={}).json()["id"]
            request = {"conversation_id": conversation, "request_id": private, "text": private}
            turn = client.post("/api/turns", json=request).json()["turn_id"]
            result = wait_turn(client, turn)
            assert result["status"] == "completed"
            assert result["round"] == 3 and result["stage"] == "save_reply"
            failure, = result["tool_errors"]
            assert (failure["tool"], failure["round"], failure["code"]) == ("plans_change", 1, "invalid_input")
            assert failure["step"] == "schema"
            assert any("scope" in field for field in failure["fields"])
            receipt, = result["receipts"]
            history = client.get(f"/api/conversations/{conversation}/messages?limit=1").json()["items"]
            reply, = history
            assert reply["turn_id"] == turn and reply["request_id"] == private
            assert reply["tool_errors"] == [failure] and reply["receipts"] == [receipt]
    assert f"turn_id={turn} stage=storage domain=plan status=committed" in caplog.text
    assert turn in caplog.text and "elapsed_ms=" in caplog.text and receipt["receipt_id"] in caplog.text
    assert private not in caplog.text and "secret-model-field-name" not in caplog.text


def test_polling_reports_model_stage_and_failure_preserves_prior_writes(tmp_path):
    async def run():
        private = "买牛目标"
        runtime = make_runtime(tmp_path, [function("plans_change", {
            "op": "create", "kind": "goal", "scope": "save", "title": "养牛", "evidence": {"quote": private},
        })])
        conversation = runtime.store.conversation()["id"]
        scope = runtime.scope()
        entered, finish = asyncio.Event(), asyncio.Event()
        first = runtime.main.complete

        async def complete(messages, tools=None):
            if messages[-1]["role"] != "tool":
                return await first(messages, tools)
            entered.set()
            await finish.wait()
            raise SourceError("unavailable", "等待模型服务返回数据超时", cause="read_timeout", retryable=True)

        runtime.main.complete = complete
        try:
            turn = runtime.start_turn(conversation, "late", private)["turn_id"]
            assert runtime.store.get_turn(turn, scope)["stage"] == "queued"
            await asyncio.wait_for(entered.wait(), 3)
            progress = runtime.store.get_turn(turn, scope)
            assert (progress["stage"], progress["round"], progress["status"]) == ("model", 2, "running")
            finish.set()
            await asyncio.gather(*runtime.tasks)
            failed = runtime.store.get_turn(turn, scope)
            assert failed["status"] == "failed" and failed["error"]["cause"] == "read_timeout"
            row, = runtime.store.messages(conversation, scope)["items"]
            assert row["error"] == failed["error"] and row["stage"] == "model"
            assert row["receipts"] == progress["receipts"] and len(row["receipts"]) == 1
        finally:
            await runtime.shutdown()

    asyncio.run(run())


def test_unexpected_storage_error_logs_only_stack_locations(tmp_path, caplog):
    private = "不应进入日志的聊天内容"
    runtime = make_runtime(tmp_path, [function("plans_change", {
        "op": "create", "kind": "goal", "scope": "save", "title": "养牛", "evidence": {"quote": private},
    })])

    def broken_write(*args, **kwargs):
        raise sqlite3.OperationalError(private)

    runtime.store.change_plan = broken_write
    with TestClient(create_app(runtime, background=False)) as client:
        conversation = client.post("/api/conversations", json={}).json()["id"]
        turn = client.post("/api/turns", json={"conversation_id": conversation, "request_id": private,
                                              "text": private}).json()["turn_id"]
        result = wait_turn(client, turn)
        assert result["status"] == "failed" and result["stage"] == "tool" and result["tool"] == "plans_change"
        assert result["error"]["code"] == "internal"
    assert "OperationalError" in caplog.text and "broken_write" in caplog.text and turn in caplog.text
    assert private not in caplog.text


def test_v2_migration_preserves_old_history_and_restart_stage(tmp_path):
    path = tmp_path / "v2.sqlite3"
    store = Store(path)
    conversation = store.conversation()["id"]
    old = store.begin_turn(conversation, "old", "旧消息", None)["turn_id"]
    store.finish_turn(old, "completed", "旧回复")
    store.close()
    with sqlite3.connect(path) as connection:
        connection.execute("ALTER TABLE conversation_messages DROP COLUMN diagnostics")
        connection.execute("PRAGMA user_version=2")
    store = Store(path)
    assert store.messages(conversation, None)["items"][1]["text"] == "旧回复"
    turn = store.begin_turn(conversation, "recover", "新消息", None)["turn_id"]
    store.set_turn_diagnostics(turn, {"stage": "model", "round": 1})
    store.close()
    store = Store(path)
    try:
        recovered = store.get_turn(turn, None)
        assert recovered["stage"] == "model" and recovered["error"]["code"] == "interrupted"
        store.begin_turn(conversation, "recover", "新消息", None, retry=True)
        assert store.get_turn(turn, None)["stage"] == "queued"
    finally:
        store.close()


@pytest.mark.parametrize(("failure", "cause"), [
    (httpx.ConnectTimeout, "connect_timeout"), (httpx.ReadTimeout, "read_timeout"),
    (httpx.WriteTimeout, "write_timeout"), (httpx.PoolTimeout, "pool_timeout"),
    (httpx.ConnectError, "connection_error"), (TimeoutError, "deadline"),
])
def test_transport_failure_classification(failure, cause):
    async def run():
        def respond(request):
            raise failure("private-provider-text")

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            model = ModelClient(ModelConfig("https://example.test", "secret-key", "test"), http)
            with pytest.raises(SourceError) as result:
                await model.complete([{"role": "user", "content": "private-input"}])
            assert result.value.cause == cause and result.value.retryable
            assert "private" not in str(result.value) and "secret-key" not in str(result.value)

    asyncio.run(run())
