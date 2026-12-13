import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { StardewRuntime } from '../src/companion-loop.mjs'
import { ConfigManager, normalizeConfig } from '../src/config.mjs'
import { GameSource, projectObservation } from '../src/game-source.mjs'
import { Store } from '../src/store.mjs'
import { WikiSource } from '../src/wiki-source.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stardew-mod120-'))
}

function startFakeModV120Server() {
  const receivedCommands = []
  let currentModConfig = {
    sample_rate: 0,
    push_enabled: true,
    push_url: 'http://127.0.0.1:8766/api/game-event',
    time_push_step_minutes: 30,
    low_health_ratio: 0.35,
  }
  const fakePng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x02, 0xd0,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ])

  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const cmd = chunk.toString('ascii')
      assert.ok(chunk.length <= 256, `ModEntry reads 256B buffer, got ${chunk.length}B for ${cmd}`)
      receivedCommands.push(cmd)
      const [method, arg = ''] = cmd.split('%')
      let reply = '{}'
      if (method === 'get_config') {
        reply = JSON.stringify({
          ok: true,
          mod_version: '1.2.0',
          capabilities: ['capture_screenshot', 'set_config', 'game_event_push'],
          config: currentModConfig,
        })
      } else if (method === 'set_config') {
        const patch = JSON.parse(Buffer.from(arg.trim(), 'base64').toString('utf8'))
        currentModConfig = { ...currentModConfig, ...patch }
        reply = JSON.stringify({ ok: true, config: currentModConfig })
      } else if (method === 'capture_screenshot') {
        reply = JSON.stringify({
          ok: true,
          format: 'png',
          width: Number(arg) || 1280,
          height: 720,
          data: fakePng.toString('base64'),
          bytes: fakePng.length,
        })
      } else if (method === 'observe_v2') {
        reply = JSON.stringify({
          SaveFolderName: 'XiaoXin_9988',
          Player: {
            Name: '小新',
            Health: 70,
            MaxHealth: 100,
            Stamina: 180.5,
            MaxStamina: 270,
            Money: 4200,
            Location: 'SeedShop',
          },
          GameState: { Year: 1, Season: 'spring', DayOfMonth: 16, Time: 1130, Weather: 'Raining' },
          CurrentMenuData: {
            type: 'ShopMenu',
            shopMenuData: [{ name: 'Strawberry Seeds', price: 100 }],
          },
          NPCs: [
            { Name: 'Abigail', Location: 'SeedShop', Friendship: 760, isTalked: true, GiftsToday: 1 },
          ],
          ScreenShot: null,
          MetaData: { ViewportSize: [1280, 720], BackBufferSize: [2560, 1440], SaveFolderName: 'XiaoXin_9988' },
        })
      }
      socket.write(`${reply}<EOF>`)
      socket.end()
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        receivedCommands,
        getConfig: () => currentModConfig,
        close: () => new Promise(r => server.close(r)),
      })
    })
  })
}

