/**
 * Core companion runtime shared by the DSH plugin, native tools, background observer loop,
 * and optional status/config panel.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  DomainError,
  STANDARD_PREFERENCE_SCOPES,
  buildNormalizedReminderSchedule,
  dateIndex,
  formatClock,
  formatDateIndex,
  isoNow,
} from './domain.mjs'

const HIGH_VALUE_LOCATIONS = new Set([
  'SeedShop',
  'AnimalShop',
  'ScienceHouse',
  'Blacksmith',
  'Mine',
  'SkullCavern',
])

const USER_QUIET_MS = 4000

export function makeBridgeUserMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
}

export class StardewRuntime {
  constructor({
    configManager,
    store,
    game,
    wiki,
    screenshotDir = null,
    judgeEvaluator = null,
    deliverEvent = null,
    now = () => new Date(),
  }) {
    this.configManager = configManager
    this.store = store
    this.game = game
    this.wiki = wiki
    this.screenshotDir = screenshotDir
    if (this.screenshotDir) fs.mkdirSync(this.screenshotDir, { recursive: true })
    this.judgeEvaluator = judgeEvaluator
    this.deliverEvent = deliverEvent
    this.now = now

    this.quiet = Boolean(configManager.get().proactive.quiet)
    this.quietUntil = null
    this.proactiveRevision = 0
    this.dshBusy = false
    this.lastUserActivityMs = 0
    this.activeSessionId = null
    this.lastObservedModel = null
    this.voiceController = null
    this.memoryExtractor = null
    this.visionAnalyzer = null
    this.lastGamePushEvent = null
    this.lastModSync = null
    this._modConfigSynced = false
    this._pushPollTimer = null
    this._lastQuickObsAt = 0

    this._activeSaveId = null
    this._activeEpoch = null
    this._lastObs = null
    this._lastClockBySave = new Map()
    this._lastScreenshotHash = null
    this._lastScreenshotAtMs = 0
    this._lastProactiveAtMs = 0
    this._judged = new Set()
    this._pendingEvents = []
    this._eventSeq = 0

    this._unsubscribeConfig = configManager.onChange((cfg) => {
      this.quiet = Boolean(cfg.proactive.quiet)
      this.game.reconfigure({
        host: cfg.game.host,
        port: cfg.game.port,
        logPath: cfg.game.smapiLogPath,
        timeoutMs: cfg.game.timeoutMs,
        probeTimeoutMs: cfg.game.probeTimeoutMs,
      })
      void this.syncModConfig({ silent: true }).catch(() => undefined)
    })
  }

  /** Push current `game.mod` & panel callback URL to Mod v1.2.0+ via `set_config%<base64_json>`. */
  async syncModConfig({ silent = false } = {}) {
    if (typeof this.game.setModConfig !== 'function') {
      return { ok: false, unsupported: true, message: '当前 GameSource 不支持热配置同步' }
    }
    const cfg = this.configManager.get()
    const modCfg = cfg.game?.mod || {}
    const panelHost = cfg.panel?.host === '0.0.0.0' ? '127.0.0.1' : (cfg.panel?.host || '127.0.0.1')
    const panelPort = cfg.panel?.port || 8766
    try {
      if (!this.game.modCapabilities && typeof this.game.getModConfig === 'function') {
        const caps = await this.game.getModConfig({ timeoutMs: 1800 })
        if (!caps?.supportsHotConfig) {
          this.lastModSync = { ok: false, unsupported: true, at: isoNow(this.now()), message: '未检测到新版 Mod（v1.2.0+）或游戏暂停中' }
          return this.lastModSync
        }
      }
      if (this.game.modCapabilities && !this.game.modCapabilities.supportsHotConfig) {
        return { ok: false, unsupported: true, message: '当前 Mod 不支持 set_config 热更新' }
      }
      const res = await this.game.setModConfig({
        sample_rate: modCfg.sampleRate ?? 0,
        push_enabled: modCfg.pushEnabled !== false,
        push_url: `http://${panelHost}:${panelPort}/api/game-event`,
        time_push_step_minutes: modCfg.timePushStepMinutes ?? 30,
        low_health_ratio: modCfg.lowHealthRatio ?? 0.35,
      })
      this._modConfigSynced = true
      this.lastModSync = {
        ok: true,
        at: isoNow(this.now()),
        config: res?.config || null,
        mod_version: this.game.modCapabilities?.mod_version || '1.2.0',
      }
      return this.lastModSync
    } catch (err) {
      this.lastModSync = {
        ok: false,
        at: isoNow(this.now()),
        message: err?.message || '同步 Mod 配置失败',
      }
      if (!silent) return this.lastModSync
      return this.lastModSync
    }
  }

  dispose() {
    this._unsubscribeConfig?.()
    if (this._pushPollTimer) {
      clearTimeout(this._pushPollTimer)
      this._pushPollTimer = null
    }
    this.voiceController?.dispose()
    this.store.close()
  }

  /**
   * Build a compact 1-line live game snapshot to prepend to voice utterances
   * so simple queries (gold / clock / location / energy / health) skip the 1st tool round-trip!
   * Reuses fresh cached state (default 45s) to avoid triggering extra StarDojo GPU frame readbacks.
   */
  async getQuickVoiceContextSnapshot({ maxAgeMs = 45000, timeoutMs = 450 } = {}) {
    const { ident, profile } = this._activeIdentity()
    if (ident.status !== 'loaded' || !profile) return ''

    let obs = this._lastObs
    const nowMs = this.now().getTime()
    const isFresh = obs && (nowMs - this._lastQuickObsAt <= maxAgeMs)
    if (!isFresh && typeof this.game.observe === 'function') {
      try {
        const fetched = await Promise.race([
          this.game.observe(['game_clock', 'weather', 'location', 'balance', 'energy', 'health']),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
        ])
        if (fetched?.data) {
          obs = fetched
          this._lastObs = {
            ...obs,
            data: { ...(this._lastObs?.data || {}), ...fetched.data },
          }
          this._lastQuickObsAt = nowMs
        }
      } catch {
        // use cached observation if fresh probe timed out
      }
    }
    const d = obs?.data
    if (!d) return ''
    const parts = []
    if (d.game_clock) parts.push(`时间:${formatClock(d.game_clock)}`)
    if (d.weather) {
      const wMap = { sunny: '晴天', clear: '晴天', raining: '下雨', rain: '下雨', snowing: '下雪', snow: '下雪', storm: '雷雨', stormy: '雷雨', wind: '大风', windy: '大风' }
      const wLabel = wMap[String(d.weather).toLowerCase()] || d.weather
      parts.push(`天气:${wLabel}`)
    }
    if (d.location) parts.push(`地点:${d.location}`)
    if (d.balance != null) parts.push(`金币:${d.balance}G`)
    if (d.energy != null) parts.push(`体力:${d.energy}${d.max_energy ? `/${d.max_energy}` : ''}`)
    if (d.health != null) parts.push(`生命:${d.health}${d.max_health ? `/${d.max_health}` : ''}`)
    if (parts.length === 0) return ''
    return `[本轮实时状态：${parts.join(' | ')}]`
  }

  isQuiet() {
    if (this.quiet && this.quietUntil && this.now().getTime() >= this.quietUntil.getTime()) {
      this.quiet = false
      this.quietUntil = null
    }
    return this.quiet
  }

  controlQuiet(op, durationMinutes = null) {
    if (op === 'quiet') {
      this.quiet = true
      this.quietUntil = durationMinutes
        ? new Date(this.now().getTime() + Number(durationMinutes) * 60 * 1000)
        : null
      this.proactiveRevision += 1
      for (const notice of this.store.openNotices('opportunity')) {
        this.store.revokeNotice(notice.id, { now: this.now() })
      }
      this._pendingEvents = this._pendingEvents.filter(ev => ev.kind !== 'opportunity')
    } else {
      this.quiet = false
      this.quietUntil = null
      this.proactiveRevision += 1
    }
    return {
      status: 'ok',
      quiet: this.isQuiet(),
      quiet_until: this.quietUntil ? isoNow(this.quietUntil) : null,
    }
  }

  _activeIdentity() {
    const ident = this.game.identity()
    if (!ident.directory_name) return { ident, profile: null }
    const profile = this.store.registerSave(ident.directory_name, { now: this.now() })
    return { ident, profile }
  }

  _resolveSaveScope(requestedScope, explicitSaveId) {
    const { ident, profile } = this._activeIdentity()
    const activeId = profile?.id || null
    if (requestedScope === 'global') {
      return { saveId: activeId, epoch: null }
    }
    if (explicitSaveId) {
      const target = this.store.getSave(explicitSaveId)
      if (!target) {
        throw new DomainError('not_found', `未找到存档 ${explicitSaveId}，请先调用 stardew_list_saves 查看可用存档。`)
      }
      return { saveId: explicitSaveId, epoch: activeId === explicitSaveId ? ident.generation : null }
    }
    if (activeId && ident.status === 'loaded') {
      return { saveId: activeId, epoch: ident.generation }
    }
    if (requestedScope === 'save') {
      const saves = this.store.listSaves().items
      if (saves.length === 0) {
        throw new DomainError('clarification_required', '当前未进入游戏且本机尚无存档记录，请先进入游戏存档或改用 global 范围。')
      }
      const summary = saves.slice(0, 5).map(s => `${s.player_name || s.display_name}(id=${s.id})`).join('、')
      throw new DomainError(
        'clarification_required',
        `当前未连接实时游戏存档，请先向玩家确认要操作哪个存档并传入 save_profile_id。可选存档：${summary}`,
      )
    }
    return { saveId: null, epoch: null }
  }

  async _currentClock(saveId, epoch) {
    if (!saveId) return null
    const cached = this._lastClockBySave.get(saveId)
    if (cached && cached.epoch === epoch) return cached.clock
    const ident = this.game.identity()
    if (ident.status === 'loaded') {
      try {
        const obs = await this.game.observe(['game_clock'])
        const clock = obs.data.game_clock
        if (clock) {
          this._lastClockBySave.set(saveId, { epoch: obs.identity.generation, clock })
          return clock
        }
      } catch {
        // fallback to last recorded save cursor
      }
    }
    const prof = this.store.getSave(saveId)
    if (prof && Number.isInteger(prof.last_game_date_index)) {
      const year = Math.floor(prof.last_game_date_index / 112) + 1
      const rem = prof.last_game_date_index % 112
      const seasons = ['spring', 'summer', 'fall', 'winter']
      return {
        year,
        season: seasons[Math.floor(rem / 28)],
        day: (rem % 28) + 1,
        time_hhmm: prof.last_game_time_hhmm ?? 600,
      }
    }
    return null
  }

  // ---- Tool handlers ----

  listSaves() {
    const { ident, profile } = this._activeIdentity()
    const items = this.store.listSaves().items.map(row => ({
      save_profile_id: row.id,
      directory_name: row.directory_name,
      player_name: row.player_name || row.display_name,
      is_current_loaded: Boolean(profile && profile.id === row.id && ident.status === 'loaded'),
      last_game_clock: formatDateIndex(row.last_game_date_index, row.last_game_time_hhmm),
      last_balance: row.last_balance,
      last_location: row.last_location,
      updated_at: row.updated_at,
    }))
    return { game_status: ident.status, items }
  }

  getBrief(saveProfileId = null) {
    const { ident, profile } = this._activeIdentity()
    const targetSave = saveProfileId || (profile && ident.status === 'loaded' ? profile.id : null)
    const brief = this.store.companionBrief(targetSave)
    return {
      game_status: ident.status,
      current_loaded_save_id: profile && ident.status === 'loaded' ? profile.id : null,
      current_epoch: ident.status === 'loaded' ? String(ident.generation) : null,
      ...brief,
    }
  }

  formatInitialBrief() {
    const brief = this.getBrief(null)
    const lines = [`[陪玩会话初始化上下文] 游戏连接状态：${brief.game_status}`]
    const prof = brief.save_profile
    if (prof) {
      const name = prof.player_name || prof.display_name
      const clockTxt = prof.last_game_clock_text || '未知'
      const balTxt = prof.last_balance != null ? `${prof.last_balance}G` : '未知'
      lines.push(`当前存档：${name}（目录 ${prof.directory_name}，id=${prof.id}），上次记录：${clockTxt}，金币：${balTxt}`)
    } else {
      const saves = this.store.listSaves().items
      if (saves.length > 0) {
        const recent = saves[0]
        lines.push(`当前未进入存档；最近游玩存档为 ${recent.player_name || recent.display_name}（id=${recent.id}）。`)
      }
    }
    if (brief.preferences.length > 0) {
      lines.push(`生效偏好：${brief.preferences.map(p => `${p.key}=${p.value}(${p.scope})`).join('；')}`)
    }
    if (brief.goals.length > 0) {
      const gTxt = brief.goals.map(g =>
        `${g.title}[id=${g.goal_id}`
        + (g.constraints?.reserve_gold != null ? `, 留款=${g.constraints.reserve_gold}G` : '')
        + (g.needs_recheck ? ', 待回档确认' : '')
        + ']',
      ).join('；')
      lines.push(`当前活跃目标：${gTxt}`)
    }
    if (brief.reminders.length > 0) {
      lines.push(`待触发提醒：${brief.reminders.map(r => `${r.title}[id=${r.reminder_id}]`).join('；')}`)
    }
    if (brief.pending_rechecks.length > 0) {
      lines.push(`注意：以下目标因回档需向玩家确认是否恢复：${brief.pending_rechecks.map(i => `${i.title}(id=${i.plan_id})`).join('、')}`)
    }
    return {
      save_profile_id: prof?.id || null,
      game_status: brief.game_status,
      brief_text: lines.join('\n'),
      brief,
    }
  }

  async observeGame(fields) {
    const { ident, profile } = this._activeIdentity()
    if (ident.status !== 'loaded' || !profile) {
      return {
        status: 'offline',
        game_status: ident.status,
        message: ident.status === 'title'
          ? '当前游戏处于标题界面。'
          : '当前未检测到已进入的星露谷存档（游戏可能未启动或未读档）。',
        cached_saves: this.listSaves().items.slice(0, 5),
      }
    }
    let res
    try {
      const wantShot = Boolean(this.configManager.get().game.saveScreenshots)
      res = await this.game.observeWithScreenshot(fields, { background: false, includeScreenshot: wantShot })
    } catch (err) {
      const brief = this.store.companionBrief(profile.id)
      return {
        status: 'unavailable',
        game_status: ident.status,
        save_profile_id: profile.id,
        message: err?.message || '无法连接 StarDojo',
        cached_save_profile: brief.save_profile,
      }
    }
    const { observation: obs, playerName } = res
    const clock = obs.data.game_clock || null
    if (clock) {
      this._lastClockBySave.set(profile.id, { epoch: obs.identity.generation, clock })
    }
    const cursorInfo = this.store.updateSaveCursor(profile.id, obs.identity.generation, clock, {
      playerName,
      balance: obs.data.balance ?? null,
      location: obs.data.location ?? null,
      observedAt: obs.observed_at,
      now: this.now(),
    })
    let rollbackSummary = null
    if (cursorInfo.rollbackDetected && clock) {
      rollbackSummary = this.store.rollbackSaveTimeline(profile.id, obs.identity.generation, clock, { now: this.now() })
    }
    const out = {
      status: 'ok',
      save_profile_id: profile.id,
      directory_name: profile.directory_name,
      player_name: playerName,
      epoch: String(obs.identity.generation),
      observed_at: obs.observed_at,
      fields: obs.data,
      missing: obs.missing,
    }
    if (clock) out.game_clock_text = formatClock(clock)
    if (rollbackSummary && (
      rollbackSummary.rolled_back_reminders.length
      || rollbackSummary.recheck_goals.length
      || rollbackSummary.date_check_reminders.length
    )) {
      out.rollback_summary = rollbackSummary
    }
    return out
  }

  async handleSaveGoal(args) {
    if (args.op === 'create') {
      if (!args.title) {
        throw new DomainError(
          'clarification_required',
          '创建目标必须传入 title（简短目标标题，如 "和阿比盖尔结婚"）。请直接省略未使用的可选参数。',
        )
      }
      const { ident } = this._activeIdentity()
      const scope = args.scope || ((args.save_profile_id || ident.status === 'loaded') ? 'save' : 'global')
      const { saveId, epoch } = this._resolveSaveScope(scope, args.save_profile_id || null)
      const existing = this.store.searchPlans(saveId, { kind: 'goal', states: ['active', 'paused'], limit: 30 }).items
      const norm = args.title.trim().toLowerCase()
      const dup = existing.find(item => item.title.trim().toLowerCase() === norm && item.scope === scope)
      if (dup) {
        return { status: 'already_exists', goal: dup, message: `已存在同名目标：${dup.title}` }
      }
      const clock = await this._currentClock(saveId, epoch)
      const saved = this.store.createPlan({
        kind: 'goal',
        scope,
        saveProfileId: saveId,
        title: args.title,
        tags: args.tags || [],
        constraints: args.reserve_gold != null ? { reserve_gold: Number(args.reserve_gold) } : null,
        gameClock: clock,
        loadEpoch: epoch,
        sourceUtterance: args.source_utterance || null,
        now: this.now(),
      })
      return { status: 'ok', goal: saved }
    }

    if (!args.goal_id) {
      throw new DomainError('clarification_required', '请提供要操作的 goal_id（可先用 stardew_get_brief 查看）。')
    }
    const { saveId, epoch } = this._resolveSaveScope(args.scope || null, args.save_profile_id || null)
    const current = this.store.getPlan(args.goal_id, saveId)
    const clock = await this._currentClock(current.save_profile_id || saveId, epoch)
    if (args.op === 'confirm_rollback') {
      const updated = this.store.resolvePlanRecheck(args.goal_id, saveId, args.rollback_action || 'restore', {
        gameClock: clock, loadEpoch: epoch, now: this.now(),
      })
      return { status: 'ok', goal: updated }
    }
    const saved = this.store.updatePlan(args.goal_id, saveId, {
      op: args.op === 'update' ? 'edit' : args.op,
      title: args.title,
      tags: args.tags,
      constraints: args.reserve_gold != null ? { reserve_gold: Number(args.reserve_gold) } : undefined,
      gameClock: clock,
      loadEpoch: epoch,
      sourceUtterance: args.source_utterance || null,
      now: this.now(),
    })
    if (saved.state === 'completed' || saved.state === 'cancelled') {
      this.proactiveRevision += 1
    }
    return { status: 'ok', goal: saved }
  }

  async handleCreateReminder(args) {
    if (!args.title) {
      throw new DomainError(
        'invalid_input',
        '缺少必填参数 title（简短提醒标题，例如 "阿比盖尔生日送礼物"）。不要只填在 source_utterance 里，也不要给未用字段填 0 或 "null"。',
      )
    }
    if (!args.trigger_type) {
      throw new DomainError('invalid_input', '创建提醒必须传入 title 和 trigger_type。')
    }
    const scope = args.scope
      || (args.trigger_type === 'wall_time' ? (args.save_profile_id ? 'save' : 'global') : 'save')
    if (args.trigger_type !== 'wall_time' && scope !== 'save') {
      throw new DomainError('invalid_input', '游戏内日期、时刻或金币提醒的 scope 必须为 "save"。')
    }
    const { saveId, epoch } = this._resolveSaveScope(scope, args.save_profile_id || null)
    const clock = await this._currentClock(saveId, epoch)
    const tz = this.configManager.get().timezone
    const { trigger, expires } = buildNormalizedReminderSchedule(args, { timeZone: tz, now: this.now(), clock })
    const saved = this.store.createPlan({
      kind: 'reminder',
      scope,
      saveProfileId: saveId,
      title: args.title,
      trigger,
      expires,
      goalId: args.goal_id || null,
      gameClock: clock,
      loadEpoch: epoch,
      sourceUtterance: args.source_utterance || null,
      now: this.now(),
    })
    return { status: 'ok', reminder: saved }
  }

  async handleUpdateReminder(args) {
    if (!args.reminder_id || !args.op) {
      throw new DomainError('invalid_input', '请提供 reminder_id 和 op。')
    }
    const { saveId, epoch } = this._resolveSaveScope(null, null)
    const current = this.store.getPlan(args.reminder_id, saveId)
    if (current.kind !== 'reminder') {
      throw new DomainError('invalid_input', '指定的计划不是提醒。')
    }
    const clock = await this._currentClock(current.save_profile_id || saveId, epoch)
    let trigger
    let expires
    if (args.op === 'reschedule') {
      if (!args.trigger_type) {
        throw new DomainError('clarification_required', '改期需要提供新的 trigger_type 与时间参数。')
      }
      const tz = this.configManager.get().timezone
      const sched = buildNormalizedReminderSchedule(args, { timeZone: tz, now: this.now(), clock })
      trigger = sched.trigger
      expires = sched.expires
    }
    const saved = this.store.updatePlan(args.reminder_id, saveId, {
      op: args.op,
      title: args.title,
      trigger,
      expires,
      gameClock: clock,
      loadEpoch: epoch,
      sourceUtterance: args.source_utterance || null,
      now: this.now(),
    })
    return { status: 'ok', reminder: saved }
  }

  async handleSetPreference(args) {
    const op = args.op || 'set'
    const key = args.key
    if (!key || !(key in STANDARD_PREFERENCE_SCOPES)) {
      throw new DomainError('invalid_input', `不支持的偏好 key：${key}`)
    }
    const realKey = key === 'custom' ? args.custom_key : key
    if (!realKey) {
      throw new DomainError('invalid_input', '当 key="custom" 时必须填写 custom_key。')
    }
    const enforced = STANDARD_PREFERENCE_SCOPES[key]
    const scope = args.scope || enforced || 'global'
    if (enforced && scope !== enforced) {
      throw new DomainError('invalid_input', `偏好 ${key} 的作用域必须为 ${enforced}。`)
    }
    const { saveId } = this._resolveSaveScope(scope, args.save_profile_id || null)
    if (op === 'revoke') {
      const revoked = this.store.revokePreference({ key: realKey, scope, saveProfileId: saveId, now: this.now() })
      if (!revoked) return { status: 'not_found', message: `未找到生效中的偏好 ${realKey}。` }
      return { status: 'ok', preference: revoked }
    }
    if (args.value == null) {
      throw new DomainError('clarification_required', '设置偏好时必须提供 value。')
    }
    const saved = this.store.setPreference({ key: realKey, value: args.value, scope, saveProfileId: saveId, now: this.now() })
    return { status: 'ok', preference: saved }
  }

  historySearch(query, { limit = 8, saveProfileId = null } = {}) {
    const { ident, profile } = this._activeIdentity()
    const targetSave = saveProfileId || (profile && ident.status === 'loaded' ? profile.id : null)
    return this.store.historySearch(targetSave, query, limit)
  }

  listScreenshots({ limit = 8, saveProfileId = null } = {}) {
    const { ident, profile } = this._activeIdentity()
    const targetSave = saveProfileId || (profile && ident.status === 'loaded' ? profile.id : null)
    return this.store.listScreenshots(targetSave, Math.max(1, Math.min(20, Number(limit) || 8)))
  }

  async getScreenshot({ target = 'current', saveProfileId = null } = {}) {
    const { ident, profile } = this._activeIdentity()
    const targetSave = saveProfileId || (profile && ident.status === 'loaded' ? profile.id : null)
    if (target === 'current') {
      if (ident.status !== 'loaded' || !profile) {
        throw new DomainError('unavailable', '当前未进入游戏存档，无法获取实时画面截图。')
      }
      const maxWidth = this.configManager.get().vision?.screenshotMaxWidth || 1280

      // Preferred path (Mod v1.2.0+): single on-demand GPU-downscaled frame via `capture_screenshot%<maxWidth>`
      if (typeof this.game.captureScreenshot === 'function') {
        const directShot = await this.game.captureScreenshot({ maxWidth })
        if (directShot) {
          let loc = this._lastObs?.data?.location || null
          let clock = this._lastObs?.data?.game_clock || null
          const isStale = !this._lastObs || (this.now().getTime() - this._lastQuickObsAt > 15000)
          if (isStale && typeof this.game.observe === 'function') {
            try {
              const metaObs = await this.game.observe(['location', 'game_clock'])
              if (metaObs?.data) {
                loc = metaObs.data.location || loc
                clock = metaObs.data.game_clock || clock
              }
            } catch {
              // keep cached metadata if lightweight observe times out
            }
          }
          const ext = directShot.format === 'jpg' ? 'jpg' : 'png'
          return {
            status: 'ok',
            source: 'live',
            capture_mode: 'mod_on_demand',
            width: directShot.width,
            height: directShot.height,
            location: loc,
            game_clock_text: formatClock(clock),
            pngBuffer: directShot.png,
            mediaType: directShot.mediaType || 'image/png',
            name: `stardew-live-${Date.now()}.${ext}`,
          }
        }
      }

      // Legacy fallback: StarDojo v1.0/v1.1 embedded RGBA inside `observe_v2%3`
      const { observation, screenshot, screenshotDiag } = await this.game.observeWithScreenshot(['location', 'game_clock'], { background: false, includeScreenshot: true })
      if (!screenshot) {
        const diag = screenshotDiag
          ? `（hasField=${screenshotDiag.has_field}, base64Len=${screenshotDiag.encoded_len}, viewport=${JSON.stringify(screenshotDiag.viewport_size)}）`
          : ''
        throw new DomainError('unavailable', `当前 StarDojo 观察帧未包含可用截图数据${diag}。`)
      }
      if (screenshot.allZero) {
        throw new DomainError(
          'unavailable',
          '当前 StarDojo 返回了全黑空画面（常见原因：星露谷游戏内缩放比例不是 100%，导致原版 StarDojo 截屏缓冲区尺寸不匹配）。可在游戏设置中将缩放调回 100% 后重试。',
        )
      }
      return {
        status: 'ok',
        source: 'live',
        capture_mode: 'legacy_observe',
        width: screenshot.width,
        height: screenshot.height,
        location: observation.data.location || null,
        game_clock_text: formatClock(observation.data.game_clock),
        pngBuffer: screenshot.png,
        mediaType: 'image/png',
        name: `stardew-live-${Date.now()}.png`,
      }
    }
    const row = this.store.getScreenshotFrame(target, targetSave)
    if (!row) {
      throw new DomainError('not_found', `未找到截图记录 ${target}，请先用 stardew_list_screenshots 查询可用 ID。`)
    }
    if (!fs.existsSync(row.file_path)) {
      throw new DomainError('not_found', '该截图文件已过期或被清理。')
    }
    const pngBuffer = fs.readFileSync(row.file_path)
    return {
      status: 'ok',
      source: 'cached',
      screenshot_id: row.id,
      width: row.width,
      height: row.height,
      location: row.location || null,
      game_clock_text: formatDateIndex(row.game_date_index, row.game_time_hhmm),
      file_path: row.file_path,
      pngBuffer,
      mediaType: row.file_path.endsWith('.jpg') || row.file_path.endsWith('.jpeg') ? 'image/jpeg' : 'image/png',
      name: path.basename(row.file_path),
    }
  }

  /**
   * Receiver for real-time push events from StarDojo Mod v1.2.0+ (`POST /api/game-event`).
   * Directly ingests the lightweight snapshot (save_folder, time_hhmm, location, money, health, stamina, weather, menu_type)
   * without triggering an extra TCP round-trip, enabling true zero-poll low-stutter companion play!
   */
  handleGameEventPush(payload = {}) {
    const kind = String(payload?.event || payload?.type || 'unknown').trim().slice(0, 64)
    const now = this.now()
    this.lastGamePushEvent = {
      event: kind,
      location: payload?.location || null,
      time_hhmm: Number.isInteger(payload?.time_hhmm) ? payload.time_hhmm : null,
      received_at: isoNow(now),
    }

    if (kind === 'returned_to_title') {
      if (typeof this.game.updateModIdentity === 'function') {
        this.game.updateModIdentity({ status: 'title' })
      }
      this._activeEpoch = null
      this._lastObs = null
      this._reconcileReminders(null, null, null)
      void this.flushPendingEvents()
      return { ok: true, accepted: true, mode: 'direct_title', event: this.lastGamePushEvent }
    }

    const saveFolder = typeof payload?.save_folder === 'string' && payload.save_folder.trim()
      ? payload.save_folder.trim()
      : null
    const hasInlineClock = Number.isInteger(payload?.year) && typeof payload?.season === 'string'
      && Number.isInteger(payload?.day) && Number.isInteger(payload?.time_hhmm)

    if (saveFolder && hasInlineClock) {
      if (typeof this.game.updateModIdentity === 'function') {
        this.game.updateModIdentity({
          status: 'loaded',
          directoryName: saveFolder,
          bumpEpoch: kind === 'save_loaded',
        })
      }
      const ident = this.game.identity()
      const profile = this.store.registerSave(saveFolder, { now })
      const saveId = profile.id
      const epoch = ident.generation
      const prevObs = (this._activeSaveId === saveId && this._activeEpoch === epoch) ? this._lastObs : null

      const clock = {
        year: payload.year,
        season: payload.season,
        day: payload.day,
        time_hhmm: payload.time_hhmm,
      }
      const data = {
        ...(prevObs?.data || {}),
        game_clock: clock,
      }
      if (typeof payload.location === 'string' && payload.location.trim()) data.location = payload.location.trim()
      if (Number.isInteger(payload.money) && payload.money >= 0) data.balance = payload.money
      if (Number.isFinite(payload.health) && payload.health >= 0) data.health = Math.round(payload.health)
      if (Number.isFinite(payload.max_health) && payload.max_health > 0) data.max_health = Math.round(payload.max_health)
      if (Number.isFinite(payload.stamina) && payload.stamina >= 0) data.energy = Math.round(payload.stamina)
      if (Number.isFinite(payload.max_stamina) && payload.max_stamina > 0) data.max_energy = Math.round(payload.max_stamina)
      if (typeof payload.weather === 'string' && payload.weather.trim()) data.weather = payload.weather.trim()
      if (typeof payload.menu_type === 'string') {
        data.shop = {
          ...(data.shop || { items: [] }),
          location: data.location || null,
          is_open: payload.menu_type === 'ShopMenu',
        }
      }

      const obs = {
        identity: ident,
        observed_at: isoNow(now),
        data,
        missing: [],
      }

      if (this._activeSaveId && this._activeSaveId !== saveId) {
        this._enqueueEvent({
          kind: 'save_changed',
          mode: 'inject',
          text: `[系统状态切换] 玩家已切换到存档 ${profile.player_name || profile.directory_name}（id=${saveId}），后续请使用新存档上下文。`,
          saveId,
          epoch,
        })
        this._lastScreenshotHash = null
      }

      const cursorRes = this.store.updateSaveCursor(saveId, epoch, clock, {
        balance: data.balance ?? null,
        location: data.location ?? null,
        observedAt: obs.observed_at,
        now,
      })
      if (cursorRes.rollbackDetected) {
        const rollback = this.store.rollbackSaveTimeline(saveId, epoch, clock, { now })
        const parts = [`[回档边界提示] 检测到玩家重新加载存档并回到 ${formatClock(clock)}，此前实时状态已作废，后续涉及实时状态必须重新调用 stardew_observe_game。`]
        if (rollback.rolled_back_reminders.length) {
          parts.push(`以下游戏内提醒已自动恢复待触发：${rollback.rolled_back_reminders.map(r => r.title).join('、')}。`)
        }
        if (rollback.recheck_goals.length) {
          parts.push(`以下目标在回档前刚标为完成，请适时向玩家确认是否恢复（确认后调 stardew_save_goal(op='confirm_rollback')）：${rollback.recheck_goals.map(g => `${g.title}(id=${g.plan_id})`).join('、')}。`)
        }
        if (rollback.date_check_reminders.length) {
          parts.push(`以下跨天新建的提醒请顺便核对触发日期：${rollback.date_check_reminders.map(r => r.title).join('、')}。`)
        }
        this._enqueueEvent({
          kind: 'rollback',
          mode: (rollback.recheck_goals.length || rollback.date_check_reminders.length) ? 'followup' : 'inject',
          text: parts.join(' '),
          saveId,
          epoch,
        })
      }

      this._activeSaveId = saveId
      this._activeEpoch = epoch
      this._lastObs = obs
      this._lastQuickObsAt = now.getTime()
      this._lastClockBySave.set(saveId, { epoch, clock })

      this._reconcileReminders(saveId, epoch, obs)
      void this._evaluateProactive(saveId, epoch, prevObs, obs, { pushEventKind: kind })
        .then(() => this.flushPendingEvents())
        .catch(() => undefined)

      // Only pull full TCP state if ShopMenu just opened (to read stock & real prices)
      if (kind === 'menu_changed' && payload.menu_type === 'ShopMenu' && !this._pushPollTimer) {
        this._pushPollTimer = setTimeout(() => {
          this._pushPollTimer = null
          void this.pollOnce().catch(() => undefined)
        }, 250)
      }
      // Auto-sync 8766 Mod config once the game comes online and starts pushing
      if (!this._modConfigSynced) {
        void this.syncModConfig({ silent: true }).catch(() => undefined)
      }
      return { ok: true, accepted: true, mode: 'direct_snapshot', event: this.lastGamePushEvent }
    }

    // Legacy minimal push fallback: debounce into pollOnce()
    if (!this._pushPollTimer) {
      this._pushPollTimer = setTimeout(() => {
        this._pushPollTimer = null
        void this.pollOnce().catch(() => undefined)
      }, 250)
    }
    return { ok: true, accepted: true, mode: 'poll_fallback', event: this.lastGamePushEvent }
  }

  // ---- Background observer loop: reminders, SL rollback, screenshots, proactive ----

  _isReminderExpired(plan, obs, now) {
    const exp = plan.expires
    if (exp?.expires_at_utc && now.getTime() >= Date.parse(exp.expires_at_utc)) return true
    const clock = obs?.data?.game_clock
    if (!clock) return false
    const curIdx = dateIndex(clock)
    if (curIdx === null) return false
    const trig = plan.trigger
    if ((trig?.kind === 'game_day' || trig?.kind === 'game_at') && curIdx > dateIndex(trig)) return true
    if (exp?.game_day && curIdx > dateIndex(exp.game_day)) return true
    return false
  }

  _isReminderDue(plan, obs, now) {
    const trig = plan.trigger
    if (!trig) return false
    if (trig.kind === 'wall_at') {
      return now.getTime() >= Date.parse(trig.due_at_utc)
    }
    if (!obs?.data) return false
    if (trig.kind === 'money_ge') {
      return Number.isInteger(obs.data.balance) && obs.data.balance >= trig.min_gold
    }
    const clock = obs.data.game_clock
    if (!clock) return false
    const curIdx = dateIndex(clock)
    const targetIdx = dateIndex(trig)
    if (curIdx === null || targetIdx === null) return false
    if (trig.kind === 'game_day') return curIdx === targetIdx
    if (trig.kind === 'game_at') {
      return curIdx === targetIdx && Number.isInteger(clock.time_hhmm) && clock.time_hhmm >= trig.time_hhmm
    }
    return false
  }

  _enqueueEvent(ev) {
    this._eventSeq += 1
    const item = { seq: this._eventSeq, created_at: isoNow(this.now()), ...ev }
    this._pendingEvents.push(item)
    if (this._pendingEvents.length > 100) {
      this._pendingEvents = this._pendingEvents.slice(-100)
    }
    return item
  }

  _reconcileReminders(saveId, epoch, obs) {
    const now = this.now()
    for (const plan of this.store.pendingReminders()) {
      const isWall = plan.trigger?.kind === 'wall_at'
      const curObs = plan.save_profile_id && plan.save_profile_id === saveId ? obs : null
      if (this._isReminderExpired(plan, curObs, now)) {
        this.store.updatePlan(plan.id, plan.save_profile_id, {
          op: 'expire', gameClock: curObs?.data?.game_clock || null, loadEpoch: epoch, now,
        })
        continue
      }
      if (plan.state !== 'pending') continue
      if (!isWall && (!plan.save_profile_id || plan.save_profile_id !== saveId)) continue
      if (!this._isReminderDue(plan, curObs, now)) continue
      const notice = this.store.queueNotice({
        kind: 'reminder',
        dedupeKey: `reminder/${plan.id}`,
        text: `提醒：${plan.title}`,
        saveProfileId: plan.save_profile_id,
        epoch: isWall ? null : epoch,
        planId: plan.id,
        planVersion: plan.version,
        evidence: { trigger: plan.trigger },
        validUntil: plan.expires?.expires_at_utc || null,
        now,
      })
      if (notice.state === 'queued' && !this._pendingEvents.some(e => e.noticeId === notice.id)) {
        this._enqueueEvent({
          kind: 'reminder',
          mode: 'followup',
          text: `[应用到期提醒] 请用简短自然的中文向玩家转达这条到期的提醒：${plan.title}`,
          saveId: plan.save_profile_id,
          epoch: isWall ? null : epoch,
          noticeId: notice.id,
          gameClock: curObs?.data?.game_clock || null,
        })
      }
    }
  }

  _maybeStoreScreenshot(saveId, epoch, obs, screenshot, prevObs) {
    const cfg = this.configManager.get()
    if (!cfg.game.saveScreenshots || !this.screenshotDir || !screenshot) return
    const nowMs = this.now().getTime()
    const locChanged = prevObs && prevObs.data.location !== obs.data.location
    const shopChanged = prevObs && prevObs.data.shop?.is_open !== obs.data.shop?.is_open
    const minIntervalMs = (locChanged || shopChanged) ? 5000 : 30000
    if (screenshot.hash === this._lastScreenshotHash && nowMs - this._lastScreenshotAtMs < 60000) return
    if (nowMs - this._lastScreenshotAtMs < minIntervalMs) return

    const filename = `${saveId.slice(0, 8)}-${nowMs}-${screenshot.hash.slice(0, 8)}.png`
    const filePath = path.join(this.screenshotDir, filename)
    fs.writeFileSync(filePath, screenshot.png)
    const { evictedPaths } = this.store.saveScreenshotFrame({
      saveProfileId: saveId,
      filePath,
      frameHash: screenshot.hash,
      byteSize: screenshot.png.length,
      width: screenshot.width,
      height: screenshot.height,
      loadEpoch: epoch,
      gameClock: obs.data.game_clock || null,
      location: obs.data.location || null,
      maxKeep: cfg.game.maxScreenshots,
      now: this.now(),
    })
    for (const evicted of evictedPaths) {
      try { fs.unlinkSync(evicted) } catch { /* ignore */ }
    }
    this._lastScreenshotHash = screenshot.hash
    this._lastScreenshotAtMs = nowMs
  }

  _detectProactiveTriggers(prevObs, curObs) {
    const triggers = []
    const cur = curObs.data
    const prev = prevObs?.data || {}
    const loc = cur.location
    if (loc && loc !== prev.location && HIGH_VALUE_LOCATIONS.has(loc)) {
      triggers.push({ kind: 'enter_location', desc: `玩家刚刚进入 ${loc}` })
    }
    if (cur.shop?.is_open && !prev.shop?.is_open) {
      triggers.push({ kind: 'shop_opened', desc: `玩家在 ${loc || '商店'} 打开了商店界面` })
    }
    const curClock = cur.game_clock
    const prevClock = prev.game_clock
    if (curClock) {
      if (prevClock && dateIndex(curClock) > dateIndex(prevClock)) {
        triggers.push({ kind: 'day_started', desc: `新的一天开始了（${formatClock(curClock)}）` })
      }
      if (curClock.time_hhmm >= 2330 && loc && loc !== 'FarmHouse') {
        triggers.push({ kind: 'late_night', desc: `已到深夜 ${formatClock(curClock)}，玩家仍在 ${loc}` })
      }
    }
    return triggers
  }

  async _evaluateProactive(saveId, epoch, prevObs, curObs, { pushEventKind = null } = {}) {
    const cfg = this.configManager.get()
    if (!cfg.proactive.enabled || this.isQuiet() || this.dshBusy || !this.judgeEvaluator) return
    const nowMs = this.now().getTime()
    if (nowMs - this._lastProactiveAtMs < cfg.proactive.cooldownSeconds * 1000) return
    if (this.store.openNotices('reminder').length > 0) return

    const clock = curObs.data.game_clock
    if (!clock) return
    const triggers = this._detectProactiveTriggers(prevObs, curObs)
    if (pushEventKind === 'low_health' && Number.isFinite(curObs.data.health) && Number.isFinite(curObs.data.max_health)) {
      triggers.unshift({
        kind: 'low_health',
        desc: `玩家当前血量偏低（${curObs.data.health}/${curObs.data.max_health}），位于 ${curObs.data.location || '未知地点'}`,
      })
    }
    const goals = this.store.searchPlans(saveId, { kind: 'goal', states: ['active'], limit: 8 }).items
    const balance = curObs.data.balance
    const prevBalance = prevObs?.data?.balance
    if (Number.isInteger(balance) && Number.isInteger(prevBalance)) {
      for (const g of goals) {
        const reserve = g.constraints?.reserve_gold
        if (Number.isInteger(reserve) && prevBalance < reserve && balance >= reserve) {
          triggers.push({ kind: 'budget_reached', desc: `金币刚攒够目标预算 ${reserve}G` })
          break
        }
      }
    }
    if (triggers.length === 0 || goals.length === 0) return

    const trigger = triggers[0]
    const plan = goals[0]
    const dedupeKey = `opportunity/${saveId}/${dateIndex(clock)}/${epoch}/${trigger.kind}/${plan.id}/${plan.version}`
    if (this._judged.has(dedupeKey) || this.store.noticeByKey(dedupeKey)) return
    this._judged.add(dedupeKey)

    const prefs = this.store.listPreferences(saveId).items
      .filter(p => p.effective && ['proactivity_level', 'reply_style'].includes(p.key))
      .map(p => ({ key: p.key, value: p.value }))

    const candidate = {
      event: trigger.desc,
      location: curObs.data.location,
      balance,
      game_clock: formatClock(clock),
      goal: { title: plan.title, constraints: plan.constraints, tags: plan.tag_codes },
      preferences: prefs,
    }
    const revision = this.proactiveRevision
    let shouldStart = false
    try {
      shouldStart = await this.judgeEvaluator(candidate, cfg.proactive.judgePrompt)
    } catch {
      return
    }
    if (!shouldStart || this.isQuiet() || this.dshBusy || revision !== this.proactiveRevision) return

    const deadline = isoNow(new Date(nowMs + Math.max(cfg.game.pollSeconds, 60) * 1000))
    const notice = this.store.queueNotice({
      kind: 'opportunity',
      dedupeKey,
      text: trigger.desc,
      saveProfileId: saveId,
      epoch,
      planId: plan.id,
      planVersion: plan.version,
      evidence: candidate,
      validUntil: deadline,
      conditions: { location: curObs.data.location },
      now: this.now(),
    })
    if (notice.state === 'queued') {
      this._lastProactiveAtMs = nowMs
      this._enqueueEvent({
        kind: 'opportunity',
        mode: 'followup',
        text: `[主动陪玩时机] ${trigger.desc}（当前金币 ${balance ?? '未知'}G，时间 ${formatClock(clock)}，关联目标：${plan.title}`
          + (plan.constraints?.reserve_gold != null ? `，留款预算 ${plan.constraints.reserve_gold}G` : '')
          + `）。请用自然、简短、口语化的中文（不超过 60 字）顺势提醒或问候玩家一句，不要编造未提供的价格。`,
        saveId,
        epoch,
        noticeId: notice.id,
        revision,
        expectedLocation: curObs.data.location || null,
        gameClock: clock,
      })
    }
  }

  async flushPendingEvents() {
    if (!this.deliverEvent || this._pendingEvents.length === 0) return 0
    let delivered = 0
    const remaining = []
    for (const ev of this._pendingEvents) {
      if (ev.mode === 'followup') {
        if (this.dshBusy || this.now().getTime() - this.lastUserActivityMs < USER_QUIET_MS) {
          remaining.push(ev)
          continue
        }
        if (ev.kind === 'opportunity') {
          if (this.isQuiet() || ev.revision !== this.proactiveRevision) {
            if (ev.noticeId) this.store.revokeNotice(ev.noticeId, { now: this.now() })
            continue
          }
          const ident = this.game.identity()
          if (ident.status !== 'loaded' || String(ident.generation) !== String(ev.epoch)) {
            if (ev.noticeId) this.store.revokeNotice(ev.noticeId, { now: this.now() })
            continue
          }
        }
      }
      const ok = await this.deliverEvent(ev)
      if (ok) {
        if (ev.noticeId) {
          this.store.ackNotice(ev.noticeId, {
            gameClock: ev.gameClock || null,
            loadEpoch: ev.epoch || null,
            now: this.now(),
          })
        }
        delivered += 1
      } else {
        remaining.push(ev)
      }
    }
    this._pendingEvents = remaining
    return delivered
  }

  /** Check wall-clock reminders & flush events without touching StarDojo TCP (zero game stutter when pollSeconds=0). */
  async pollWallRemindersOnly() {
    const ident = this.game.identity()
    const profile = ident.directory_name ? this.store.registerSave(ident.directory_name, { now: this.now() }) : null
    this._reconcileReminders(profile?.id || null, ident.generation ?? null, null)
    await this.flushPendingEvents()
    return { status: 'wall_only', save_id: profile?.id || null }
  }

  async pollOnce() {
    const ident = this.game.identity()
    const profile = ident.directory_name ? this.store.registerSave(ident.directory_name, { now: this.now() }) : null
    const saveId = profile?.id || null

    if (ident.status !== 'loaded' || !saveId) {
      this._reconcileReminders(null, null, null)
      if (this._activeEpoch !== null && ident.status === 'title') {
        this._activeEpoch = null
        this._lastObs = null
      }
      await this.flushPendingEvents()
      return { status: ident.status, save_id: null, rollback: null }
    }

    const wantShot = Boolean(this.configManager.get().game.saveScreenshots)
    let observed
    try {
      observed = await this.game.observeWithScreenshot(
        ['location', 'game_clock', 'weather', 'balance', 'energy', 'health', 'shop'],
        { background: true, includeScreenshot: wantShot },
      )
    } catch (err) {
      this._reconcileReminders(null, null, null)
      await this.flushPendingEvents()
      return { status: 'unavailable', reason: err?.code || 'unavailable', save_id: saveId, rollback: null }
    }

    const { observation: obs, screenshot, playerName } = observed
    const clock = obs.data.game_clock || null
    const epoch = obs.identity.generation
    const prevObs = (this._activeSaveId === saveId && this._activeEpoch === epoch) ? this._lastObs : null

    if (this._activeSaveId && this._activeSaveId !== saveId) {
      this._enqueueEvent({
        kind: 'save_changed',
        mode: 'inject',
        text: `[系统状态切换] 玩家已切换到存档 ${playerName || profile.directory_name}（id=${saveId}），后续请使用新存档上下文。`,
        saveId,
        epoch,
      })
      this._lastScreenshotHash = null
    }

    const cursorRes = this.store.updateSaveCursor(saveId, epoch, clock, {
      playerName,
      balance: obs.data.balance ?? null,
      location: obs.data.location ?? null,
      observedAt: obs.observed_at,
      now: this.now(),
    })

    let rollback = null
    if (cursorRes.rollbackDetected && clock) {
      rollback = this.store.rollbackSaveTimeline(saveId, epoch, clock, { now: this.now() })
      const parts = [`[回档边界提示] 检测到玩家重新加载存档并回到 ${formatClock(clock)}，此前实时状态已作废，后续涉及实时状态必须重新调用 stardew_observe_game。`]
      if (rollback.rolled_back_reminders.length) {
        parts.push(`以下游戏内提醒已自动恢复待触发：${rollback.rolled_back_reminders.map(r => r.title).join('、')}。`)
      }
      if (rollback.recheck_goals.length) {
        parts.push(`以下目标在回档前刚标为完成，请适时向玩家确认是否恢复（确认后调 stardew_save_goal(op='confirm_rollback')）：${rollback.recheck_goals.map(g => `${g.title}(id=${g.plan_id})`).join('、')}。`)
      }
      if (rollback.date_check_reminders.length) {
        parts.push(`以下跨天新建的提醒请顺便核对触发日期：${rollback.date_check_reminders.map(r => r.title).join('、')}。`)
      }
      this._enqueueEvent({
        kind: 'rollback',
        mode: (rollback.recheck_goals.length || rollback.date_check_reminders.length) ? 'followup' : 'inject',
        text: parts.join(' '),
        saveId,
        epoch,
      })
    }

    this._activeSaveId = saveId
    this._activeEpoch = epoch
    this._lastObs = obs
    this._lastQuickObsAt = this.now().getTime()
    if (clock) {
      this._lastClockBySave.set(saveId, { epoch, clock })
    }

    this._maybeStoreScreenshot(saveId, epoch, obs, screenshot, prevObs)
    this._reconcileReminders(saveId, epoch, obs)
    await this._evaluateProactive(saveId, epoch, prevObs, obs)
    await this.flushPendingEvents()

    return { status: 'ok', save_id: saveId, rollback }
  }

  async statusSnapshot() {
    const reachable = await this.game.reachable()
    const brief = this.getBrief(null)
    return {
      ok: true,
      game_reachable: reachable,
      game_status: brief.game_status,
      quiet: this.isQuiet(),
      quiet_until: this.quietUntil ? isoNow(this.quietUntil) : null,
      dsh_busy: this.dshBusy,
      active_session_id: this.activeSessionId,
      last_observed_model: this.lastObservedModel,
      last_game_push_event: this.lastGamePushEvent,
      mod_capabilities: this.game.modCapabilities || null,
      last_mod_sync: this.lastModSync,
      voice: this.voiceController ? this.voiceController.status() : null,
      memory_extracted_count: this.memoryExtractor ? this.memoryExtractor.extractedCount : 0,
      data_dir: this.configManager.dataDir,
      config_path: this.configManager.configPath,
      config: this.configManager.get(),
      saves: this.listSaves().items,
      brief,
    }
  }
}
