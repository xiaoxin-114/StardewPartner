"""Read, cite and cache text and tables from the two official Wiki sites."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from dataclasses import dataclass, field
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import parse_qs, quote, unquote, urlsplit

import httpx

from .source_models import SourceError

WIKI_HOSTS = {"zh": "zh.stardewvalleywiki.com", "en": "stardewvalleywiki.com"}
WIKI_API = "/mediawiki/api.php"
_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
_VOID_TAGS = frozenset({"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "wbr"})
_HEADINGS = frozenset({"h1", "h2", "h3", "h4", "h5", "h6"})
_TEXT_BLOCKS = frozenset({"p", "li", "dd", "dt", "pre", "blockquote"})


def _clean(value: str, limit: int = 1000) -> str:
    return " ".join(value.replace("\x00", "").split())[:limit]


def _normalized(value: str) -> str:
    return " ".join(value.replace("_", " ").split()).casefold()


def _title_url(language: str, title: str) -> str:
    return f"https://{WIKI_HOSTS[language]}/{quote(title.replace(' ', '_'), safe='/')}"


def _page_parts(page_ref: str) -> tuple[str, str, str | None]:
    try:
        url = urlsplit(page_ref.strip())
        hostname = "stardewvalleywiki.com" if url.hostname == "www.stardewvalleywiki.com" else url.hostname
        language = next((language for language, host in WIKI_HOSTS.items() if host == hostname), None)
        if (
            url.scheme != "https" or language is None or url.port is not None
            or url.username is not None or url.password is not None
        ):
            raise ValueError
        if url.path == "/mediawiki/index.php":
            title = parse_qs(url.query).get("title", [""])[0]
        else:
            title = unquote(url.path.lstrip("/"))
        title = title.replace("_", " ").strip()
        if not title or len(title) > 240 or any(ord(char) < 32 for char in title):
            raise ValueError
        return language, title, unquote(url.fragment) or None
    except (AttributeError, ValueError, StopIteration):
        raise SourceError("invalid_input", "请提供官方《星露谷物语》Wiki 的页面引用") from None


def native_wiki_sources(annotations: list) -> list[dict]:
    sources = {}
    for annotation in annotations:
        if not isinstance(annotation, dict) or annotation.get("type") != "url_citation":
            continue
        citation = annotation.get("url_citation")
        url = citation.get("url") if isinstance(citation, dict) else None
        try:
            if not isinstance(url, str):
                raise ValueError
            url = url.strip()
            language, title, _ = _page_parts(url)
        except (ValueError, SourceError):
            raise SourceError("unverified_source", "联网回答含未经确认的官方 Wiki 引用。") from None
        sources[url] = {"kind": "wiki", "url": url, "title": title, "language": language}
    if not sources:
        raise SourceError("unverified_source", "联网查询没有返回可核验的官方 Wiki 来源。")
    return list(sources.values())


@dataclass
class _Table:
    section: str
    rows: list[list[str]] = field(default_factory=list)
    caption: str | None = None
    row: list[str] | None = None
    cell: list[str] | None = None
    caption_parts: list[str] | None = None


class _ArticleParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.section = ""
        self.blocks: list[dict] = []
        self.tables: list[dict] = []
        self._table_stack: list[_Table] = []
        self._heading: list[str] | None = None
        self._heading_tag: str | None = None
        self._block: list[str] | None = None
        self._block_tag: str | None = None
        self._skip_depth = 0

    def handle_starttag(self, tag, attrs):
        if self._skip_depth:
            if tag not in _VOID_TAGS:
                self._skip_depth += 1
            return
        attributes = dict(attrs)
        classes = set((attributes.get("class") or "").split())
        if tag not in _VOID_TAGS and (
            tag in {"script", "style", "noscript"}
            or attributes.get("id") == "toc"
            or classes & {"mw-editsection", "navbox", "metadata"}
        ):
            self._skip_depth = 1
            return
        if tag == "br":
            self.handle_data(" / " if self._table_stack else " ")
        elif tag == "table":
            self._table_stack.append(_Table(self.section))
        elif self._table_stack:
            table = self._table_stack[-1]
            if tag == "tr":
                table.row = []
            elif tag in {"th", "td"} and table.row is not None:
                table.cell = []
            elif tag == "caption":
                table.caption_parts = []
        elif tag in _HEADINGS:
            self._heading = []
            self._heading_tag = tag
        elif tag in _TEXT_BLOCKS and self._block is None:
            self._block = []
            self._block_tag = tag

    def handle_endtag(self, tag):
        if self._skip_depth:
            if tag not in _VOID_TAGS:
                self._skip_depth -= 1
            return
        if self._table_stack:
            table = self._table_stack[-1]
            if tag in {"td", "th"} and table.row is not None and table.cell is not None:
                table.row.append(_clean("".join(table.cell), 400))
                table.cell = None
            elif tag == "tr" and table.row is not None:
                if any(table.row) and len(table.rows) < 240:
                    table.rows.append(table.row[:24])
                table.row = None
            elif tag == "caption" and table.caption_parts is not None:
                table.caption = _clean("".join(table.caption_parts), 160)
                table.caption_parts = None
            elif tag == "table":
                self._table_stack.pop()
                if table.rows and len(self.tables) < 80:
                    self.tables.append({"section": table.section, "caption": table.caption, "rows": table.rows})
            return
        if tag == self._heading_tag and self._heading is not None:
            self.section = _clean("".join(self._heading), 160)
            self._heading = None
            self._heading_tag = None
        elif tag == self._block_tag and self._block is not None:
            value = _clean("".join(self._block))
            if value and len(self.blocks) < 360:
                self.blocks.append({"section": self.section, "text": value})
            self._block = None
            self._block_tag = None

    def handle_data(self, data):
        if self._skip_depth:
            return
        if self._table_stack:
            table = self._table_stack[-1]
            if table.cell is not None:
                table.cell.append(data)
            elif table.caption_parts is not None:
                table.caption_parts.append(data)
        elif self._heading is not None:
            self._heading.append(data)
        elif self._block is not None:
            self._block.append(data)


class _PlainSnippet(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)


def _parse_sections(raw: object) -> list[dict]:
    if not isinstance(raw, list):
        return []
    sections = []
    for item in raw[:80]:
        if not isinstance(item, dict) or not isinstance(item.get("line"), str):
            continue
        parser = _PlainSnippet()
        parser.feed(item["line"])
        name = _clean("".join(parser.parts), 160)
        if name:
            sections.append({"title": name, "index": item.get("index"), "anchor": item.get("anchor")})
    return sections


def _page_excerpt(article: dict, section: str | None) -> dict:
    sections = article["sections"]
    selected = None
    if section:
        requested = _normalized(section)
        selected = next(
            (item for item in sections if any(
                _normalized(str(item.get(key, ""))) == requested for key in ("title", "index", "anchor")
            )),
            None,
        )
        if selected is None:
            selected = next((item for item in sections if requested in _normalized(item["title"])), None)
        if selected is None and any(_normalized(entry["section"]) == requested for entry in article["content"] + article["tables"]):
            selected = {"title": section, "anchor": section}
        if selected is None:
            raise SourceError(
                "not_found",
                "未找到指定的 Wiki 章节，可先不指定章节读取可用目录",
            )

    blocks = [
        entry for entry in article["content"]
        if not selected or _normalized(entry["section"]) == _normalized(selected["title"])
    ]
    tables = [
        entry for entry in article["tables"]
        if not selected or _normalized(entry["section"]) == _normalized(selected["title"])
    ]
    content = []
    remaining_text = 3000 if selected else 1600
    for entry in blocks:
        if remaining_text <= 0:
            break
        value = entry["text"][:remaining_text]
        remaining_text -= len(value)
        content.append({"section": entry["section"], "text": value})

    selected_tables = []
    remaining_cells = 3600
    for table in tables:
        if remaining_cells <= 0:
            break
        rows = []
        for row in table["rows"][:(50 if selected else 24)]:
            cost = sum(len(cell) for cell in row) + 2 * len(row)
            if cost > remaining_cells:
                break
            remaining_cells -= cost
            rows.append(row)
        if rows:
            selected_tables.append({**table, "rows": rows})
    canonical = article["url"]
    section_url = f"{canonical}#{quote(str(selected['anchor']), safe='')}" if selected and selected.get("anchor") else canonical
    source = {
        "type": "wiki", "ref": section_url, "url": section_url,
        "title": article["title"], "language": article["language"], "revision": article["revision"],
        "obtained_at": article["retrieved_at"], "cached": article["cached"],
    }
    if selected:
        source["section"] = selected["title"]
    return {
        **article, "content": content, "tables": selected_tables, "sources": [source],
        "section": selected["title"] if selected else None,
        "truncated": (
            sum(len(entry["text"]) for entry in content) < sum(len(entry["text"]) for entry in blocks)
            or sum(len(table["rows"]) for table in selected_tables) < sum(len(table["rows"]) for table in tables)
        ),
    }


class WikiSource:
    def __init__(self, cache_dir: Path, client: httpx.AsyncClient | None = None, *, timeout: float = 10):
        self.cache_dir = Path(cache_dir)
        self.timeout = timeout
        self._owned_client = client is None
        self._client = client or httpx.AsyncClient(http2=True, headers={"User-Agent": "StardewPartner/0.1 (local Wiki reader)"})

    async def aclose(self) -> None:
        if self._owned_client:
            await self._client.aclose()

    def _path(self, group: str, language: str, name: str) -> Path:
        digest = hashlib.sha256(_normalized(name).encode("utf-8")).hexdigest()
        return self.cache_dir / group / language / f"{digest}.json"

    def _cached(self, group: str, language: str, name: str) -> dict | None:
        try:
            cached = json.loads(self._path(group, language, name).read_bytes())
        except (OSError, ValueError, RecursionError):
            return None
        return {**cached, "cached": True} if isinstance(cached, dict) else None

    def _save(self, group: str, language: str, name: str, value: dict) -> None:
        target = self._path(group, language, name)
        temporary = None
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            with NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False) as handle:
                temporary = Path(handle.name)
                json.dump(value, handle, ensure_ascii=False)
            temporary.replace(target)
        except OSError:
            pass
        finally:
            if temporary is not None:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass

    async def _wiki(self, language: str, params: dict) -> tuple[dict, str]:
        url = f"https://{WIKI_HOSTS[language]}{WIKI_API}"
        try:
            async with asyncio.timeout(self.timeout):
                async with self._client.stream(
                    "GET", url, params={**params, "format": "json", "formatversion": "2"},
                    timeout=self.timeout, follow_redirects=False,
                ) as response:
                    response.raise_for_status()
                    version = response.http_version
                    data = bytearray()
                    async for chunk in response.aiter_bytes():
                        data.extend(chunk)
                        if len(data) > _MAX_RESPONSE_BYTES:
                            raise SourceError("unavailable", "官方 Wiki 页面超过读取大小限制")
                    payload = json.loads(data)
        except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
            raise SourceError("unavailable", "暂时无法从官方 Wiki 获取资料", retryable=True) from None
        if not isinstance(payload, dict):
            raise SourceError("unavailable", "官方 Wiki 返回了无法读取的资料", retryable=True)
        error = payload.get("error")
        if error:
            if isinstance(error, dict) and error.get("code") in {"missingtitle", "nosuchsection", "invalidtitle"}:
                raise SourceError("not_found", "官方 Wiki 未找到该页面或章节")
            raise SourceError("unavailable", "官方 Wiki 暂时无法处理查询", retryable=True)
        return payload, version

    async def search(self, query: str, language: str | None = None, limit: int = 5) -> dict:
        if (
            not isinstance(query, str) or not query.strip() or len(query) > 240
            or (language is not None and language not in WIKI_HOSTS)
            or type(limit) is not int or not 1 <= limit <= 10
        ):
            raise SourceError("invalid_input", "请提供有效的 Wiki 查询、语言和条数")
        languages = (language,) if language else ("zh", "en")
        error = None
        for current in languages:
            try:
                payload, version = await self._wiki(
                    current, {"action": "query", "list": "search", "srsearch": query.strip(), "srlimit": 10, "srnamespace": 0},
                )
                raw = payload.get("query", {}).get("search") if isinstance(payload.get("query"), dict) else None
                if not isinstance(raw, list):
                    raise SourceError("unavailable", "官方 Wiki 搜索响应缺少结果", retryable=True)
            except SourceError as failure:
                cached = self._cached("search", current, query)
                if cached and isinstance(cached.get("results"), list) and (cached["results"] or language):
                    return {**cached, "results": cached["results"][:limit]}
                error = failure
                continue
            results = []
            for item in raw[:10]:
                if not isinstance(item, dict) or not isinstance(item.get("title"), str):
                    continue
                snippet = _PlainSnippet()
                if isinstance(item.get("snippet"), str):
                    snippet.feed(item["snippet"])
                title = item["title"]
                url = _title_url(current, title)
                results.append({
                    "page_ref": url, "title": title, "url": url,
                    "language": current, "snippet": _clean("".join(snippet.parts), 220),
                })
            result = {
                "results": results, "cached": False, "http_version": version,
                "retrieved_at": datetime.now(timezone.utc).isoformat(),
            }
            self._save("search", current, query, result)
            if results or language:
                return {**result, "results": results[:limit]}
        if error:
            raise error
        return {"results": [], "cached": False, "http_version": None}

    async def read_page(self, page_ref: str, section: str | None = None) -> dict:
        language, title, fragment = _page_parts(page_ref)
        if section is not None and (not isinstance(section, str) or not section.strip() or len(section) > 160):
            raise SourceError("invalid_input", "Wiki 章节名称无效")
        try:
            payload, version = await self._wiki(
                language, {"action": "parse", "page": title, "prop": "text|revid|sections", "redirects": 1},
            )
            parsed = payload.get("parse")
            content = parsed.get("text") if isinstance(parsed, dict) else None
            if isinstance(content, dict):  # Older MediaWiki format.
                content = content.get("*")
            if not isinstance(content, str) or not isinstance(parsed.get("title"), str):
                raise SourceError("unavailable", "官方 Wiki 响应缺少页面内容", retryable=True)
            parser = _ArticleParser()
            parser.feed(content)
            parser.close()
            if not parser.blocks and not parser.tables:
                raise SourceError("unavailable", "官方 Wiki 页面缺少可读取的正文", retryable=True)
            real_title = parsed["title"]
            article = {
                "title": real_title, "url": _title_url(language, real_title), "language": language,
                "revision": parsed.get("revid"), "retrieved_at": datetime.now(timezone.utc).isoformat(),
                "cached": False, "content": parser.blocks, "tables": parser.tables,
                "sections": _parse_sections(parsed.get("sections")), "http_version": version,
            }
            self._save("page", language, title, article)
            if _normalized(real_title) != _normalized(title):
                self._save("page", language, real_title, article)
        except SourceError as failure:
            article = self._cached("page", language, title) if failure.code == "unavailable" else None
            if article is None:
                raise
        return _page_excerpt(article, section or fragment)
