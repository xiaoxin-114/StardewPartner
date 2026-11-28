from datetime import UTC, datetime, timedelta
from pathlib import Path
import tempfile
import unittest

from stardew_partner.store import Store, StoreError


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.location = tempfile.TemporaryDirectory()
        self.addCleanup(self.location.cleanup)
        self.path = Path(self.location.name) / "test.sqlite3"
        self.store = Store(self.path)
        self.addCleanup(lambda: self.store.close())
        self.a = self.store.register_save("Farm_123")["id"]
        self.b = self.store.register_save("Different_456")["id"]
        self.conversation = self.store.conversation()["id"]

    def goal(self, text="给牛留钱", scope=None, tags=None, **reference):
        return self.store.change_plan(
            {"op": "create", "kind": "goal", "scope": "save" if scope else "global",
             "tag_codes": tags or [], "title": text, "original_text": text, **reference},
            scope,
        )

    def money_reminder(self, goal=None):
        return self.store.change_plan(
            {"op": "create", "kind": "reminder", "scope": "save", "title": "提醒存钱",
             "original_text": "攒到 2,000 金提醒我", "trigger": {"kind": "money_ge", "min_gold": 2000},
             "goal_id": goal},
            self.a,
        )

    def turn(self, text, key, scope=None):
        result = self.store.begin_turn(self.conversation, key, text, scope, epoch=3)
        self.store.finish_turn(result["turn_id"], "completed", "收到。")
        return result["turn_id"]

    def test_tag_union_contains_old_goal_without_leaking_save(self):
        target = self.goal("打算攒钱买牛", self.a, ["money", "livestock"])
        self.goal("别的存档想养牛", self.b, ["money"])
        self.goal("夏天多种一些瓜", self.a, ["crops"])
        result = self.store.search_plans(self.a, kind="goal", keywords=["预算"], tag_codes=["money", "crops"])
        self.assertIn(target["id"], [row["id"] for row in result["items"]])
        self.assertEqual(len(result["items"]), 2)
        keyword = self.store.search_plans(self.a, keywords=["买牛"])["items"]
        self.assertEqual([target["id"]], [item["id"] for item in keyword])
        with self.assertRaisesRegex(StoreError, "未找到"):
            self.store.get_plan(target["id"], self.b)

    def test_user_selected_other_survives_reclassification(self):
        initial = self.goal("还没想好", self.a, ["other"])
        prompt = "我想到要去钓鱼"
        turn = self.store.begin_turn(self.conversation, "change", prompt, self.a)["turn_id"]
        result = self.store.change_plan(
            {"op": "edit", "plan_id": initial["id"], "expected_version": 1, "original_text": prompt,
             "tag_codes": ["fishing"], "evidence": {"quote": prompt}},
            self.a, turn_id=turn,
        )
        self.assertEqual(result["tag_codes"], ["other"])
        with self.assertRaisesRegex(StoreError, "版本已更新"):
            self.store.change_plan({"op": "cancel", "plan_id": initial["id"], "expected_version": 1}, self.a)

    def test_chat_action_recovery_preserves_committed_receipt(self):
        text = "我想攒钱买牛"
        turn = self.store.begin_turn(self.conversation, "req", text, self.a)["turn_id"]
        command = {"op": "create", "kind": "goal", "scope": "save", "title": "买牛",
                   "original_text": text, "tag_codes": ["money"], "evidence": {"quote": text}}
        original = self.store.change_plan(command, self.a, turn_id=turn)
        self.store.close()
        self.store = Store(self.path)
        self.assertEqual(self.store.get_turn(turn, self.a)["status"], "failed")
        restarted = self.store.begin_turn(self.conversation, "req", text, self.a, retry=True)
        self.assertEqual(restarted["turn_id"], turn)
        duplicate = self.store.change_plan({**command, "title": "存钱买牛"}, self.a, turn_id=turn)
        self.assertEqual(duplicate["receipt_id"], original["receipt_id"])
        self.store.finish_turn(turn, "completed", "买牛目标已保存。")
        history = self.store.get_turn(turn, self.a)
        self.assertEqual(history["receipts"], [original])
        self.assertEqual(len(self.store.search_plans(self.a)["items"]), 1)

    def test_different_ui_body_with_same_request_conflicts(self):
        command = {"op": "create", "kind": "goal", "scope": "global", "title": "种地", "original_text": "种一批地"}
        result = self.store.change_plan(command, None, request_id="ui-1")
        self.assertEqual(self.store.change_plan(command, None, request_id="ui-1"), result)
        with self.assertRaisesRegex(StoreError, "不同的界面操作"):
            self.store.change_plan({**command, "title": "钓鱼"}, None, request_id="ui-1")

    def test_pause_parent_suspends_and_cancels_dependent_reminder(self):
        target = self.goal(scope=self.a)
        linked = self.money_reminder(target["id"])
        independent = self.money_reminder()
        self.store.change_plan({"op": "pause", "plan_id": target["id"], "expected_version": 1}, self.a)
        self.assertEqual([item["id"] for item in self.store.pending_reminders()], [independent["id"]])
        self.assertCountEqual(
            [item["id"] for item in self.store.pending_reminders(include_suspended=True)],
            [linked["id"], independent["id"]],
        )
        self.store.change_plan({"op": "cancel", "plan_id": target["id"], "expected_version": 2}, self.a)
        self.assertEqual(self.store.get_plan(linked["id"], self.a)["state"], "cancelled")
        self.assertEqual(self.store.get_plan(independent["id"], self.a)["state"], "pending")

    def test_game_scope_filters_conversation_messages_in_place(self):
        a_turn = self.turn("买牛的存档 A", "a", self.a)
        with self.assertRaises(StoreError):
            self.turn("旧会话不能接收档案 B 的指令", "wrong", self.b)
        other = self.store.conversation()["conversation_id"]
        b_turn = self.store.begin_turn(other, "b", "买牛的存档 B", self.b)["turn_id"]
        self.store.finish_turn(b_turn, "completed", "收到。")
        self.assertEqual(self.store.history_search(self.b, query="买牛")["items"][0]["id"], b_turn)
        self.assertFalse(self.store.history_search(self.b, message_ref=a_turn)["items"])
        messages = self.store.messages(other, self.b)["items"]
        self.assertEqual([row["role"] for row in messages], ["user", "assistant"])
        self.assertNotIn("存档 A", [row["text"] for row in messages])

    def test_scope_bound_preference_overrides_without_destroying_global(self):
        self.store.change_preference({"op": "set", "scope": "global", "key": "style", "value": "详细"}, self.a)
        local = self.store.change_preference({"op": "set", "scope": "save", "key": "style", "value": "少说"}, self.a)
        self.assertEqual(self.store.context(self.conversation, self.a)["preferences"][0]["value"], "少说")
        self.assertEqual(self.store.context(self.conversation, self.b)["preferences"][0]["value"], "详细")
        self.store.change_preference(
            {"op": "revoke", "preference_id": local["id"], "expected_version": 1}, self.a
        )
        self.assertEqual(self.store.context(self.conversation, self.a)["preferences"][0]["value"], "详细")

    def test_upsert_summary_checks_range_version_and_preserves_originals(self):
        self.turn("买牛以后先留两千金", "old", self.a)
        self.turn("现在有多少金币", "new", self.a)
        candidate = self.store.summary_work(self.conversation, self.a, keep=1)
        self.assertEqual(len(candidate["messages"]), 2)
        kwargs = dict(through_message_seq=candidate["through_message_seq"], summary="讨论过买牛。",
                      source_message_refs=candidate["source_message_refs"], expected_version=0)
        self.store.save_summary(self.conversation, self.a, **kwargs)
        with self.assertRaisesRegex(StoreError, "摘要已更新"):
            self.store.save_summary(self.conversation, self.a, **kwargs)
        self.assertEqual(self.store.context(self.conversation, self.a)["summary"], "讨论过买牛。")
        self.assertIn("两千金", self.store.history_search(self.a, query="两千金")["items"][0]["text"])

    def test_requeue_has_new_cursor_and_old_ack_cannot_complete(self):
        goal = self.goal(tags=["money"])
        expires = datetime.now(UTC) + timedelta(minutes=5)
        prepare = {"scope": self.a, "epoch": 3, "plan_id": goal["id"], "plan_version": goal["version"],
                   "valid_until": expires, "conversation_id": self.conversation}
        first = self.store.queue_notice("opportunity", "shop-v1", "留给牛一点预算吗？", **prepare)
        old_cursor = self.store.events(self.a, conversation_id=self.conversation)["next_cursor"]
        self.assertEqual(old_cursor, first["change_seq"])
        self.assertTrue(self.store.revoke_notice(first["id"], first["attempt_version"]))
        second = self.store.queue_notice("opportunity", "shop-v1", "给买牛留预算吗？", **prepare)
        self.assertEqual(second["id"], first["id"])
        self.assertGreater(second["change_seq"], old_cursor)
        self.assertEqual(self.store.events(self.a, old_cursor, conversation_id=self.conversation)["items"][0], second)
        with self.assertRaisesRegex(StoreError, "通知已失效"):
            self.store.ack_notice(first["id"], first["attempt_version"], self.a, self.conversation, 3)
        with self.assertRaisesRegex(StoreError, "不属于"):
            self.store.ack_notice(second["id"], second["attempt_version"], self.a, "not-this", 3)
        self.assertTrue(self.store.ack_notice(second["id"], second["attempt_version"], self.a, self.conversation, 3))
        self.assertTrue(self.store.ack_notice(second["id"], second["attempt_version"], self.a, self.conversation, 3))
        entries = self.store.messages(self.conversation, self.a)["items"]
        self.assertEqual([item["notice_id"] for item in entries], [second["id"]])
        reply = self.store.begin_turn(self.conversation, "response", "好，留 1500", self.a,
                                      reply_to_notice_id=second["id"], epoch=3)
        context = self.store.context(self.conversation, self.a, turn_id=reply["turn_id"], epoch=3)
        self.assertEqual(context["notice_ref"]["plan_id"], goal["id"])
        self.assertEqual(self.store.notice_by_key("shop-v1")["state"], "delivered")

    def test_save_bound_wall_reminder_remains_available_without_loaded_game(self):
        deadline = datetime.now(UTC) + timedelta(hours=1)
        reminder = self.store.change_plan(
            {"op": "create", "kind": "reminder", "scope": "save", "title": "去休息", "original_text": "今晚休息",
             "trigger": {"kind": "wall_at", "due_at_utc": deadline.isoformat(), "timezone": "Asia/Shanghai"}},
            self.a,
        )
        notice = self.store.queue_notice("reminder", "due", "提醒休息", scope=self.a, plan_id=reminder["id"],
                                         plan_version=reminder["version"], valid_until=deadline)
        self.assertEqual(self.store.events(self.b)["items"], [])
        self.assertEqual(self.store.events(None)["items"][0]["id"], notice["id"])
        self.assertEqual(self.store.ack_notice(notice["id"], notice["attempt_version"])["state"], "delivered")
        self.assertEqual(self.store.get_plan(reminder["id"], self.a)["state"], "delivered")
        self.assertFalse(self.store.search_plans(None)["items"])


if __name__ == "__main__":
    unittest.main()
