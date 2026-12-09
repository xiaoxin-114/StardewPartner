/**
 * Domain types, Stardew Valley calendar/clock helpers, and schedule normalization.
 */

export const SEASONS = Object.freeze(['spring', 'summer', 'fall', 'winter'])
export const SEASON_ZH = Object.freeze({ spring: '春', summer: '夏', fall: '秋', winter: '冬' })
export const VALID_TAGS = new Set([
  'money', 'crops', 'livestock', 'processing', 'construction',
  'fishing', 'mining', 'foraging', 'social', 'collection', 'other',
])

export const STANDARD_PREFERENCE_SCOPES = Object.freeze({
  proactivity_level: 'global',
  reply_style: 'global',
  spoiler_policy: 'global',
  addressing: 'global',
  playstyle_focus: 'save',
  custom: null,
})

export class DomainError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DomainError'
    this.code = code
  }
}

export function isoNow(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function dateIndex(clock) {
  if (!clock || typeof clock !== 'object') return null
  const year = Number(clock.year)
  const seasonIdx = SEASONS.indexOf(String(clock.season || '').toLowerCase())
  const day = Number(clock.day)
  if (!Number.isInteger(year) || year < 1 || seasonIdx < 0 || !Number.isInteger(day) || day < 1 || day > 28) {
    return null
  }
  return (year - 1) * 112 + seasonIdx * 28 + (day - 1)
}

export function clockFromIndex(idx) {
  const year = Math.floor(idx / 112) + 1
  const rem = idx % 112
  const season = SEASONS[Math.floor(rem / 28)]
  const day = (rem % 28) + 1
  return { year, season, day }
}

export function formatClock(clock) {
  if (!clock || typeof clock !== 'object' || clock.year == null) return null
  const sz = SEASON_ZH[String(clock.season || '').toLowerCase()] || clock.season
  const hhmm = clock.time_hhmm
  const timePart = Number.isInteger(hhmm)
    ? ` ${String(Math.floor(hhmm / 100)).padStart(2, '0')}:${String(hhmm % 100).padStart(2, '0')}`
    : ''
  return `第${clock.year}年${sz}${clock.day}日${timePart}`
}

export function formatDateIndex(dayIdx, timeHhmm = null) {
  if (!Number.isInteger(dayIdx) || dayIdx < 0) return null
  const { year, season, day } = clockFromIndex(dayIdx)
  const sz = SEASON_ZH[season]
  const timePart = Number.isInteger(timeHhmm)
    ? ` ${String(Math.floor(timeHhmm / 100)).padStart(2, '0')}:${String(timeHhmm % 100).padStart(2, '0')}`
    : ''
  return `第${year}年${sz}${day}日${timePart}`
}

export function parseGameHhmm(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new DomainError('invalid_input', '请提供游戏时刻，格式如 09:00。')
  }
  let cleaned = raw.trim()
  if (/^\d{3,4}$/.test(cleaned)) {
    const val = Number(cleaned)
    cleaned = `${String(Math.floor(val / 100)).padStart(2, '0')}:${String(val % 100).padStart(2, '0')}`
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(cleaned)
  if (!m) {
    throw new DomainError('invalid_input', '游戏时刻格式应为 HH:MM（例如 09:00 或 23:30）。')
  }
  let hour = Number(m[1])
  const minute = Number(m[2])
  if (hour <= 2) hour += 24
  if (hour < 6 || hour > 26 || minute > 59 || (hour === 26 && minute > 0)) {
    throw new DomainError('invalid_input', '请使用 06:00 至次日 02:00 的游戏时刻。')
  }
  return hour * 100 + minute
}

export function resolveGameDate({ year, season, day, relativeDays }, clock) {
  if (season && day != null) {
    const s = String(season).toLowerCase()
    if (!SEASONS.includes(s)) {
      throw new DomainError('invalid_input', '季节必须为 spring、summer、fall 或 winter。')
    }
    const d = Number(day)
    if (!Number.isInteger(d) || d < 1 || d > 28) {
      throw new DomainError('invalid_input', '日期必须是 1 到 28 之间的整数。')
    }
    const resolvedYear = year != null ? Number(year) : (clock?.year ?? null)
    if (!Number.isInteger(resolvedYear) || resolvedYear < 1) {
      throw new DomainError('clarification_required', '游戏未连接且未提供年份，请说明是第几年或先进入游戏。')
    }
    return { year: resolvedYear, season: s, day: d }
  }
  if (relativeDays != null) {
    const rel = Number(relativeDays)
    if (!Number.isInteger(rel) || rel < 0 || rel > 3660) {
      throw new DomainError('invalid_input', 'relative_days 必须是 0 到 3660 之间的整数。')
    }
    const baseIdx = dateIndex(clock)
    if (baseIdx === null) {
      throw new DomainError('clarification_required', '需要本档有效的游戏日期，才能理解今天或明天。')
    }
    return clockFromIndex(baseIdx + rel)
  }
  throw new DomainError('clarification_required', '请明确提醒的游戏日期（relative_days 如 1 表示明天，或具体的 season 和 day）。')
}

function getLocalParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]))
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  }
}

