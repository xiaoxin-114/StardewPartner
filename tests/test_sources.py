import asyncio
import json

import httpx
import pytest

from stardew_partner.source_game import FRAME_END, OBSERVE_REQUEST
from stardew_partner.sources import (
    GameIdentity,
    GameSource,
    ModelClient,
    ModelConfig,
    SmapiIdentity,
    SourceError,
    WikiSource,
    project_observation,
    strict_decision,
)


def test_log_epoch_is_based_on_each_load_and_complete_line(tmp_path):
    log = tmp_path / "SMAPI-latest.txt"
    log.write_text("[12:00:02 TRACE SMAPI] Context: loaded save 'Farm_123'\n")
    tracker = SmapiIdentity(log)
    assert tracker.read() == GameIdentity("loaded", "Farm_123", 1)
    with log.open("a") as file:
        file.write("[TRACE SMAPI] Context: returning to title")
    assert tracker.read() == GameIdentity("loaded", "Farm_123", 1)
    with log.open("a") as file:
        file.write(".\n[TRACE SMAPI] Context: loaded save 'Farm_123'\n")
    assert tracker.read() == GameIdentity("loaded", "Farm_123", 3)

    # A restart may truncate and rewrite the same file past its old offset.
    log.write_text("other event\n" * 100)
    assert tracker.read() == GameIdentity("unknown", None, 4)
    with log.open("a", encoding="utf-8") as file:
        file.write("[TRACE SMAPI] Context: loaded save '新农场_456'\n")
    assert tracker.read() == GameIdentity("loaded", "新农场_456", 5)


def test_save_name_at_end_of_windows_log_line(tmp_path):
    log = tmp_path / "SMAPI-latest.txt"
    log.write_bytes(b"Context: loaded save 'Farm_123'\r\n")
    tracker = SmapiIdentity(log)
    assert tracker.read() == GameIdentity("loaded", "Farm_123", 1)
    with log.open("ab") as handle:
        handle.write(b"Context: loaded save 'Farm_456'\r\n")
    assert tracker.read() == GameIdentity("loaded", "Farm_456", 2)


def test_observation_projection_keeps_evidence_only():
    raw = {
        "GameState": {"Time": 620, "DayOfMonth": 12, "Season": "spring", "Year": 1},
        "Player": {"Name": "Player", "Money": 752, "Location": "Farm",
                   "Inventory": [None, {"Name": "Potato Seeds", "Quantity": 20}]},
        "ScreenShot": "placeholder",
        "CurrentMenuData": {"type": "ShopMenu", "shopMenuData": [{"name": "Dehydrator", "price": 500}]},
        "Crops": [{"id": "472", "position": "64, 22", "current_phase": 1}],
        "Farm": {"Buildings": [{"id": "unstable-id", "type": "Farmhouse", "upgradeLevel": 0}], "Animals": []},
    }
    fields = set(("balance", "game_clock", "inventory", "location", "shop", "crops", "farm"))
    data, missing = project_observation(raw, fields)
    assert not missing
    assert data["balance"] == 752
    assert data["game_clock"] == {"year": 1, "season": "spring", "day": 12, "time_hhmm": 620}
    assert data["inventory"] == [{"slot": 2, "name": "Potato Seeds", "quantity": 20}]
    assert data["shop"]["items"] == [{"name": "Dehydrator"}]
    assert data["crops"]["current_map_only"] is True
    assert not data["farm"]["animals_available"]
    assert "id" not in data["farm"]["buildings"][0]
    assert "ScreenShot" not in data and "Player" not in data
    assert project_observation({"Player": {"Money": "752"}}, ["balance"]) == ({}, ["balance"])


@pytest.mark.parametrize(("kind", "error"), [
    ("split", None),
    ("no-json", "unavailable"),
    ("truncated", "unavailable"),
    ("oversized", "unavailable"),
    ("save-change", "context_changed"),
])
def test_tcp_observation_protocol(tmp_path, kind, error):
    async def run():
        log = tmp_path / "SMAPI-latest.txt"
        log.write_text("Context: loaded save 'Farm_123'\n")
        requests = []

        async def respond(reader, writer):
            try:
                requests.append(await reader.readexactly(len(OBSERVE_REQUEST)))
                if kind == "save-change":
                    with log.open("a") as handle:
                        handle.write("Context: loaded save 'Farm_456'\n")
                if kind == "no-json":
                    writer.write(b"Message received" + FRAME_END)
                elif kind == "truncated":
                    writer.write(b"{")
                elif kind == "oversized":
                    writer.write(b"x" * 200)
                else:
                    writer.write(b'{"Player":{"Money":752,"Location":"Town"}}<EO')
                    await writer.drain()
                    await asyncio.sleep(0.01)
                    writer.write(b"F>")
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(respond, "127.0.0.1", 0)
        async with server:
            port = server.sockets[0].getsockname()[1]
            game = GameSource(log, port=port, max_bytes=80 if kind == "oversized" else 512)
            if error:
                with pytest.raises(SourceError) as failure:
                    await game.observe(["balance", "location"])
                assert failure.value.code == error
            else:
                result = await game.observe(["balance", "location"])
                assert result.identity == GameIdentity("loaded", "Farm_123", 1)
                assert result.data == {"balance": 752, "location": "Town"}
            assert requests == [OBSERVE_REQUEST]

    asyncio.run(run())


