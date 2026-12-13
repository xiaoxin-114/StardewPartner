/**
 * Read, cite, and cache text/tables from the official ZH & EN Stardew Valley Wiki sites.
 * Pure Node.js 24 implementation using native `fetch` (zero external dependencies).
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { SourceError } from './game-source.mjs'

export const WIKI_HOSTS = Object.freeze({
  zh: 'zh.stardewvalleywiki.com',
  en: 'stardewvalleywiki.com',
})
const WIKI_API = '/mediawiki/api.php'
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const CACHE_TTL_MS = 24 * 3600 * 1000

function cleanText(value, limit = 1000) {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
}

function stripTags(html) {
  return cleanText(decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')), 16000)
}

export function titleUrl(language, title) {
  const host = WIKI_HOSTS[language] || WIKI_HOSTS.zh
  const encoded = encodeURIComponent(title.replace(/ /g, '_')).replace(/%2F/g, '/')
  return `https://${host}/${encoded}`
}

export function parsePageRef(pageRef) {
  try {
    const url = new URL(String(pageRef || '').trim())
    const host = url.hostname === 'www.stardewvalleywiki.com' ? 'stardewvalleywiki.com' : url.hostname
    const language = Object.keys(WIKI_HOSTS).find(lang => WIKI_HOSTS[lang] === host)
    if (url.protocol !== 'https:' || !language || url.port || url.username || url.password) {
      throw new Error('invalid')
    }
    let title = ''
    if (url.pathname === '/mediawiki/index.php') {
      title = url.searchParams.get('title') || ''
    } else {
      title = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
    }
    title = title.replace(/_/g, ' ').trim()
    if (!title || title.length > 240 || /[\x00-\x1f]/.test(title)) {
      throw new Error('invalid')
    }
    const fragment = url.hash ? decodeURIComponent(url.hash.slice(1)).trim() || null : null
    return { language, title, fragment }
  } catch {
    throw new SourceError('invalid_input', '请提供官方《星露谷物语》Wiki 的页面引用（来自 wiki_search）')
  }
}

function extractSectionsAndText(rawHtml, targetSection = null) {
  const cleaned = String(rawHtml || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<sup\b[^>]*class="[^"]*reference[^"]*"[^>]*>[\s\S]*?<\/sup>/gi, '')

  // Convert tables to compact readable rows before flattening
  const withTables = cleaned.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_m, inner) => {
    const rows = []
    for (const rowMatch of inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = []
      for (const cellMatch of rowMatch[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)) {
        const txt = stripTags(cellMatch[1])
        if (txt) cells.push(txt)
      }
      if (cells.length > 0) rows.push(cells.join(' | '))
    }
    return rows.length > 0 ? `\n${rows.slice(0, 40).join('\n')}\n` : ' '
  })

  const parts = withTables.split(/(<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>)/gi)
  const sections = []
  let currentName = '导语'
  let currentBuf = []

  const flush = () => {
    const body = currentBuf
      .join('\n')
      .replace(/<\/(?:p|li|dd|dt|div|br|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
    const lines = decodeHtmlEntities(body)
      .split('\n')
      .map(line => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    if (lines.length > 0) {
      sections.push({ heading: currentName, text: lines.join('\n') })
    }
    currentBuf = []
  }

  for (const part of parts) {
    const hMatch = /^<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>$/i.exec(part)
    if (hMatch) {
      flush()
      const heading = stripTags(hMatch[1]).replace(/\[编辑\]|\[edit\]/gi, '').trim()
      currentName = heading || currentName
    } else {
      currentBuf.push(part)
    }
  }
  flush()

  let chosen = sections
  if (targetSection) {
    const needle = targetSection.trim().toLowerCase()
    const matched = sections.filter(s => s.heading.toLowerCase().includes(needle))
    if (matched.length > 0) chosen = matched
  }

  const text = chosen
    .map(s => (s.heading === '导语' ? s.text : `## ${s.heading}\n${s.text}`))
    .join('\n\n')
    .slice(0, 7500)

  return {
    headings: sections.map(s => s.heading).slice(0, 30),
    text,
  }
}

export class WikiSource {
  constructor(cacheDir, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
    this.cacheDir = cacheDir ? path.resolve(cacheDir) : null
    if (this.cacheDir) fs.mkdirSync(this.cacheDir, { recursive: true })
    this.timeoutMs = timeoutMs
    this.fetch = fetchImpl
  }

  _cachePath(key) {
    if (!this.cacheDir) return null
    const hash = createHash('sha256').update(key).digest('hex')
    return path.join(this.cacheDir, `${hash}.json`)
  }

  _readCache(key) {
    const p = this._cachePath(key)
    if (!p || !fs.existsSync(p)) return null
    try {
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (payload && typeof payload.savedAt === 'number' && Date.now() - payload.savedAt < CACHE_TTL_MS) {
        return payload.data
      }
    } catch {
      // ignore corrupted cache
    }
    return null
  }

  _writeCache(key, data) {
    const p = this._cachePath(key)
    if (!p) return
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true })
      const tmp = `${p}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), data }), 'utf8')
      fs.renameSync(tmp, p)
    } catch {
      // cache writes are best-effort
    }
  }

  async _apiGet(language, params) {
    const host = WIKI_HOSTS[language]
    const url = new URL(`https://${host}${WIKI_API}`)
    for (const [k, v] of Object.entries({ format: 'json', formatversion: '2', ...params })) {
      url.searchParams.set(k, String(v))
    }
    let resp
    try {
      resp = await this.fetch(url, {
        headers: {
          'User-Agent': 'StardewPartner/0.3 (DSH Plugin)',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (err) {
      throw new SourceError('unavailable', `访问星露谷官方 Wiki 超时或失败：${err?.message || 'network_error'}`, { retryable: true })
    }
    if (!resp.ok) {
      const cfBlocked = resp.status === 403 && (
        String(resp.headers?.get?.('cf-mitigated') || '').toLowerCase().includes('challenge')
        || String(resp.headers?.get?.('server') || '').toLowerCase().includes('cloudflare')
      )
      if (cfBlocked || resp.status === 403) {
        throw new SourceError(
          'unavailable',
          `官方 Wiki 返回 HTTP 403（Cloudflare 浏览器验证拦截，直连 API 暂不可用）。请直接改用 web_search 联网搜索「星露谷物语 ${params.srsearch || params.page || ''}」或 site:zh.stardewvalleywiki.com 获取信息。`,
          { retryable: false },
        )
      }
      throw new SourceError('unavailable', `官方 Wiki 返回 HTTP ${resp.status}`, { retryable: resp.status >= 500 })
    }
    const text = await resp.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new SourceError('unavailable', '官方 Wiki 响应超出大小限制')
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new SourceError('unavailable', '官方 Wiki 返回了无效 JSON')
    }
  }

  async search(query, { language = null, limit = 5 } = {}) {
    const q = cleanText(query, 120)
    if (!q) throw new SourceError('invalid_input', '请提供要搜索的关键词。')
    const capped = Math.max(1, Math.min(10, Number(limit) || 5))
    const preferLang = language || (/[\u4e00-\u9fff]/.test(q) ? 'zh' : 'en')
    const langs = language ? [preferLang] : [preferLang, preferLang === 'zh' ? 'en' : 'zh']
    const cacheKey = `search:${langs.join(',')}:${capped}:${q.toLowerCase()}`
    const cached = this._readCache(cacheKey)
    if (cached) return { ...cached, cached: true }

    const items = []
    for (const lang of langs) {
      try {
        const data = await this._apiGet(lang, {
          action: 'query',
          list: 'search',
          srsearch: q,
          srlimit: capped,
          srnamespace: 0,
        })
        const hits = data?.query?.search || []
        for (const hit of hits) {
          const title = cleanText(hit.title, 200)
          if (!title) continue
          items.push({
            title,
            language: lang,
            snippet: stripTags(hit.snippet || '').slice(0, 200),
            page_ref: titleUrl(lang, title),
          })
          if (items.length >= capped) break
        }
        if (items.length > 0) break
      } catch (err) {
        if (lang === langs[langs.length - 1] && items.length === 0) throw err
      }
    }

    const result = { query: q, items: items.slice(0, capped), cached: false }
    this._writeCache(cacheKey, result)
    return result
  }

  async readPage(pageRef, { section = null } = {}) {
    const { language, title, fragment } = parsePageRef(pageRef)
    const effectiveSection = section || fragment
    const cacheKey = `page:${language}:${title}:${effectiveSection || ''}`
    const cached = this._readCache(cacheKey)
    if (cached) return { ...cached, cached: true }

    const data = await this._apiGet(language, {
      action: 'parse',
      page: title,
      prop: 'text|displaytitle',
      redirects: '1',
    })
    if (data?.error) {
      throw new SourceError('not_found', `未找到官方 Wiki 页面：${title}`)
    }
    const html = data?.parse?.text || ''
    const resolvedTitle = stripTags(data?.parse?.title || title)
    const { headings, text } = extractSectionsAndText(html, effectiveSection)
    const result = {
      title: resolvedTitle,
      language,
      url: titleUrl(language, resolvedTitle),
      section: effectiveSection || null,
      headings,
      text,
      cached: false,
    }
    this._writeCache(cacheKey, result)
    return result
  }
}
