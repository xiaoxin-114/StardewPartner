import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { StardewRuntime } from '../src/companion-loop.mjs'
import { ConfigManager } from '../src/config.mjs'
import { SmapiIdentity, extractScreenshotPng } from '../src/game-source.mjs'
import { apply as applyPlugin } from '../src/index.mjs'
import { apply as applyPresetPlugin } from '../src/preset.mjs'
import { getActiveRuntime } from '../src/runtime-registry.mjs'
import { startStatusPanel } from '../src/status-panel.mjs'
import { Store } from '../src/store.mjs'
import { createStardewTools } from '../src/tools.mjs'
import { WikiSource } from '../src/wiki-source.mjs'

function makeTempDir(prefix = 'stardew-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

class FakeGame {
  constructor({ ident, clock, balance = 752, location = 'Farm', shopOpen = false, playerName = '小星' } = {}) {
    this._identity = ident || { status: 'loaded', directory_name: 'Farm_123', epoch: 1, generation: 'ep-1' }
    this.clock = clock || { year: 1, season: 'spring', day: 12, time_hhmm: 600 }
    this.balance = balance
    this.location = location
    this.shopOpen = shopOpen
    this.playerName = playerName
    this.pixel = Buffer.from([0x20, 0x80, 0x40, 0xff])
  }

  reconfigure() {}

  identity() {
    return { ...this._identity }
  }

  async reachable() {
    return this._identity.status !== 'unknown'
  }

  async observe(fields) {
    const data = {}
    if (fields.includes('balance')) data.balance = this.balance
    if (fields.includes('location')) data.location = this.location
    if (fields.includes('game_clock')) data.game_clock = { ...this.clock }
    if (fields.includes('shop')) data.shop = { location: this.location, is_open: this.shopOpen, items: [] }
    if (fields.includes('inventory')) data.inventory = []
    return { identity: this.identity(), observed_at: '2026-12-09T08:00:00Z', data, missing: [] }
  }

  async observeWithScreenshot(fields, { downsample = 2 } = {}) {
    const observation = await this.observe(fields)
    const rawRgba = Buffer.concat(Array.from({ length: 1280 * 720 }, () => this.pixel))
    const screenshot = extractScreenshotPng({
      ScreenShot: rawRgba.toString('base64'),
      MetaData: { ScreenWidth: 1280, ScreenHeight: 720 },
    }, { downsample })
    return { observation, screenshot, playerName: this.playerName }
  }
}

class FakeWiki {
  async search(query) {
    return { query, items: [{ title: '阿比盖尔', page_ref: 'https://zh.stardewvalleywiki.com/阿比盖尔' }], cached: false }
  }

  async readPage(pageRef) {
    return { title: '阿比盖尔', url: pageRef, text: '生日在秋季 13 日，最爱紫水晶与南瓜。', cached: false }
  }
}

test('ConfigManager initializes, hot-reloads, and validates temperature & dual voice triggers', () => {
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    assert.equal(fs.existsSync(cm.configPath), true)
    assert.equal(cm.get().chat.temperature, 0.7)
    assert.equal(cm.get().voice.wakeWord.enabled, true)
    assert.equal(cm.get().voice.pushToTalk.enabled, true)

    // Update temperature and disable one voice trigger mode while keeping the other
    const updated = cm.update({
      chat: { temperature: 1.15, maxTokens: 512 },
      voice: { enabled: true, wakeWord: { enabled: false }, pushToTalk: { enabled: true } },
    })
    assert.equal(updated.chat.temperature, 1.15)
    assert.equal(updated.chat.maxTokens, 512)
    assert.equal(updated.voice.wakeWord.enabled, false)
    assert.equal(updated.voice.pushToTalk.enabled, true)

    // Reject disabling both voice triggers when voice is enabled
    assert.throws(() => {
      cm.update({
        voice: { enabled: true, wakeWord: { enabled: false }, pushToTalk: { enabled: false } },
      })
    }, /至少需要保留一种触发方式/)

    // Reject invalid temperature out of range
    assert.throws(() => {
      cm.update({ chat: { temperature: 2.5 } })
    }, /0 到 2/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Store migrates v3 schema cleanly and compresses screenshots with ring eviction', () => {
  const dir = makeTempDir()
  try {
    const dbPath = path.join(dir, 'legacy.sqlite3')
    const rawDb = new DatabaseSync(dbPath)
    rawDb.exec(`
      CREATE TABLE save_profiles (
        id TEXT PRIMARY KEY, directory_name TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL, source TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE plans (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
        save_profile_id TEXT, scope_key TEXT NOT NULL, title TEXT NOT NULL,
        original_text TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL,
        source TEXT NOT NULL, source_message_id TEXT, evidence_quote TEXT,
        constraints_value TEXT, trigger TEXT, expires TEXT, due_at_utc TEXT,
        goal_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO save_profiles VALUES ('s1', 'Farm_1', 'Farm_1', 'smapi', '2026-01-01T00:00:00Z');
      PRAGMA user_version = 3;
    `)
    rawDb.close()

    const store = new Store(dbPath)
    const cols = new Set(store.db.prepare('PRAGMA table_info(save_profiles)').all().map(r => r.name))
    assert.ok(cols.has('last_epoch'))
    assert.ok(cols.has('last_game_date_index'))
    assert.ok(cols.has('player_name'))
    assert.equal(store.listSaves().items[0].id, 's1')

    // PNG compression & ring buffer eviction
    const rawRgba = Buffer.concat(Array.from({ length: 1280 * 720 }, () => Buffer.from([0x10, 0x20, 0x30, 0xff])))
    const shot = extractScreenshotPng({ ScreenShot: rawRgba.toString('base64') }, { downsample: 2 })
    assert.ok(shot)
    assert.equal(shot.width, 640)
    assert.equal(shot.height, 360)
    assert.ok(shot.png.length < 50_000)

    const files = []
    for (let i = 0; i < 5; i++) {
      const p = path.join(dir, `f${i}.png`)
      fs.writeFileSync(p, shot.png)
      files.push(p)
      const { evictedPaths } = store.saveScreenshotFrame({
        saveProfileId: 's1',
        filePath: p,
        frameHash: `h-${i}`,
        byteSize: shot.png.length,
        width: shot.width,
        height: shot.height,
        loadEpoch: '1',
        gameClock: { year: 1, season: 'spring', day: 12, time_hhmm: 600 + i * 10 },
        location: 'Farm',
        maxKeep: 3,
      })
      for (const ev of evictedPaths) fs.rmSync(ev, { force: true })
    }
    assert.equal(store.listScreenshots('s1', 10).items.length, 3)
    assert.equal(fs.existsSync(files[0]), false)
    assert.equal(fs.existsSync(files[4]), true)
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Native DSH tools retain title in JSON schema and tolerate cross-model placeholders', async () => {
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    const store = new Store(':memory:')
    const game = new FakeGame()
    const runtime = new StardewRuntime({ configManager: cm, store, game, wiki: new FakeWiki() })
    const tools = Object.fromEntries(createStardewTools(runtime).map(t => [t.name, t]))

    // Verify title property is NEVER stripped from tool schemas, and only DSH-supported JSON Schema keywords are used!
    const ALLOWED_SCHEMA_KEYS = new Set([
      'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
      'description', 'title', 'default',
    ])
    const checkSchemaSubset = (node, label) => {
      if (!node || typeof node !== 'object') return
      for (const [k, v] of Object.entries(node)) {
        assert.ok(ALLOWED_SCHEMA_KEYS.has(k), `${label}: unsupported JSON schema keyword "${k}"`)
        if (k === 'properties' && v && typeof v === 'object') {
          for (const [prop, sub] of Object.entries(v)) checkSchemaSubset(sub, `${label}.${prop}`)
        } else if (k === 'items') {
          checkSchemaSubset(v, `${label}[]`)
        }
      }
    }
    for (const tool of Object.values(tools)) {
      checkSchemaSubset(tool.parameters, tool.name)
      checkSchemaSubset(tool.output.schema, `${tool.name}.output`)
    }
    assert.ok(tools.stardew_save_goal.parameters.properties.title)
    assert.equal(tools.stardew_save_goal.parameters.properties.title.type, 'string')
    assert.ok(tools.stardew_create_reminder.parameters.properties.title)
    assert.equal(tools.stardew_create_reminder.parameters.properties.title.type, 'string')
    assert.ok(tools.stardew_update_reminder.parameters.properties.title)

    // Exact GLM-style call with placeholder relative_days=0, target_gold=0, wall_time_iso="null", game_hhmm="09:00"
    const remRes = JSON.parse(await tools.stardew_create_reminder.execute({
      title: '阿比盖尔生日送礼物',
      scope: 'save',
      trigger_type: 'game_day',
      season: 'fall',
      day: 13,
      year: 1,
      game_hhmm: '09:00',
      target_gold: 0,
      relative_days: 0,
      wall_time_iso: 'null',
      source_utterance: '下次阿比盖尔生日啥时候，记得提醒我送礼物呀',
    }))
    assert.equal(remRes.status, 'ok')
    assert.deepEqual(remRes.reminder.trigger, {
      kind: 'game_at', year: 1, season: 'fall', day: 13, time_hhmm: 900,
    })

    // Fabricated goal_id yields clear actionable error
    const badGoal = JSON.parse(await tools.stardew_create_reminder.execute({
      title: '阿比盖尔生日送礼物',
      scope: 'save',
      trigger_type: 'game_day',
      season: 'fall',
      day: 13,
      year: 1,
      goal_id: 'abigail-birthday-gift',
    }))
    assert.equal(badGoal.status, 'error')
    assert.equal(badGoal.code, 'not_found')
    assert.match(badGoal.message, /goal_id/)

    // Missing title yields clear error
    const missingTitle = JSON.parse(await tools.stardew_save_goal.execute({
      op: 'create',
      scope: 'save',
      tags: ['social'],
      source_utterance: '我想和阿比盖尔结婚',
    }))
    assert.equal(missingTitle.status, 'error')
    assert.match(missingTitle.message, /title/)

    // Valid goal creation succeeds
    const okGoal = JSON.parse(await tools.stardew_save_goal.execute({
      op: 'create',
      scope: 'save',
      title: '和阿比盖尔结婚',
      tags: ['social'],
    }))
    assert.equal(okGoal.status, 'ok')
    assert.equal(okGoal.goal.title, '和阿比盖尔结婚')

    // Preference scope enforcement
    const badPref = JSON.parse(await tools.stardew_set_preference.execute({
      key: 'proactivity_level',
      value: 'low',
      scope: 'save',
    }))
    assert.equal(badPref.status, 'error')

    runtime.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('SL timeline rollback restores game reminders, flags completed goals, and preserves wall reminders', async () => {
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    const store = new Store(':memory:')
    const now = new Date('2026-12-09T12:00:00Z')
    const game = new FakeGame({
      ident: { status: 'loaded', directory_name: 'Farm_123', epoch: 1, generation: 'ep-1' },
      clock: { year: 1, season: 'spring', day: 12, time_hhmm: 600 },
    })
    const delivered = []
    const runtime = new StardewRuntime({
      configManager: cm,
      store,
      game,
      wiki: new FakeWiki(),
      now: () => now,
      deliverEvent: async (ev) => {
        delivered.push(ev)
        return true
      },
    })

    const rem = await runtime.handleCreateReminder({
      title: '春12上午买草莓', scope: 'save', trigger_type: 'game_time', relative_days: 0, game_hhmm: '09:00',
    })
    const wall = await runtime.handleCreateReminder({
      title: '现实休息', scope: 'global', trigger_type: 'wall_time',
      wall_time_iso: new Date(now.getTime() + 2 * 3600 * 1000).toISOString(),
    })
    const goal = await runtime.handleSaveGoal({
      op: 'create', scope: 'save', title: '建造鸡舍', reserve_gold: 4000,
    })

    // Poll at Spring 12 06:00 -> baseline recorded, 09:00 reminder still pending
    await runtime.pollOnce()
    const saveId = store.listSaves().items[0].id
    assert.equal(store.getPlan(rem.reminder.id, saveId).state, 'pending')

    // At Spring 12 10:00 -> reminder delivered; player marks goal completed at 11:00
    game.clock = { year: 1, season: 'spring', day: 12, time_hhmm: 1000 }
    await runtime.pollOnce()
    assert.ok(delivered.some(ev => ev.kind === 'reminder'))
    assert.equal(store.getPlan(rem.reminder.id, saveId).state, 'delivered')

    game.clock = { year: 1, season: 'spring', day: 12, time_hhmm: 1100 }
    await runtime.pollOnce()
    await runtime.handleSaveGoal({ op: 'complete', goal_id: goal.goal.id })
    assert.equal(store.getPlan(goal.goal.id, saveId).state, 'completed')

    // Player SL reloads back to Spring 12 06:00 on ep-2
    game._identity = { status: 'loaded', directory_name: 'Farm_123', epoch: 2, generation: 'ep-2' }
    game.clock = { year: 1, season: 'spring', day: 12, time_hhmm: 600 }
    const pollRes = await runtime.pollOnce()
    assert.ok(pollRes.rollback)
    assert.equal(pollRes.rollback.rolled_back_reminders.length, 1)
    assert.equal(store.getPlan(rem.reminder.id, saveId).state, 'pending')
    const goalAfter = store.getPlan(goal.goal.id, saveId)
    assert.equal(goalAfter.state, 'completed')
    assert.equal(goalAfter.needs_recheck, true)
    assert.equal(store.getPlan(wall.reminder.id, saveId).state, 'pending')

    // Confirm restore
    const restored = await runtime.handleSaveGoal({
      op: 'confirm_rollback', goal_id: goal.goal.id, rollback_action: 'restore',
    })
    assert.equal(restored.goal.state, 'active')
    assert.equal(restored.goal.needs_recheck, false)

    // Sleep into Spring 13 on ep-3 -> no rollback
    game._identity = { status: 'loaded', directory_name: 'Farm_123', epoch: 3, generation: 'ep-3' }
    game.clock = { year: 1, season: 'spring', day: 13, time_hhmm: 600 }
    const nextPoll = await runtime.pollOnce()
    assert.equal(nextPoll.rollback, null)

    runtime.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH plugin applies live temperature via agent/request and serves status/config panel', async () => {
  const dir = makeTempDir()
  const prevAuto = process.env.STARDEW_AUTO_CREATE_SESSION
  process.env.STARDEW_AUTO_CREATE_SESSION = '0'
  try {
    const listeners = new Map()
    const registeredTools = []
    const effectTeardowns = []
    const injectedMsgs = []

    const fakeAgent = {
      id: 'session-1',
      status: 'idle',
      session: { header: { id: 'session-1', agentPreset: 'stardew-partner' } },
      inject(msg) { injectedMsgs.push({ id: 'session-1', msg }) },
      followup(msg) { injectedMsgs.push({ id: 'session-1', msg }) },
    }
    const otherAgent = {
      id: 'session-2',
      status: 'idle',
      session: { header: { id: 'session-2', agentPreset: 'standard' } },
      inject(msg) { injectedMsgs.push({ id: 'session-2', msg }) },
      followup(msg) { injectedMsgs.push({ id: 'session-2', msg }) },
    }
    // Simulates DSH Desktop blank chat created as standard, then switched to stardew-partner via dropdown!
    const switchedAgent = {
      id: 'session-3',
      status: 'idle',
      session: { header: { id: 'session-3', agentPreset: 'standard' } },
      inject(msg) { injectedMsgs.push({ id: 'session-3', msg }) },
      followup(msg) { injectedMsgs.push({ id: 'session-3', msg }) },
    }
    const presetMap = new Map([
      [fakeAgent.session, 'stardew-partner'],
      [otherAgent.session, 'standard'],
      [switchedAgent.session, 'standard'],
    ])

    const fakeCtx = {
      agents: {
        get: id => [fakeAgent, otherAgent, switchedAgent].find(a => a.id === id),
        list: () => [otherAgent, fakeAgent, switchedAgent],
        create: async () => fakeAgent,
      },
      agentPresets: {
        presetForSession: session => presetMap.get(session) ?? null,
      },
      tools: {
        register: (tool) => {
          registeredTools.push(tool)
          return () => {}
        },
      },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') effectTeardowns.push(dispose)
      },
    }

    applyPlugin(fakeCtx, {
      dataDir: dir,
      chat: { temperature: 0.35, maxTokens: 600 },
      panel: { enabled: false },
    })
    applyPresetPlugin(fakeCtx)

    // 1. All 11 core + 2 conditional vision tools registered cleanly inside preset-scoped plugin and execute against shared runtime
    assert.equal(registeredTools.length, 13)
    assert.ok(registeredTools.some(t => t.name === 'stardew_save_goal'))
    assert.ok(registeredTools.some(t => t.name === 'stardew_create_reminder'))
    assert.ok(registeredTools.some(t => t.name === 'stardew_list_screenshots'))
    assert.ok(registeredTools.some(t => t.name === 'stardew_get_screenshot'))
    const briefTool = registeredTools.find(t => t.name === 'stardew_get_brief')
    const briefOut = JSON.parse(await briefTool.execute({}))
    assert.equal(briefOut.game_status, 'unknown')

    // 2. agent/request injects configured temperature & maxTokens ONLY for stardew-partner
    const reqHandler = listeners.get('agent/request')[0]
    const seed = { provider: 'zai', model: 'glm-4.5', reasoningEffort: 'low' }
    const patched = await reqHandler({ agent: fakeAgent }, async () => seed)
    assert.equal(patched.provider, 'zai')
    assert.equal(patched.model, 'glm-4.5')
    assert.equal(patched.reasoningEffort, 'low')
    assert.equal(patched.temperature, 0.35)
    assert.equal(patched.maxTokens, 600)

    // Non-stardew preset (standard or unset) is completely untouched
    const otherRes = await reqHandler({ agent: otherAgent }, async () => seed)
    assert.equal(otherRes.temperature, undefined)
    const unsetRes = await reqHandler({ agent: { id: 's4', session: { header: {} } } }, async () => seed)
    assert.equal(unsetRes.temperature, undefined)

    // 3. Blank session switched via dropdown (agent-preset/selected) binds immediately & gets temperature + brief
    presetMap.set(switchedAgent.session, 'stardew-partner')
    listeners.get('agent-preset/selected')[0]('session-3', 'stardew-partner')
    assert.equal(getActiveRuntime().activeSessionId, 'session-3')
    assert.ok(injectedMsgs.some(m => m.id === 'session-3' && /陪玩会话初始化上下文/.test(m.msg.content[0].text)))
    const switchedPatched = await reqHandler({ agent: switchedAgent }, async () => seed)
    assert.equal(switchedPatched.temperature, 0.35)

    // Default standard agent never receives brief
    listeners.get('agent/created')[0]({ agent: otherAgent })
    assert.equal(injectedMsgs.some(m => m.id === 'session-2'), false)

    // 4. Status/config panel live hot-reload verification
    const cm = new ConfigManager({ dataDir: dir })
    const store = new Store(':memory:')
    const runtime = new StardewRuntime({ configManager: cm, store, game: new FakeGame(), wiki: new FakeWiki() })
    const panel = await startStatusPanel(runtime, { host: '127.0.0.1', port: 0 })
    try {
      const health = await (await fetch(`${panel.url}/health`)).json()
      assert.equal(health.status, 'ok')
      const html = await (await fetch(`${panel.url}/`)).text()
      assert.match(html, /星露谷陪玩助手/)

      const postRes = await fetch(`${panel.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat: { temperature: 1.2 } }),
      })
      assert.equal(postRes.status, 200)

      // Next DSH agent/request immediately picks up the new temperature=1.2!
      const patchedAfter = await reqHandler({ agent: fakeAgent }, async () => seed)
      assert.equal(patchedAfter.temperature, 1.2)
    } finally {
      await panel.close()
      runtime.dispose()
    }

    for (const dispose of effectTeardowns) dispose()
  } finally {
    if (prevAuto === undefined) delete process.env.STARDEW_AUTO_CREATE_SESSION
    else process.env.STARDEW_AUTO_CREATE_SESSION = prevAuto
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('SmapiIdentity tracks save loads and returning to title', () => {
  const dir = makeTempDir()
  try {
    const logPath = path.join(dir, 'SMAPI-latest.txt')
    fs.writeFileSync(logPath, "[10:00:00 INFO SMAPI] Context: loaded save 'StarFarm_999', starting spring 1 yr 1\n", 'utf8')
    const smapi = new SmapiIdentity(logPath)
    const id1 = smapi.read()
    assert.equal(id1.status, 'loaded')
    assert.equal(id1.directory_name, 'StarFarm_999')

    fs.appendFileSync(logPath, '[10:15:00 INFO SMAPI] Context: returning to title\n', 'utf8')
    const id2 = smapi.read()
    assert.equal(id2.status, 'title')
    assert.equal(id2.directory_name, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('WikiSource parses search and read results with cache', async () => {
  const dir = makeTempDir()
  try {
    let calls = 0
    const mockFetch = async (url) => {
      calls += 1
      const u = new URL(url)
      if (u.searchParams.get('list') === 'search') {
        return new Response(JSON.stringify({
          query: { search: [{ title: '阿比盖尔', snippet: '住在皮埃尔的杂货店' }] },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        parse: {
          title: '阿比盖尔',
          text: '<div><p>生日在秋季13日。</p><h2>礼物</h2><table><tr><th>喜好</th><th>物品</th></tr><tr><td>最爱</td><td>紫水晶</td></tr></table></div>',
        },
      }), { status: 200 })
    }
    const wiki = new WikiSource(dir, { fetchImpl: mockFetch })
    const s1 = await wiki.search('阿比盖尔')
    assert.equal(s1.items[0].title, '阿比盖尔')
    assert.equal(s1.cached, false)
    const s2 = await wiki.search('阿比盖尔')
    assert.equal(s2.cached, true)

    const p1 = await wiki.readPage(s1.items[0].page_ref, { section: '礼物' })
    assert.match(p1.text, /紫水晶/)
    assert.equal(calls, 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Full v0.2.0 SQLite DB compatibility and omitted scope inference on live user payloads', async () => {
  const dir = makeTempDir()
  try {
    const dbPath = path.join(dir, 'v020.sqlite3')
    const raw = new DatabaseSync(dbPath)
    const scopeCheck = `CHECK (
      (scope = 'save' AND save_profile_id IS NOT NULL AND scope_key = ('save/' || save_profile_id))
      OR (scope IN ('global', 'unbound') AND save_profile_id IS NULL AND scope_key = scope)
    )`
    raw.exec(`
      CREATE TABLE save_profiles (
        id TEXT PRIMARY KEY, directory_name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
        source TEXT NOT NULL, updated_at TEXT NOT NULL,
        last_epoch TEXT, last_game_date_index INTEGER, last_game_time_hhmm INTEGER,
        player_name TEXT, last_balance INTEGER, last_location TEXT, last_observed_at TEXT
      );
      CREATE TABLE preferences (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','save')),
        save_profile_id TEXT REFERENCES save_profiles(id), scope_key TEXT NOT NULL,
        key TEXT NOT NULL, value TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','revoked')),
        source_message_id TEXT, evidence_quote TEXT,
        version INTEGER NOT NULL, updated_at TEXT NOT NULL, ${scopeCheck}
      );
      CREATE TABLE plans (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('global','save')),
        save_profile_id TEXT REFERENCES save_profiles(id), scope_key TEXT NOT NULL,
        title TEXT NOT NULL, original_text TEXT NOT NULL, state TEXT NOT NULL,
        version INTEGER NOT NULL, source TEXT NOT NULL CHECK(source IN ('chat','ui')),
        source_message_id TEXT, evidence_quote TEXT,
        constraints_value TEXT, trigger TEXT, expires TEXT, due_at_utc TEXT,
        goal_id TEXT REFERENCES plans(id), needs_recheck INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ${scopeCheck}
      );
      CREATE TABLE plan_tags (
        plan_id TEXT NOT NULL REFERENCES plans(id), tag_code TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('ai','user','default')),
        plan_version INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(plan_id,tag_code)
      );
      CREATE TABLE notice_counter (id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL);
      INSERT INTO notice_counter(id,sequence) VALUES(1,0);
      CREATE TABLE notices (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('opportunity','reminder')),
        state TEXT NOT NULL CHECK(state IN ('queued','revoked','delivered','expired')),
        dedupe_key TEXT NOT NULL UNIQUE, attempt_version INTEGER NOT NULL, change_seq INTEGER NOT NULL UNIQUE,
        scope TEXT NOT NULL CHECK(scope IN ('global','save')), save_profile_id TEXT REFERENCES save_profiles(id),
        scope_key TEXT NOT NULL, epoch TEXT, plan_id TEXT REFERENCES plans(id), plan_version INTEGER,
        goal_version INTEGER, conversation_id TEXT, evidence TEXT, conditions TEXT,
        text TEXT NOT NULL, valid_until TEXT, delivered_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ${scopeCheck}
      );
      CREATE TABLE plan_state_history (
        id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id),
        save_profile_id TEXT REFERENCES save_profiles(id),
        op TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
        game_date_index INTEGER, game_time_hhmm INTEGER, load_epoch TEXT,
        timeline_bound INTEGER NOT NULL DEFAULT 0, needs_recheck INTEGER NOT NULL DEFAULT 0,
        rolled_back INTEGER NOT NULL DEFAULT 0, snapshot_payload TEXT, source_utterance TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE screenshot_frames (
        id TEXT PRIMARY KEY, save_profile_id TEXT REFERENCES save_profiles(id),
        load_epoch TEXT, game_date_index INTEGER, game_time_hhmm INTEGER,
        location TEXT, frame_hash TEXT NOT NULL, file_path TEXT NOT NULL,
        byte_size INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        captured_at TEXT NOT NULL
      );
      INSERT INTO save_profiles (id, directory_name, display_name, source, updated_at, last_game_date_index, last_game_time_hhmm)
      VALUES ('5732570a-651b-4c73-a195-f3cf6ce646e3', 'Farm_Legacy', 'Farm_Legacy', 'smapi', '2026-12-06T00:00:00Z', 15, 620);
      PRAGMA user_version = 4;
    `)
    raw.close()

    const store = new Store(dbPath)
    const cm = new ConfigManager({ dataDir: dir })
    const game = new FakeGame({
      ident: { status: 'loaded', directory_name: 'Farm_Legacy', epoch: 1, generation: 'ep-legacy-1' },
      clock: { year: 1, season: 'spring', day: 16, time_hhmm: 620 },
    })
    const runtime = new StardewRuntime({
      configManager: cm,
      store,
      game,
      wiki: new FakeWiki(),
      screenshotDir: path.join(dir, 'shots'),
      deliverEvent: async () => true,
    })
    const tools = Object.fromEntries(createStardewTools(runtime).map(t => [t.name, t]))

    // 1. Exact user payload #1: create_reminder WITHOUT scope
    const r1 = JSON.parse(await tools.stardew_create_reminder.execute({
      day: 16,
      game_hhmm: '06:50',
      save_profile_id: '5732570a-651b-4c73-a195-f3cf6ce646e3',
      season: 'spring',
      source_utterance: '游戏里30分钟后提醒我去喝水',
      title: '喝水提醒',
      trigger_type: 'game_time',
    }))
    assert.equal(r1.status, 'ok')
    assert.equal(r1.reminder.scope, 'save')
    assert.deepEqual(r1.reminder.trigger, { kind: 'game_at', year: 1, season: 'spring', day: 16, time_hhmm: 650 })

    // 2. Exact user payload #2: set_preference on v0.2.0 preferences table (no created_at)
    const r2 = JSON.parse(await tools.stardew_set_preference.execute({
      custom_key: 'reply_speed',
      key: 'custom',
      value: '尽量简短直接，优先在10秒内回答',
    }))
    assert.equal(r2.status, 'ok')
    assert.equal(r2.preference.key, 'reply_speed')

    // 3. Exact user payload #3: save_goal on v0.2.0 plans table (source NOT NULL, scope_key save/, plan_tags meta)
    const r3 = JSON.parse(await tools.stardew_save_goal.execute({
      op: 'create',
      scope: 'save',
      title: '测试写入功能',
      tags: ['other'],
    }))
    assert.equal(r3.status, 'ok')
    assert.equal(r3.goal.title, '测试写入功能')

    // 4. Advance clock to 06:50 -> pollOnce queues notice (change_seq + scope_key) & stores screenshot (captured_at)
    runtime.configManager.update({ game: { saveScreenshots: true } })
    game.clock = { year: 1, season: 'spring', day: 16, time_hhmm: 650 }
    const poll = await runtime.pollOnce()
    assert.equal(poll.status, 'ok')
    assert.equal(store.getPlan(r1.reminder.id, '5732570a-651b-4c73-a195-f3cf6ce646e3').state, 'delivered')
    assert.ok(store.listScreenshots('5732570a-651b-4c73-a195-f3cf6ce646e3', 5).items.length >= 1)

    runtime.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