function tzOffsetMs(date, timeZone) {
  const parts = getLocalParts(date, timeZone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
  return asUtc - date.getTime()
}

function zonedLocalToUtc(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const off1 = tzOffsetMs(new Date(guess), timeZone)
  let instant = new Date(guess - off1)
  const off2 = tzOffsetMs(instant, timeZone)
  if (off2 !== off1) {
    instant = new Date(guess - off2)
  }
  return instant
}

export function resolveWallTrigger({ wallTimeIso, relativeDays }, timeZone = 'Asia/Shanghai', now = new Date()) {
  const zone = timeZone || 'Asia/Shanghai'
  if (wallTimeIso && typeof wallTimeIso === 'string') {
    const text = wallTimeIso.trim()
    const hhmmMatch = /^(\d{1,2}):(\d{2})$/.exec(text)
    if (hhmmMatch) {
      const hh = Number(hhmmMatch[1])
      const mm = Number(hhmmMatch[2])
      if (hh > 23 || mm > 59) {
        throw new DomainError('invalid_input', '现实时刻格式无效，请使用如 21:30。')
      }
      const localNow = getLocalParts(now, zone)
      const rel = relativeDays != null ? Number(relativeDays) : 0
      const baseDate = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + rel))
      let due = zonedLocalToUtc(
        baseDate.getUTCFullYear(), baseDate.getUTCMonth() + 1, baseDate.getUTCDate(), hh, mm, zone,
      )
      if (relativeDays == null && due.getTime() <= now.getTime()) {
        const nextDay = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + 1))
        due = zonedLocalToUtc(
          nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), hh, mm, zone,
        )
      }
      const expires = new Date(due.getTime() + 24 * 3600 * 1000)
      return {
        trigger: { kind: 'wall_at', due_at_utc: isoNow(due), timezone: zone },
        expires: { expires_at_utc: isoNow(expires) },
      }
    }
    const parsed = new Date(text)
    if (Number.isNaN(parsed.getTime())) {
      throw new DomainError('invalid_input', '现实时间格式无效，请使用如 2026-12-09T21:30 或 21:30。')
    }
    const hasOffset = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text)
    let due = parsed
    if (!hasOffset) {
      const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(text)
      if (m) {
        due = zonedLocalToUtc(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), zone)
      }
    }
    const expires = new Date(due.getTime() + 24 * 3600 * 1000)
    return {
      trigger: { kind: 'wall_at', due_at_utc: isoNow(due), timezone: zone },
      expires: { expires_at_utc: isoNow(expires) },
    }
  }
  if (relativeDays != null) {
    const due = new Date(now.getTime() + Number(relativeDays) * 24 * 3600 * 1000)
    const expires = new Date(due.getTime() + 24 * 3600 * 1000)
    return {
      trigger: { kind: 'wall_at', due_at_utc: isoNow(due), timezone: zone },
      expires: { expires_at_utc: isoNow(expires) },
    }
  }
  throw new DomainError('clarification_required', '请提供具体的现实提醒时间（例如 22:00 或 2026-12-09T22:00）。')
}

export function buildNormalizedReminderSchedule(args, { timeZone = 'Asia/Shanghai', now = new Date(), clock = null } = {}) {
  const kind = args.trigger_type
  if (kind === 'gold_reached') {
    if (args.target_gold == null) {
      throw new DomainError('clarification_required', '请提供要触发提醒的目标金币金额 target_gold。')
    }
    return {
      trigger: { kind: 'money_ge', min_gold: Number(args.target_gold) },
      expires: null,
    }
  }
  if (kind === 'wall_time') {
    return resolveWallTrigger(
      { wallTimeIso: args.wall_time_iso, relativeDays: args.relative_days },
      timeZone,
      now,
    )
  }
  const day = resolveGameDate(
    { year: args.year, season: args.season, day: args.day, relativeDays: args.relative_days },
    clock,
  )
  if (kind === 'game_day') {
    if (args.game_hhmm) {
      return {
        trigger: { kind: 'game_at', ...day, time_hhmm: parseGameHhmm(args.game_hhmm) },
        expires: null,
      }
    }
    return {
      trigger: { kind: 'game_day', ...day },
      expires: null,
    }
  }
  if (kind === 'game_time') {
    return {
      trigger: { kind: 'game_at', ...day, time_hhmm: parseGameHhmm(args.game_hhmm) },
      expires: null,
    }
  }
  throw new DomainError('invalid_input', `不支持的提醒触发类型：${kind}`)
}