def test_title_and_unknown_background_abort_before_tcp(tmp_path):
    async def run():
        log = tmp_path / "SMAPI-latest.txt"
        game = GameSource(log, port=1, timeout=0.01)
        with pytest.raises(SourceError, match="存档"):
            await game.observe(["location"], background=True)
        log.write_text("Context: returning to title.\n")
        with pytest.raises(SourceError, match="标题"):
            await game.observe(["location"])
    asyncio.run(run())


@pytest.mark.parametrize("value", [
    '{"should_start":1}', '{"should_start":"true"}', '{"should_start":true,"x":1}',
    '{"should_start":true,"should_start":false}', 'true', '\u0060\u0060\u0060json\n{"should_start":true}\n\u0060\u0060\u0060',
])
def test_proactive_boolean_rejects_extra_or_coerced_data(value):
    with pytest.raises(SourceError):
        strict_decision(value)


def test_openai_tool_id_roundtrip_and_independent_proactive_model():
    async def run():
        seen = []

        def respond(request):
            assert all(header[0].lower() != "cookie" for header in request.headers.raw)
            body = json.loads(request.content)
            seen.append((request.url, request.headers["Authorization"], body))
            extensions = {}
            if body["model"] == "judge":
                assert "tools" not in body and "thinking" not in body
                message = {"role": "assistant", "content": '{"should_start":false}'}
            elif body["messages"][-1]["role"] == "tool":
                assert body["messages"][-1]["tool_call_id"] == "call_balance"
                message = {"role": "assistant", "content": "当前有 752 金。"}
            else:
                message = {"role": "assistant", "content": None, "tool_calls": [
                    {"id": "call_balance", "type": "function",
                     "function": {"name": "game_observe", "arguments": '{"fields":["balance"]}'}}
                ]}
            return httpx.Response(200, json={"choices": [{"message": message}]}, extensions=extensions)

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            main = ModelClient(ModelConfig("https://api.deepseek.com/", "main-fixture", "deepseek-flash"), http)
            judge = ModelClient(ModelConfig("https://judge.example/v1/", "judge-fixture", "judge"), http)
            tools = [{"type": "function", "function": {"name": "game_observe"}}]
            history = [{"role": "user", "content": "我有多少钱？"}]
            reply = await main.complete(history, tools)
            assert reply["tool_calls"][0]["id"] == "call_balance"
            answer = await main.complete([*history, reply, {
                "role": "tool", "tool_call_id": "call_balance", "content": '{"balance":752}',
            }], tools)
            assert answer["content"] == "当前有 752 金。"
            assert await judge.should_start({"location": "SeedShop"}) is False
            assert seen[0][2]["thinking"] == {"type": "disabled"}
            assert seen[0][1] == "Bearer main-fixture"
            assert seen[2][1] == "Bearer judge-fixture"
            assert seen[2][0].path == "/v1/chat/completions"

    asyncio.run(run())


def test_official_wiki_fallback_table_provenance_and_offline_cache(tmp_path):
    async def run():
        online = True
        requests = []

        def serve(request):
            requests.append(request)
            if not online:
                raise httpx.ConnectError("simulated offline", request=request)
            assert request.url.path == "/mediawiki/api.php"
            if request.url.params["action"] == "query":
                items = [] if request.url.host.startswith("zh.") else [
                    {"title": "Pierre's General Store", "snippet": "<span>Potato</span> Seeds"}
                ]
                payload = {"query": {"search": items}}
            else:
                payload = {"parse": {
                    "title": "Pierre's General Store", "revid": 34,
                    "sections": [{"line": "Spring", "index": "1", "anchor": "Spring"}],
                    "text": '<div id="toc"><ul><li>Excluded</li></ul></div><p>Shop</p><h2>Spring</h2>'
                            '<p>Prices in gold</p><table><tr><th>Item</th><th>Price</th></tr>'
                            '<tr><td>Potato Seeds</td><td>50</td></tr></table>',
                }}
            return httpx.Response(200, json=payload, extensions={"http_version": b"HTTP/2"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(serve)) as client:
            wiki = WikiSource(tmp_path, client)
            search = await wiki.search("Potato Seeds")
            assert len(requests) == 2
            assert search["results"][0]["language"] == "en"
            ref = search["results"][0]["page_ref"]
            page = await wiki.read_page(ref, "Spring")
            assert page["tables"][0]["rows"][-1] == ["Potato Seeds", "50"]
            assert page["content"] == [{"section": "Spring", "text": "Prices in gold"}]
            assert page["sources"][0]["url"].endswith("#Spring")
            assert page["sources"][0]["revision"] == 34
            assert page["http_version"] == "HTTP/2"
            online = False
            assert (await wiki.search("Potato Seeds"))["results"][0]["url"] == ref
            offline = await wiki.read_page(ref, "Spring")
            assert offline["cached"] and offline["sources"][0]["cached"]
            assert offline["retrieved_at"] == page["retrieved_at"]
            with pytest.raises(SourceError) as failure:
                await wiki.read_page("https://not-the-wiki.example/Potato_Seeds")
            assert failure.value.code == "invalid_input"

    asyncio.run(run())
