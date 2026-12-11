/**
 * Persistent SQLite store built on Node.js 24 built-in `node:sqlite` (`DatabaseSync`).
 * 100% compatible with existing v0.2.0 Python SQLite databases (save_profiles, plans,
 * plan_tags, preferences, notices + notice_counter, plan_state_history, screenshot_frames)
 * as well as fresh v0.3.x databases.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  DomainError,
  VALID_TAGS,
  dateIndex,
  formatDateIndex,
  isoNow,
} from './domain.mjs'

export class StoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'StoreError'
    this.code = code
  }
}

const SCOPE_CHECK = `CHECK (
  (scope = 'save' AND save_profile_id IS NOT NULL AND scope_key = ('save/' || save_profile_id))
  OR (scope IN ('global', 'unbound') AND save_profile_id IS NULL AND scope_key = scope)
)`

const SCHEMA_V4 = `
CREATE TABLE IF NOT EXISTS save_profiles (
  id TEXT PRIMARY KEY,
  directory_name TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'smapi',
  player_name TEXT,
  last_epoch TEXT,
  last_game_date_index INTEGER,
  last_game_time_hhmm INTEGER,
  last_balance INTEGER,
  last_location TEXT,
  last_observed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('global', 'save')),
  save_profile_id TEXT REFERENCES save_profiles(id),
  scope_key TEXT NOT NULL,
  title TEXT NOT NULL,
  original_text TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'chat' CHECK(source IN ('chat', 'ui')),
  source_message_id TEXT,
  evidence_quote TEXT,
  constraints_value TEXT,
  trigger TEXT,
  expires TEXT,
  due_at_utc TEXT,
  goal_id TEXT REFERENCES plans(id),
  needs_recheck INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ${SCOPE_CHECK}
);
CREATE INDEX IF NOT EXISTS plans_scope_kind_state ON plans(scope_key, kind, state);
CREATE INDEX IF NOT EXISTS reminder_goal ON plans(goal_id, state);

CREATE TABLE IF NOT EXISTS plan_tags (
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  tag_code TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'ai' CHECK(source IN ('ai', 'user', 'default')),
  plan_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (plan_id, tag_code)
);

CREATE TABLE IF NOT EXISTS plan_state_history (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  save_profile_id TEXT REFERENCES save_profiles(id),
  op TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  game_date_index INTEGER,
  game_time_hhmm INTEGER,
  load_epoch TEXT,
  timeline_bound INTEGER NOT NULL DEFAULT 0,
  needs_recheck INTEGER NOT NULL DEFAULT 0,
  rolled_back INTEGER NOT NULL DEFAULT 0,
  snapshot_payload TEXT,
  source_utterance TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS plan_history_save_time ON plan_state_history(save_profile_id, game_date_index, game_time_hhmm);

CREATE TABLE IF NOT EXISTS preferences (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK(scope IN ('global', 'save')),
  save_profile_id TEXT REFERENCES save_profiles(id),
  scope_key TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active', 'revoked')),
  source_message_id TEXT,
  evidence_quote TEXT,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  ${SCOPE_CHECK}
);
CREATE INDEX IF NOT EXISTS pref_scope_key ON preferences(scope_key, key, state);

CREATE TABLE IF NOT EXISTS notice_counter (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  sequence INTEGER NOT NULL
);
INSERT OR IGNORE INTO notice_counter(id, sequence) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('opportunity', 'reminder')),
  state TEXT NOT NULL CHECK(state IN ('queued', 'revoked', 'delivered', 'expired')),
  dedupe_key TEXT NOT NULL UNIQUE,
  attempt_version INTEGER NOT NULL DEFAULT 1,
  change_seq INTEGER NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK(scope IN ('global', 'save')),
  save_profile_id TEXT REFERENCES save_profiles(id),
  scope_key TEXT NOT NULL,
  epoch TEXT,
  plan_id TEXT REFERENCES plans(id),
  plan_version INTEGER,
  goal_version INTEGER,
  conversation_id TEXT,
  evidence TEXT,
  conditions TEXT,
  text TEXT NOT NULL,
  valid_until TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ${SCOPE_CHECK}
);
CREATE INDEX IF NOT EXISTS notice_open ON notices(state, kind);

CREATE TABLE IF NOT EXISTS screenshot_frames (
  id TEXT PRIMARY KEY,
  save_profile_id TEXT NOT NULL REFERENCES save_profiles(id),
  file_path TEXT NOT NULL,
  frame_hash TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  load_epoch TEXT,
  game_date_index INTEGER,
  game_time_hhmm INTEGER,
  location TEXT,
  captured_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS screenshot_save_time ON screenshot_frames(save_profile_id, captured_at DESC);
`

function parseJson(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function clockCoords(clock) {
  if (!clock || typeof clock !== 'object') return { dayIdx: null, hhmm: null }
  const idx = dateIndex(clock)
  const hhmm = Number.isInteger(clock.time_hhmm) ? clock.time_hhmm : null
  return { dayIdx: idx, hhmm }
}

function scopeKeyFor(scope, saveProfileId) {
  if (scope === 'global') return 'global'
  if (!saveProfileId) {
    throw new StoreError('invalid_input', '单档操作需要明确的 save_profile_id。')
  }
  return `save/${saveProfileId}`
}

export class Store {
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;')
    }
    this._migrate()
    this._introspectSchema()
  }

  close() {
    this.db.close()
  }

  _tableInfo(table) {
    return this.db.prepare(`PRAGMA table_info(${table})`).all()
  }

  _tableColumns(table) {
    return new Set(this._tableInfo(table).map(r => r.name))
  }

  _introspectSchema() {
    const histIdCol = this._tableInfo('plan_state_history').find(c => c.name === 'id')
    this._historyIdIsInteger = Boolean(histIdCol && String(histIdCol.type).toUpperCase().includes('INT'))

    const shotCols = this._tableColumns('screenshot_frames')
    this._screenshotTimeCol = shotCols.has('captured_at') ? 'captured_at' : 'created_at'

    const tagCols = this._tableColumns('plan_tags')
    this._planTagsHasMeta = tagCols.has('source') && tagCols.has('plan_version') && tagCols.has('updated_at')

    const noticeCols = this._tableColumns('notices')
    this._noticesHasScopeAndSeq = noticeCols.has('change_seq') && noticeCols.has('scope') && noticeCols.has('scope_key')
  }

  _migrate() {
    this.db.exec(SCHEMA_V4)
    const saveCols = this._tableColumns('save_profiles')
    for (const [col, def] of [
      ['player_name', 'TEXT'],
      ['last_epoch', 'TEXT'],
      ['last_game_date_index', 'INTEGER'],
      ['last_game_time_hhmm', 'INTEGER'],
      ['last_balance', 'INTEGER'],
      ['last_location', 'TEXT'],
      ['last_observed_at', 'TEXT'],
    ]) {
      if (!saveCols.has(col)) {
        this.db.exec(`ALTER TABLE save_profiles ADD COLUMN ${col} ${def};`)
      }
    }
    const planCols = this._tableColumns('plans')
    if (!planCols.has('needs_recheck')) {
      this.db.exec('ALTER TABLE plans ADD COLUMN needs_recheck INTEGER NOT NULL DEFAULT 0;')
    }
    // Repair any v0.3.0 databases that wrote `save:<id>` instead of `save/<id>`.
    for (const tbl of ['plans', 'preferences']) {
      try {
        this.db.exec(`UPDATE ${tbl} SET scope_key = 'save/' || substr(scope_key, 6) WHERE scope_key LIKE 'save:%';`)
      } catch {
        // ignore if CHECK constraint already guarantees `save/`
      }
    }
    this.db.exec('PRAGMA user_version = 4;')
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn()
      this.db.exec('COMMIT')
      return res
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  _nextNoticeSeq() {
    this.db.prepare('INSERT OR IGNORE INTO notice_counter(id, sequence) VALUES (1, 0)').run()
    this.db.prepare('UPDATE notice_counter SET sequence = sequence + 1 WHERE id = 1').run()
    const row = this.db.prepare('SELECT sequence FROM notice_counter WHERE id = 1').get()
    return row ? row.sequence : 1
  }

  // ---- Save profiles & cursors ----

  registerSave(directoryName, { source = 'smapi', now = new Date() } = {}) {
    const dir = String(directoryName || '').trim()
    if (!dir) throw new StoreError('invalid_input', '存档目录名不能为空。')
    const ts = isoNow(now)
    return this._tx(() => {
      const existing = this.db.prepare('SELECT * FROM save_profiles WHERE directory_name = ?').get(dir)
      if (existing) return { ...existing }
      const id = randomUUID()
      this.db.prepare(
        `INSERT INTO save_profiles (id, directory_name, display_name, source, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(id, dir, dir, source, ts)
      return { ...this.db.prepare('SELECT * FROM save_profiles WHERE id = ?').get(id) }
    })
  }

  listSaves() {
    const items = this.db.prepare('SELECT * FROM save_profiles ORDER BY updated_at DESC').all()
    return { items: items.map(row => ({ ...row })) }
  }

  getSave(saveProfileId) {
    if (!saveProfileId) return null
    const row = this.db.prepare('SELECT * FROM save_profiles WHERE id = ?').get(saveProfileId)
    return row ? { ...row } : null
  }

  updateSaveCursor(saveProfileId, epoch, clock, {
    playerName = null,
    balance = null,
    location = null,
    observedAt = null,
    now = new Date(),
  } = {}) {
    const ts = isoNow(now)
    const epochStr = epoch != null ? String(epoch) : null
    const { dayIdx, hhmm } = clockCoords(clock)

    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM save_profiles WHERE id = ?').get(saveProfileId)
      if (!row) throw new StoreError('not_found', `未找到存档 ${saveProfileId}。`)

      let rollbackDetected = false
      const prevEpoch = row.last_epoch
      const prevDay = row.last_game_date_index
      const prevHhmm = row.last_game_time_hhmm

      if (
        prevEpoch != null && epochStr != null && prevEpoch !== epochStr
        && prevDay != null && dayIdx != null
      ) {
        if (dayIdx < prevDay) {
          rollbackDetected = true
        } else if (dayIdx === prevDay && prevHhmm != null && hhmm != null && hhmm <= prevHhmm) {
          rollbackDetected = true
        }
      }

      this.db.prepare(
        `UPDATE save_profiles
         SET player_name = COALESCE(?, player_name),
             last_epoch = COALESCE(?, last_epoch),
             last_game_date_index = COALESCE(?, last_game_date_index),
             last_game_time_hhmm = COALESCE(?, last_game_time_hhmm),
             last_balance = COALESCE(?, last_balance),
             last_location = COALESCE(?, last_location),
             last_observed_at = COALESCE(?, last_observed_at),
             updated_at = ?
         WHERE id = ?`,
      ).run(
        playerName, epochStr, dayIdx, hhmm, balance, location, observedAt || ts, ts, saveProfileId,
      )

      return {
        rollbackDetected,
        previous: { epoch: prevEpoch, dayIndex: prevDay, timeHhmm: prevHhmm },
        current: { epoch: epochStr, dayIndex: dayIdx, timeHhmm: hhmm },
      }
    })
  }

  // ---- Plans (goals & reminders) ----

  _hydratePlan(row) {
    if (!row) return null
    const tags = this.db.prepare('SELECT tag_code FROM plan_tags WHERE plan_id = ? ORDER BY tag_code').all(row.id)
    return {
      id: row.id,
      kind: row.kind,
      scope: row.scope,
      save_profile_id: row.save_profile_id,
      title: row.title,
      original_text: row.original_text,
      state: row.state,
      version: row.version,
      constraints: parseJson(row.constraints_value),
      trigger: parseJson(row.trigger),
      expires: parseJson(row.expires),
      due_at_utc: row.due_at_utc,
      goal_id: row.goal_id,
      needs_recheck: Boolean(row.needs_recheck),
      tag_codes: tags.map(t => t.tag_code),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  _writePlanTags(planId, tags, version, ts) {
    for (const tag of [...new Set((tags || []).filter(t => VALID_TAGS.has(t)))]) {
      if (this._planTagsHasMeta) {
        this.db.prepare(
          `INSERT OR REPLACE INTO plan_tags (plan_id, tag_code, source, plan_version, updated_at)
           VALUES (?, ?, 'ai', ?, ?)`,
        ).run(planId, tag, version, ts)
      } else {
        this.db.prepare('INSERT OR IGNORE INTO plan_tags (plan_id, tag_code) VALUES (?, ?)').run(planId, tag)
      }
    }
  }

  _recordHistory(planRow, op, fromState, toState, {
    gameClock = null,
    loadEpoch = null,
    timelineBound = false,
    sourceUtterance = null,
    now = new Date(),
  } = {}) {
    let { dayIdx, hhmm } = clockCoords(gameClock)
    let epochStr = loadEpoch != null ? String(loadEpoch) : null
    if (planRow.save_profile_id && (dayIdx === null || epochStr === null)) {
      const prof = this.db.prepare(
        'SELECT last_epoch, last_game_date_index, last_game_time_hhmm FROM save_profiles WHERE id = ?',
      ).get(planRow.save_profile_id)
      if (prof) {
        if (dayIdx === null) {
          dayIdx = prof.last_game_date_index
          hhmm = prof.last_game_time_hhmm
        }
        if (epochStr === null) epochStr = prof.last_epoch
      }
    }
    const snapshot = JSON.stringify({ title: planRow.title, kind: planRow.kind, trigger: parseJson(planRow.trigger) })
    const ts = isoNow(now)
    if (this._historyIdIsInteger) {
      this.db.prepare(
        `INSERT INTO plan_state_history
         (plan_id, save_profile_id, op, from_state, to_state, game_date_index, game_time_hhmm,
          load_epoch, timeline_bound, snapshot_payload, source_utterance, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        planRow.id, planRow.save_profile_id, op, fromState, toState, dayIdx, hhmm,
        epochStr, timelineBound ? 1 : 0, snapshot, sourceUtterance, ts,
      )
    } else {
      this.db.prepare(
        `INSERT INTO plan_state_history
         (id, plan_id, save_profile_id, op, from_state, to_state, game_date_index, game_time_hhmm,
          load_epoch, timeline_bound, snapshot_payload, source_utterance, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(), planRow.id, planRow.save_profile_id, op, fromState, toState, dayIdx, hhmm,
        epochStr, timelineBound ? 1 : 0, snapshot, sourceUtterance, ts,
      )
    }
  }

  _checkGoalLink(goalId, scopeKey) {
    if (!goalId) return
    const found = this.db.prepare(
      `SELECT 1 FROM plans WHERE id = ? AND scope_key = ? AND kind = 'goal' AND state IN ('active', 'paused')`,
    ).get(goalId, scopeKey)
    if (!found) {
      throw new StoreError('not_found', `未找到 goal_id='${goalId}' 对应的同范围活跃目标。若无需绑定已有目标，请直接省略 goal_id 后重试。`)
    }
  }

  getPlan(planId, saveProfileId = null) {
    const row = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(planId)
    if (!row) throw new StoreError('not_found', `未找到计划 ${planId}。`)
    if (row.scope === 'save' && saveProfileId && row.save_profile_id !== saveProfileId) {
      throw new StoreError('not_found', `计划 ${planId} 不属于当前存档。`)
    }
    return this._hydratePlan(row)
  }

  searchPlans(saveProfileId, {
    kind = 'all',
    states = null,
    keywords = null,
    limit = 20,
  } = {}) {
    const scopes = ['global']
    if (saveProfileId) scopes.push(`save/${saveProfileId}`)
    const clauses = [`scope_key IN (${scopes.map(() => '?').join(',')})`]
    const params = [...scopes]

    if (kind !== 'all') {
      clauses.push('kind = ?')
      params.push(kind)
    }
    if (Array.isArray(states) && states.length > 0) {
      clauses.push(`state IN (${states.map(() => '?').join(',')})`)
      params.push(...states)
    }
    if (Array.isArray(keywords) && keywords.length > 0) {
      const kwClauses = []
      for (const kw of keywords) {
        const clean = String(kw || '').trim()
        if (!clean) continue
        kwClauses.push('(title LIKE ? OR original_text LIKE ?)')
        params.push(`%${clean}%`, `%${clean}%`)
      }
      if (kwClauses.length > 0) clauses.push(`(${kwClauses.join(' OR ')})`)
    }

    params.push(Math.max(1, Math.min(100, Number(limit) || 20)))
    const rows = this.db.prepare(
      `SELECT * FROM plans WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
    ).all(...params)
    return { items: rows.map(r => this._hydratePlan(r)) }
  }

  createPlan({
    kind,
    scope,
    saveProfileId = null,
    title,
    originalText = null,
    tags = [],
    constraints = null,
    trigger = null,
    expires = null,
    goalId = null,
    gameClock = null,
    loadEpoch = null,
    sourceUtterance = null,
    now = new Date(),
  }) {
    const cleanTitle = String(title || '').trim()
    if (!cleanTitle) throw new DomainError('invalid_input', '标题 title 不能为空。')
    const effectiveSave = scope === 'save' ? saveProfileId : null
    const scopeKey = scopeKeyFor(scope, effectiveSave)
    const ts = isoNow(now)
    const initialState = kind === 'goal' ? 'active' : 'pending'
    const dueUtc = trigger?.kind === 'wall_at' ? trigger.due_at_utc : null

    return this._tx(() => {
      if (kind === 'reminder' && goalId) {
        this._checkGoalLink(goalId, scopeKey)
      }
      const id = randomUUID()
      this.db.prepare(
        `INSERT INTO plans
         (id, kind, scope, save_profile_id, scope_key, title, original_text, state, version, source,
          constraints_value, trigger, expires, due_at_utc, goal_id, needs_recheck, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'chat', ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        id, kind, scope, effectiveSave, scopeKey, cleanTitle,
        (originalText || sourceUtterance || cleanTitle).trim(),
        initialState,
        constraints ? JSON.stringify(constraints) : null,
        trigger ? JSON.stringify(trigger) : null,
        expires ? JSON.stringify(expires) : null,
        dueUtc,
        goalId || null,
        ts, ts,
      )
      this._writePlanTags(id, tags, 1, ts)
      const row = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(id)
      const isGameTimeline = scope === 'save' && (kind === 'goal' || (trigger && trigger.kind !== 'wall_at'))
      this._recordHistory(row, 'create', null, initialState, {
        gameClock, loadEpoch, timelineBound: isGameTimeline, sourceUtterance, now,
      })
      return this._hydratePlan(row)
    })
  }

  updatePlan(planId, saveProfileId, {
    op,
    title = undefined,
    tags = undefined,
    constraints = undefined,
    trigger = undefined,
    expires = undefined,
    goalId = undefined,
    gameClock = null,
    loadEpoch = null,
    sourceUtterance = null,
    now = new Date(),
  }) {
    const ts = isoNow(now)
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(planId)
      if (!row) throw new StoreError('not_found', `未找到计划 ${planId}。`)
      if (row.scope === 'save' && saveProfileId && row.save_profile_id !== saveProfileId) {
        throw new StoreError('not_found', `计划 ${planId} 不属于当前存档。`)
      }

      const prevState = row.state
      let nextState = prevState
      if (op === 'complete') {
        if (row.kind !== 'goal') throw new StoreError('invalid_input', '只有目标支持标记完成。')
        nextState = 'completed'
      } else if (op === 'pause') {
        nextState = 'paused'
      } else if (op === 'resume') {
        nextState = row.kind === 'goal' ? 'active' : 'pending'
      } else if (op === 'cancel') {
        nextState = 'cancelled'
      } else if (op === 'deliver') {
        nextState = 'delivered'
      } else if (op === 'expire') {
        nextState = 'expired'
      } else if (op === 'edit' || op === 'reschedule') {
        if (op === 'reschedule' && row.kind === 'reminder' && prevState !== 'pending') {
          nextState = 'pending'
        }
      } else {
        throw new StoreError('invalid_input', `不支持的操作：${op}`)
      }

      const nextTitle = title !== undefined ? String(title).trim() : row.title
      const nextConstraints = constraints !== undefined
        ? (constraints ? JSON.stringify(constraints) : null)
        : row.constraints_value
      const nextTriggerObj = trigger !== undefined ? trigger : parseJson(row.trigger)
      const nextTrigger = trigger !== undefined ? (trigger ? JSON.stringify(trigger) : null) : row.trigger
      const nextExpires = expires !== undefined ? (expires ? JSON.stringify(expires) : null) : row.expires
      const nextDueUtc = nextTriggerObj?.kind === 'wall_at' ? nextTriggerObj.due_at_utc : null
      const nextGoalId = goalId !== undefined ? goalId : row.goal_id
      if (goalId !== undefined && goalId) {
        this._checkGoalLink(goalId, row.scope_key)
      }

      const nextVersion = row.version + 1
      this.db.prepare(
        `UPDATE plans
         SET title = ?, state = ?, version = ?,
             constraints_value = ?, trigger = ?, expires = ?, due_at_utc = ?,
             goal_id = ?, needs_recheck = 0, updated_at = ?
         WHERE id = ?`,
      ).run(
        nextTitle, nextState, nextVersion, nextConstraints, nextTrigger, nextExpires, nextDueUtc,
        nextGoalId, ts, planId,
      )

      if (Array.isArray(tags)) {
        this.db.prepare('DELETE FROM plan_tags WHERE plan_id = ?').run(planId)
        this._writePlanTags(planId, tags, nextVersion, ts)
      }

      const updated = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(planId)
      const isGameTimeline = updated.scope === 'save'
        && (updated.kind === 'goal' || (nextTriggerObj && nextTriggerObj.kind !== 'wall_at'))
      this._recordHistory(updated, op, prevState, nextState, {
        gameClock, loadEpoch, timelineBound: isGameTimeline, sourceUtterance, now,
      })
      return this._hydratePlan(updated)
    })
  }

  pendingReminders() {
    const rows = this.db.prepare(
      `SELECT * FROM plans WHERE kind = 'reminder' AND state IN ('pending', 'paused') ORDER BY created_at ASC`,
    ).all()
    return rows.map(r => this._hydratePlan(r))
  }

  // ---- SL Timeline Rollback ----

  rollbackSaveTimeline(saveProfileId, newEpoch, clock, { now = new Date() } = {}) {
    const { dayIdx: curDay, hhmm: curTime } = clockCoords(clock)
    const curEpoch = String(newEpoch)
    if (curDay === null) {
      return { rolled_back_reminders: [], recheck_goals: [], date_check_reminders: [] }
    }
    const ts = isoNow(now)

    return this._tx(() => {
      const historyRows = this.db.prepare(
        `SELECT h.*, p.kind, p.title, p.state AS current_state, p.trigger
         FROM plan_state_history h
         JOIN plans p ON p.id = h.plan_id
         WHERE h.save_profile_id = ?
           AND h.timeline_bound = 1
           AND h.game_date_index IS NOT NULL
           AND (h.load_epoch IS NULL OR h.load_epoch != ?)
           AND (
             h.game_date_index > ?
             OR (h.game_date_index = ? AND (h.game_time_hhmm IS NULL OR ? IS NULL OR h.game_time_hhmm >= ?))
           )
         ORDER BY h.created_at DESC, h.rowid DESC`,
      ).all(saveProfileId, curEpoch, curDay, curDay, curTime, curTime)

      const rolledBackReminders = []
      const recheckGoals = []
      const dateCheckReminders = []
      const handledPlans = new Set()

      for (const h of historyRows) {
        if (handledPlans.has(h.plan_id)) continue
        const trigger = parseJson(h.trigger)
        if (h.kind === 'reminder' && trigger?.kind !== 'wall_at') {
          if ((h.to_state === 'delivered' || h.to_state === 'expired') && h.current_state === h.to_state) {
            handledPlans.add(h.plan_id)
            this.db.prepare(
              `UPDATE plans SET state = 'pending', version = version + 1, updated_at = ? WHERE id = ?`,
            ).run(ts, h.plan_id)
            this.db.prepare('DELETE FROM notices WHERE plan_id = ?').run(h.plan_id)
            const planRow = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(h.plan_id)
            this._recordHistory(planRow, 'rollback_restore', h.current_state, 'pending', {
              gameClock: clock, loadEpoch: curEpoch, timelineBound: true, now,
            })
            rolledBackReminders.push({ plan_id: h.plan_id, title: h.title, restored_from: h.current_state })
          } else if (h.op === 'create' && h.game_date_index > curDay && h.current_state === 'pending') {
            handledPlans.add(h.plan_id)
            dateCheckReminders.push({ plan_id: h.plan_id, title: h.title })
          }
        } else if (h.kind === 'goal' && h.to_state === 'completed' && h.current_state === 'completed') {
          handledPlans.add(h.plan_id)
          this.db.prepare(
            'UPDATE plans SET needs_recheck = 1, updated_at = ? WHERE id = ?',
          ).run(ts, h.plan_id)
          recheckGoals.push({ plan_id: h.plan_id, title: h.title })
        }
      }

      return {
        rolled_back_reminders: rolledBackReminders,
        recheck_goals: recheckGoals,
        date_check_reminders: dateCheckReminders,
      }
    })
  }

  resolvePlanRecheck(planId, saveProfileId, action, { gameClock = null, loadEpoch = null, now = new Date() } = {}) {
    const ts = isoNow(now)
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(planId)
      if (!row) throw new StoreError('not_found', `未找到计划 ${planId}。`)
      if (row.scope === 'save' && saveProfileId && row.save_profile_id !== saveProfileId) {
        throw new StoreError('not_found', `计划 ${planId} 不属于当前存档。`)
      }
      const nextState = action === 'restore' ? 'active' : row.state
      this.db.prepare(
        'UPDATE plans SET state = ?, needs_recheck = 0, version = version + 1, updated_at = ? WHERE id = ?',
      ).run(nextState, ts, planId)
      const updated = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(planId)
      this._recordHistory(updated, `confirm_rollback_${action}`, row.state, nextState, {
        gameClock, loadEpoch, timelineBound: row.scope === 'save', now,
      })
      return this._hydratePlan(updated)
    })
  }

  // ---- Preferences ----

  listPreferences(saveProfileId = null) {
    const scopes = ['global']
    if (saveProfileId) scopes.push(`save/${saveProfileId}`)
    const rows = this.db.prepare(
      `SELECT * FROM preferences WHERE state = 'active' AND scope_key IN (${scopes.map(() => '?').join(',')})
       ORDER BY updated_at DESC`,
    ).all(...scopes)

    const seenKeys = new Set()
    const sorted = [...rows].sort((a, b) => (a.scope === 'save' ? -1 : 1) - (b.scope === 'save' ? -1 : 1))
    const items = sorted.map((row) => {
      const effective = !seenKeys.has(row.key)
      seenKeys.add(row.key)
      return {
        id: row.id,
        key: row.key,
        value: parseJson(row.value, row.value),
        scope: row.scope,
        save_profile_id: row.save_profile_id,
        version: row.version,
        effective,
        updated_at: row.updated_at,
      }
    })
    return { items }
  }

  setPreference({ key, value, scope, saveProfileId = null, now = new Date() }) {
    const effectiveSave = scope === 'save' ? saveProfileId : null
    const scopeKey = scopeKeyFor(scope, effectiveSave)
    const ts = isoNow(now)
    const encoded = JSON.stringify(value)

    return this._tx(() => {
      const existing = this.db.prepare(
        `SELECT * FROM preferences WHERE scope_key = ? AND key = ? AND state = 'active'`,
      ).get(scopeKey, key)
      if (existing) {
        this.db.prepare(
          'UPDATE preferences SET value = ?, version = version + 1, updated_at = ? WHERE id = ?',
        ).run(encoded, ts, existing.id)
        const updated = this.db.prepare('SELECT * FROM preferences WHERE id = ?').get(existing.id)
        return { ...updated, value: parseJson(updated.value, updated.value) }
      }
      const id = randomUUID()
      this.db.prepare(
        `INSERT INTO preferences (id, scope, save_profile_id, scope_key, key, value, state, version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?)`,
      ).run(id, scope, effectiveSave, scopeKey, key, encoded, ts)
      const created = this.db.prepare('SELECT * FROM preferences WHERE id = ?').get(id)
      return { ...created, value: parseJson(created.value, created.value) }
    })
  }

  revokePreference({ key, scope, saveProfileId = null, now = new Date() }) {
    const effectiveSave = scope === 'save' ? saveProfileId : null
    const scopeKey = scopeKeyFor(scope, effectiveSave)
    const ts = isoNow(now)
    return this._tx(() => {
      const existing = this.db.prepare(
        `SELECT * FROM preferences WHERE scope_key = ? AND key = ? AND state = 'active'`,
      ).get(scopeKey, key)
      if (!existing) return null
      this.db.prepare(
        `UPDATE preferences SET state = 'revoked', version = version + 1, updated_at = ? WHERE id = ?`,
      ).run(ts, existing.id)
      return { ...this.db.prepare('SELECT * FROM preferences WHERE id = ?').get(existing.id) }
    })
  }

  // ---- Notices ----

  queueNotice({
    kind,
    dedupeKey,
    text,
    saveProfileId = null,
    epoch = null,
    planId = null,
    planVersion = null,
    evidence = null,
    validUntil = null,
    conditions = null,
    now = new Date(),
  }) {
    const ts = isoNow(now)
    const scope = saveProfileId ? 'save' : 'global'
    const scopeKey = scopeKeyFor(scope, saveProfileId)
    return this._tx(() => {
      const existing = this.db.prepare('SELECT * FROM notices WHERE dedupe_key = ?').get(dedupeKey)
      if (existing) return { ...existing }
      const id = randomUUID()
      if (this._noticesHasScopeAndSeq) {
        const seq = this._nextNoticeSeq()
        this.db.prepare(
          `INSERT INTO notices
           (id, kind, state, dedupe_key, attempt_version, change_seq, scope, save_profile_id, scope_key,
            epoch, plan_id, plan_version, evidence, valid_until, conditions, text, created_at, updated_at)
           VALUES (?, ?, 'queued', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id, kind, dedupeKey, seq, scope, saveProfileId, scopeKey,
          epoch != null ? String(epoch) : null, planId, planVersion,
          evidence ? JSON.stringify(evidence) : null,
          validUntil,
          conditions ? JSON.stringify(conditions) : null,
          text, ts, ts,
        )
      } else {
        this.db.prepare(
          `INSERT INTO notices
           (id, kind, dedupe_key, text, state, attempt_version, save_profile_id, epoch,
            plan_id, plan_version, evidence, valid_until, conditions, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'queued', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id, kind, dedupeKey, text, saveProfileId, epoch != null ? String(epoch) : null,
          planId, planVersion,
          evidence ? JSON.stringify(evidence) : null,
          validUntil,
          conditions ? JSON.stringify(conditions) : null,
          ts, ts,
        )
      }
      return { ...this.db.prepare('SELECT * FROM notices WHERE id = ?').get(id) }
    })
  }

  noticeByKey(dedupeKey) {
    const row = this.db.prepare('SELECT * FROM notices WHERE dedupe_key = ?').get(dedupeKey)
    return row ? { ...row } : null
  }

  openNotices(kind = null) {
    const rows = kind
      ? this.db.prepare(`SELECT * FROM notices WHERE state = 'queued' AND kind = ? ORDER BY created_at ASC`).all(kind)
      : this.db.prepare(`SELECT * FROM notices WHERE state = 'queued' ORDER BY created_at ASC`).all()
    return rows.map(r => ({ ...r }))
  }

  ackNotice(noticeId, { gameClock = null, loadEpoch = null, now = new Date() } = {}) {
    const ts = isoNow(now)
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM notices WHERE id = ?').get(noticeId)
      if (!row || row.state !== 'queued') return null
      this.db.prepare(`UPDATE notices SET state = 'delivered', updated_at = ? WHERE id = ?`).run(ts, noticeId)
      if (row.kind === 'reminder' && row.plan_id) {
        const plan = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(row.plan_id)
        if (plan && plan.state === 'pending') {
          this.db.prepare(
            `UPDATE plans SET state = 'delivered', version = version + 1, updated_at = ? WHERE id = ?`,
          ).run(ts, plan.id)
          const updated = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(plan.id)
          const trig = parseJson(updated.trigger)
          this._recordHistory(updated, 'deliver', 'pending', 'delivered', {
            gameClock,
            loadEpoch: loadEpoch ?? row.epoch,
            timelineBound: updated.scope === 'save' && trig?.kind !== 'wall_at',
            now,
          })
        }
      }
      return { ...this.db.prepare('SELECT * FROM notices WHERE id = ?').get(noticeId) }
    })
  }

  revokeNotice(noticeId, { now = new Date() } = {}) {
    const ts = isoNow(now)
    this.db.prepare(`UPDATE notices SET state = 'revoked', updated_at = ? WHERE id = ? AND state = 'queued'`).run(ts, noticeId)
  }

  // ---- Screenshot ring buffer ----

  saveScreenshotFrame({
    saveProfileId,
    filePath,
    frameHash,
    byteSize,
    width,
    height,
    loadEpoch = null,
    gameClock = null,
    location = null,
    maxKeep = 30,
    now = new Date(),
  }) {
    const ts = isoNow(now)
    const { dayIdx, hhmm } = clockCoords(gameClock)
    const timeCol = this._screenshotTimeCol
    return this._tx(() => {
      const id = randomUUID()
      this.db.prepare(
        `INSERT INTO screenshot_frames
         (id, save_profile_id, file_path, frame_hash, byte_size, width, height,
          load_epoch, game_date_index, game_time_hhmm, location, ${timeCol})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, saveProfileId, filePath, frameHash, byteSize, width, height,
        loadEpoch != null ? String(loadEpoch) : null, dayIdx, hhmm, location, ts,
      )
      const old = this.db.prepare(
        `SELECT id, file_path FROM screenshot_frames
         WHERE save_profile_id = ?
         ORDER BY ${timeCol} DESC, rowid DESC
         LIMIT -1 OFFSET ?`,
      ).all(saveProfileId, Math.max(1, Number(maxKeep) || 30))
      const evictedPaths = []
      for (const item of old) {
        this.db.prepare('DELETE FROM screenshot_frames WHERE id = ?').run(item.id)
        evictedPaths.push(item.file_path)
      }
      return { id, evictedPaths }
    })
  }

  listScreenshots(saveProfileId, limit = 10) {
    const timeCol = this._screenshotTimeCol
    const rows = saveProfileId
      ? this.db.prepare(
        `SELECT * FROM screenshot_frames WHERE save_profile_id = ? ORDER BY ${timeCol} DESC LIMIT ?`,
      ).all(saveProfileId, limit)
      : this.db.prepare(
        `SELECT * FROM screenshot_frames ORDER BY ${timeCol} DESC LIMIT ?`,
      ).all(limit)
    return {
      items: rows.map(r => ({
        ...r,
        game_clock_text: formatDateIndex(r.game_date_index, r.game_time_hhmm),
      })),
    }
  }

  getScreenshotFrame(frameId, saveProfileId = null) {
    if (!frameId) return null
    const row = saveProfileId
      ? this.db.prepare('SELECT * FROM screenshot_frames WHERE id = ? AND save_profile_id = ?').get(frameId, saveProfileId)
      : this.db.prepare('SELECT * FROM screenshot_frames WHERE id = ?').get(frameId)
    return row ? { ...row } : null
  }

  // ---- Brief & History ----

  companionBrief(saveProfileId = null) {
    const prof = saveProfileId ? this.getSave(saveProfileId) : null
    if (prof) {
      prof.last_game_clock_text = formatDateIndex(prof.last_game_date_index, prof.last_game_time_hhmm)
    }
    const goals = this.searchPlans(saveProfileId, { kind: 'goal', states: ['active', 'paused'], limit: 15 }).items
    const reminders = this.searchPlans(saveProfileId, { kind: 'reminder', states: ['pending'], limit: 15 }).items
    const preferences = this.listPreferences(saveProfileId).items.filter(p => p.effective)
    const scopes = ['global']
    if (saveProfileId) scopes.push(`save/${saveProfileId}`)
    const rechecks = this.db.prepare(
      `SELECT id AS plan_id, title, state FROM plans
       WHERE needs_recheck = 1 AND scope_key IN (${scopes.map(() => '?').join(',')})`,
    ).all(...scopes)

    return {
      save_profile: prof,
      preferences: preferences.map(p => ({ key: p.key, value: p.value, scope: p.scope })),
      goals: goals.map(g => ({
        goal_id: g.id,
        title: g.title,
        state: g.state,
        scope: g.scope,
        constraints: g.constraints,
        tags: g.tag_codes,
        needs_recheck: g.needs_recheck,
      })),
      reminders: reminders.map(r => ({
        reminder_id: r.id,
        title: r.title,
        state: r.state,
        scope: r.scope,
        trigger: r.trigger,
        goal_id: r.goal_id,
      })),
      pending_rechecks: rechecks.map(r => ({ ...r })),
    }
  }

  historySearch(saveProfileId, query, limit = 10) {
    const plans = this.searchPlans(saveProfileId, {
      kind: 'all',
      states: ['active', 'pending', 'paused', 'completed', 'cancelled', 'delivered', 'expired'],
      keywords: [query],
      limit,
    }).items
    const histRows = this.db.prepare(
      `SELECT h.*, p.title FROM plan_state_history h
       LEFT JOIN plans p ON p.id = h.plan_id
       WHERE (p.title LIKE ? OR h.source_utterance LIKE ?)
       ORDER BY h.created_at DESC, h.rowid DESC LIMIT ?`,
    ).all(`%${query}%`, `%${query}%`, limit)
    return { plans, history: histRows.map(r => ({ ...r })) }
  }
}