test('GameSource integrates StarDojo Mod v1.2.0 get_config, set_config (<256B), capture_screenshot, real shop price & NPC hearts', async () => {
  const srv = await startFakeModV120Server()
  const tmpDir = makeTmpDir()
  const store = new Store(path.join(tmpDir, 'companion.db'))
  try {
    const cfgMgr = new ConfigManager({ dataDir: tmpDir })
    cfgMgr.update({
      game: {
        port: srv.port,
        pollSeconds: 0,
        mod: { sampleRate: 5, pushEnabled: true, timePushStepMinutes: 60, lowHealthRatio: 0.25 },
      },
      vision: { enabled: true, maxTokens: 1536, screenshotMaxWidth: 1024 },
    })

    const game = new GameSource({ host: '127.0.0.1', port: srv.port, logPath: path.join(tmpDir, 'missing-smapi.txt') })
    const runtime = new StardewRuntime({ configManager: cfgMgr, store, game, wiki: {} })

    // 1. Sync hot-config to Mod v1.2.0
    const syncRes = await runtime.syncModConfig({ silent: false })
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.mod_version, '1.2.0')
    assert.equal(srv.getConfig().sample_rate, 5)
    assert.equal(srv.getConfig().time_push_step_minutes, 60)
    assert.equal(srv.getConfig().low_health_ratio, 0.25)

    // 2. Observe returns SaveFolderName identity (no SMAPI log!), real shop price, MaxHealth/MaxStamina, Weather & NPC hearts
    const obs = await game.observe(['balance', 'energy', 'health', 'location', 'game_clock', 'weather', 'shop', 'npcs'])
    assert.equal(obs.identity.status, 'loaded')
    assert.equal(obs.identity.directory_name, 'XiaoXin_9988')
    assert.equal(obs.data.max_energy, 270)
    assert.equal(obs.data.max_health, 100)
    assert.equal(obs.data.weather, 'Raining')
    assert.equal(obs.data.shop.items[0].price, 100)
    assert.equal(obs.data.npcs[0].name, 'Abigail')
    assert.equal(obs.data.npcs[0].hearts, 3)
    assert.equal(obs.data.npcs[0].gifts_today, 1)

    const snap = await runtime.getQuickVoiceContextSnapshot({ maxAgeMs: 0, timeoutMs: 2000 })
    assert.match(snap, /天气:下雨/)

    // 3. On-demand capture_screenshot%1024 works without ScreenShot in observe_v2
    const shot = await runtime.getScreenshot({ target: 'current' })
    assert.equal(shot.status, 'ok')
    assert.equal(shot.capture_mode, 'mod_on_demand')
    assert.equal(shot.width, 1024)
    assert.equal(shot.mediaType, 'image/png')
    assert.ok(srv.receivedCommands.some(c => c === 'capture_screenshot%1024'))

    runtime.dispose()
  } finally {
    await srv.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('handleGameEventPush ingests Mod v1.2.0 lightweight snapshot directly, triggers due game reminder with zero TCP poll, and handles returned_to_title', async () => {
  const tmpDir = makeTmpDir()
  const store = new Store(path.join(tmpDir, 'companion.db'))
  let tcpObserveCalls = 0
  let deliveredTexts = []
  try {
    const cfgMgr = new ConfigManager({ dataDir: tmpDir })
    const game = new GameSource({ host: '127.0.0.1', port: 1, logPath: path.join(tmpDir, 'none.txt') })
    game.observeWithScreenshot = async () => {
      tcpObserveCalls += 1
      throw new Error('should not poll TCP on time_changed direct snapshot')
    }
    const runtime = new StardewRuntime({
      configManager: cfgMgr,
      store,
      game,
      wiki: {},
      deliverEvent: async (ev) => {
        deliveredTexts.push(ev.text)
        return true
      },
    })
    runtime._modConfigSynced = true // skip background TCP sync in this offline test

    // 1. First push establishes save identity directly from Mod SaveFolderName
    const p1 = runtime.handleGameEventPush({
      event: 'save_loaded',
      save_folder: 'FarmPush_42',
      location: 'Farm',
      year: 1,
      season: 'spring',
      day: 16,
      time_hhmm: 900,
      money: 2000,
      health: 100,
      max_health: 100,
      stamina: 270,
      max_stamina: 270,
      weather: 'Sunny',
      menu_type: 'No Menu',
    })
    assert.equal(p1.mode, 'direct_snapshot')

    const profile = store.registerSave('FarmPush_42')
    store.createPlan({
      kind: 'reminder',
      scope: 'save',
      saveProfileId: profile.id,
      title: '十点去皮埃尔店买种子',
      trigger: { kind: 'game_at', year: 1, season: 'spring', day: 16, time_hhmm: 1000 },
    })

    // 2. time_changed push at 10:00 triggers reminder immediately WITHOUT TCP observe!
    const p2 = runtime.handleGameEventPush({
      event: 'time_changed',
      save_folder: 'FarmPush_42',
      location: 'Town',
      year: 1,
      season: 'spring',
      day: 16,
      time_hhmm: 1000,
      money: 2000,
      health: 100,
      max_health: 100,
      stamina: 250,
      max_stamina: 270,
      weather: 'Sunny',
      menu_type: 'No Menu',
    })
    assert.equal(p2.mode, 'direct_snapshot')
    await new Promise(r => setTimeout(r, 30))
    assert.equal(tcpObserveCalls, 0)
    assert.ok(deliveredTexts.some(t => t.includes('十点去皮埃尔店买种子')))

    // 3. returned_to_title clears loaded state
    const p3 = runtime.handleGameEventPush({ event: 'returned_to_title' })
    assert.equal(p3.mode, 'direct_title')
    assert.equal(game.identity().status, 'title')

    runtime.dispose()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('normalizeConfig clamps Mod timePushStepMinutes and preserves vision.maxTokens', () => {
  const c1 = normalizeConfig({
    game: { mod: { sampleRate: 15, pushEnabled: false, timePushStepMinutes: 25, lowHealthRatio: 0.4 } },
    vision: { enabled: true, model: 'zai/glm-4.6v', maxTokens: 2048 },
  })
  assert.equal(c1.game.mod.sampleRate, 15)
  assert.equal(c1.game.mod.pushEnabled, false)
  assert.equal(c1.game.mod.timePushStepMinutes, 30)
  assert.equal(c1.game.mod.lowHealthRatio, 0.4)
  assert.equal(c1.vision.maxTokens, 2048)

  const c2 = normalizeConfig({ vision: { maxTokens: null } })
  assert.equal(c2.vision.maxTokens, null)

  // projectObservation backward compat sanity check
  const proj = projectObservation({ Player: { Money: 500, Location: 'Farm' } }, ['balance', 'location'])
  assert.equal(proj.data.balance, 500)
})

test('WikiSource gives actionable web_search fallback hint on Cloudflare 403', async () => {
  const wiki = new WikiSource(null, {
    fetchImpl: async () => new Response('<html>Just a moment...</html>', {
      status: 403,
      headers: { server: 'cloudflare', 'cf-mitigated': 'challenge' },
    }),
  })
  await assert.rejects(
    () => wiki.search('海之宝石', { language: 'zh' }),
    /Cloudflare.*web_search.*海之宝石/,
  )
})
