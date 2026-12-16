import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { StardewRuntime } from '../src/companion-loop.mjs'
import { ConfigManager, buildPersonaAddon } from '../src/config.mjs'
import { extractScreenshotPng } from '../src/game-source.mjs'
import { apply as applyPlugin } from '../src/index.mjs'
import { MemoryExtractor } from '../src/memory-extractor.mjs'
import { apply as applyPresetPlugin } from '../src/preset.mjs'
import { startStatusPanel } from '../src/status-panel.mjs'
import { Store } from '../src/store.mjs'
import { createStardewVisionTools } from '../src/tools.mjs'
import { AsrClient } from '../src/voice/asr-client.mjs'
import { TtsPlayer } from '../src/voice/tts-player.mjs'
import { VoiceController } from '../src/voice/voice-controller.mjs'
import { computePcm16Rms, encodePcm16ToWav, matchWakeWord, parseWakePhrases, sanitizeSpeechText } from '../src/voice/wav.mjs'

function makeTempDir(prefix = 'stardew-p2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeLoudPcm(durationMs = 500, amplitude = 12000) {
  const samples = Math.floor((16000 * durationMs) / 1000)
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((i / 16000) * Math.PI * 2 * 440) * amplitude)
    buf.writeInt16LE(val, i * 2)
  }
  return buf
}

test('WAV encoder, RMS VAD energy, wake-word matcher, and speech sanitizer', () => {
  const pcm = makeLoudPcm(500, 10000)
  const wav = encodePcm16ToWav(pcm)
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE')
  assert.equal(wav.length, 44 + pcm.length)
  assert.ok(computePcm16Rms(pcm) > 0.15)
  assert.equal(computePcm16Rms(Buffer.alloc(3200)), 0)

  const phrases = parseWakePhrases('小星', '星露谷, 小星小星')
  const oneShot = matchWakeWord('小星，我现在有多少钱？', phrases)
  assert.equal(oneShot.matched, true)
  assert.equal(oneShot.wakeOnly, false)
  assert.equal(oneShot.command, '我现在有多少钱？')

  const wakeOnly = matchWakeWord('嘿，小星！', phrases)
  assert.equal(wakeOnly.matched, true)
  assert.equal(wakeOnly.wakeOnly, true)
  assert.equal(wakeOnly.command, '')

  const aliasHit = matchWakeWord('星露谷 帮我记个明天收菜提醒', phrases)
  assert.equal(aliasHit.matched, true)
  assert.equal(aliasHit.command, '帮我记个明天收菜提醒')

  const miss = matchWakeWord('今天天气真不错啊', phrases)
  assert.equal(miss.matched, false)

  const spoken = sanitizeSpeechText('**你好**！看下 `阿比盖尔` 的 [Wiki](https://zh.stardewvalleywiki.com/阿比盖尔) 吧。')
  assert.equal(spoken, '你好 ！看下 阿比盖尔 的 Wiki 吧。')
})

test('AsrClient posts multipart WAV to OpenAI-compatible transcriptions endpoint', async () => {
  let seenUrl = ''
  let seenAuth = ''
  const client = new AsrClient({
    fetchImpl: async (url, init) => {
      seenUrl = String(url)
      seenAuth = init.headers?.Authorization || ''
      assert.equal(init.method, 'POST')
      assert.ok(init.body instanceof FormData)
      return new Response(JSON.stringify({ text: '小星，阿比盖尔喜欢什么' }), { status: 200 })
    },
  })
  const text = await client.transcribePcm16(makeLoudPcm(500), {
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-test-asr',
    model: 'FunAudioLLM/SenseVoiceSmall',
    language: 'zh',
  })
  assert.equal(seenUrl, 'https://api.siliconflow.cn/v1/audio/transcriptions')
  assert.equal(seenAuth, 'Bearer sk-test-asr')
  assert.equal(text, '小星，阿比盖尔喜欢什么')

  // Zhipu BigModel ASR sends stream=false and omits response_format, and TTS forces wav format
  let zhipuAsrForm = null
  const zhipuAsr = new AsrClient({
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions')
      zhipuAsrForm = init.body
      return new Response(JSON.stringify({ text: '小星，看看今天天气' }), { status: 200 })
    },
  })
  const zText = await zhipuAsr.transcribePcm16(makeLoudPcm(500), {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: 'zhipu-key',
    model: 'glm-asr-2512',
  })
  assert.equal(zText, '小星，看看今天天气')
  assert.equal(zhipuAsrForm.get('stream'), 'false')
  assert.equal(zhipuAsrForm.get('response_format'), null)

  let zhipuTtsBody = null
  const zhipuTts = new TtsPlayer({
    platform: 'linux', // skip OS audio playback in test
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://open.bigmodel.cn/api/paas/v4/audio/speech')
      zhipuTtsBody = JSON.parse(init.body)
      return new Response(Buffer.from('RIFF....WAVE'), { status: 200 })
    },
  })
  const ttsOut = await zhipuTts.speak('快两点了赶紧回家睡觉！', {
    provider: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: 'zhipu-key',
    model: 'glm-tts',
    voice: 'tongtong',
    format: 'mp3', // should auto-normalize to wav for bigmodel.cn
  })
  assert.equal(ttsOut.spoken, true)
  assert.equal(zhipuTtsBody.response_format, 'wav')
})

test('VoiceController supports wake-word one-shot, two-step follow-up, PTT barge-in, and reply TTS', async () => {
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    cm.update({
      voice: {
        enabled: true,
        speakReplies: true,
        chimeOnWake: false,
        wakeWord: { enabled: true, phrase: '小星', aliases: '星露谷', vadThreshold: 0.02, silenceMs: 400 },
        pushToTalk: { enabled: true, hotkey: 'RightAlt', gamepadButton: 'R3' },
        followUpWindowSeconds: 15,
        asr: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'whisper-1' },
      },
    })

    const sentToDsh = []
    let ttsStopped = 0
    const spokenTexts = []
    const fakeTts = {
      isSpeaking: false,
      stop() {
        ttsStopped += 1
        this.isSpeaking = false
      },
      async playChime() {},
      async speak(text) {
        this.isSpeaking = true
        spokenTexts.push(text)
        this.isSpeaking = false
        return { spoken: true, aborted: false, provider: 'system' }
      },
    }
    const fakeAsr = {
      nextText: '帮我查一下鸡舍多少钱',
      async transcribePcm16() {
        return this.nextText
      },
    }

    const vc = new VoiceController({
      configManager: cm,
      onUserUtterance: async (text, meta) => { sentToDsh.push({ text, meta }) },
      asrClient: fakeAsr,
      ttsPlayer: fakeTts,
      platform: 'linux', // avoid spawning PowerShell in unit test
    })
    vc.start()

    // 1. Background chatter without wake word is ignored
    const r0 = await vc.handleTranscript('路过随便说一句', { requireWakeWord: true })
    assert.equal(r0.handled, false)
    assert.equal(sentToDsh.length, 0)

    // 2. Wake-only opens continuous follow-up window
    const r1 = await vc.handleTranscript('小星', { requireWakeWord: true })
    assert.equal(r1.handled, true)
    assert.equal(r1.wakeOnly, true)
    assert.equal(vc.state, 'followup')

    // 3. Next sentence during follow-up window goes directly to DSH without repeating wake word!
    const r2 = await vc.handleTranscript('我现在有多少金币？', { requireWakeWord: true })
    assert.equal(r2.handled, true)
    assert.equal(sentToDsh.length, 1)
    assert.equal(sentToDsh[0].text, '我现在有多少金币？')

    // 4. Assistant reply speaks via TTS and opens follow-up window
    const sp = await vc.speakReply('你现在有 **1200** 金币。', { openFollowUp: true })
    assert.equal(sp.spoken, true)
    assert.equal(spokenTexts[0], '你现在有 **1200** 金币。')
    assert.equal(vc.status().followup_active, true)

    // 5. PTT press while TTS is speaking immediately triggers barge-in stop(), release transcribes & sends!
    fakeTts.isSpeaking = true
    vc.handlePttSignal(true, 'gamepad')
    assert.equal(ttsStopped, 1)
    assert.equal(vc.state, 'listening_ptt')
    vc.handleAudioChunk(makeLoudPcm(500))
    vc.handlePttSignal(false, 'gamepad')
    // Wait a tick for async transcription promise
    await new Promise(r => setTimeout(r, 20))
    assert.equal(sentToDsh.length, 2)
    assert.equal(sentToDsh[1].text, '帮我查一下鸡舍多少钱')

    // 6. Voice diagnostics expose live RMS telemetry, rolling logs, and write voice-debug.log
    const st = vc.status()
    assert.ok(st.audio_chunks_seen >= 1)
    assert.ok(st.logs.length >= 3)
    assert.ok(fs.existsSync(st.debug_log_path))

    vc.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Vision screenshot tools attach real DSH ImageAttachmentRef and honor vision.enabled gate', async () => {
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    const store = new Store(':memory:')
    const rawRgba = Buffer.concat(Array.from({ length: 1280 * 720 }, () => Buffer.from([0x30, 0x60, 0x90, 0xff])))
    const shot = extractScreenshotPng({ ScreenShot: rawRgba.toString('base64') }, { downsample: 2 })
    const fakeGame = {
      reconfigure() {},
      identity: () => ({ status: 'loaded', directory_name: 'Farm_V', epoch: 1, generation: 'g1' }),
      reachable: async () => true,
      observeWithScreenshot: async () => ({
        observation: {
          identity: { status: 'loaded', directory_name: 'Farm_V', epoch: 1, generation: 'g1' },
          observed_at: '2026-12-11T00:00:00Z',
          data: { location: 'Farm', game_clock: { year: 1, season: 'summer', day: 5, time_hhmm: 930 } },
          missing: [],
        },
        screenshot: shot,
        playerName: '小星',
      }),
    }
    const runtime = new StardewRuntime({ configManager: cm, store, game: fakeGame, wiki: {} })

    const savedInputs = []
    const visionTools = Object.fromEntries(
      createStardewVisionTools(runtime, {
        saveImageAttachment: async (input) => {
          savedInputs.push(input)
          return { id: 'att-img-1', mediaType: input.mediaType, width: 640, height: 360 }
        },
      }).map(t => [t.name, t]),
    )

    // Verify strict DSH JSON Schema subset on vision tools too
    const ALLOWED = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default'])
    for (const tool of Object.values(visionTools)) {
      for (const k of Object.keys(tool.parameters)) assert.ok(ALLOWED.has(k))
      for (const prop of Object.values(tool.parameters.properties || {})) {
        for (const k of Object.keys(prop)) assert.ok(ALLOWED.has(k), `unsupported key ${k} on ${tool.name}`)
      }
    }

    const rawOut = await visionTools.stardew_get_screenshot.execute({ target: 'current' })
    assert.equal(savedInputs.length, 1)
    assert.equal(savedInputs[0].mediaType, 'image/png')
    assert.ok(savedInputs[0].data instanceof Uint8Array)

    const blocks = visionTools.stardew_get_screenshot.output.render({}, rawOut)
    assert.equal(blocks.length, 2)
    assert.equal(blocks[0].type, 'text')
    assert.equal(blocks[1].type, 'image')
    assert.equal(blocks[1].attachment.id, 'att-img-1')

    runtime.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('MemoryExtractor silently extracts implicit preferences and panel redacts API keys & receives Mod push events', async () => {
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    cm.update({
      voice: {
        enabled: false,
        asr: { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'secret-asr-key' },
        tts: { provider: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'secret-tts-key' },
      },
    })
    const store = new Store(':memory:')
    let pollCalls = 0
    const fakeGame = {
      reconfigure() {},
      identity: () => ({ status: 'unknown', directory_name: null, epoch: 0, generation: 0 }),
      reachable: async () => false,
    }
    const runtime = new StardewRuntime({ configManager: cm, store, game: fakeGame, wiki: {} })
    const origPoll = runtime.pollOnce.bind(runtime)
    runtime.pollOnce = async () => { pollCalls += 1; return origPoll() }

    const extractor = new MemoryExtractor({
      configManager: cm,
      runtime,
      llmRunner: async () => JSON.stringify({
        preferences: [{ key: 'spoiler_policy', value: '不要剧透后期剧情' }],
      }),
    })
    runtime.memoryExtractor = extractor
    const extracted = await extractor.extractOnce('对了以后别给我剧透姜岛后面的剧情哦', '好的，我会避开剧透！')
    assert.equal(extracted.length, 1)
    assert.equal(extracted[0].key, 'spoiler_policy')
    assert.ok(store.listPreferences(null).items.some(p => p.key === 'spoiler_policy'))

    // Status panel redacts keys, preserves secret on __KEEP__, and accepts POST /api/game-event
    const panel = await startStatusPanel(runtime, { host: '127.0.0.1', port: 0 })
    try {
      const status = await (await fetch(`${panel.url}/api/status`)).json()
      assert.equal(status.config.voice.asr.apiKey, '')
      assert.equal(status.config.voice.asr.hasApiKey, true)
      assert.equal(status.config.voice.tts.apiKey, '')
      assert.equal(status.config.voice.tts.hasApiKey, true)

      // Update config with __KEEP__ sentinel -> real stored keys remain intact
      await fetch(`${panel.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat: { temperature: 0.85 },
          voice: { asr: { apiKey: '__KEEP__' }, tts: { apiKey: '__KEEP__' } },
        }),
      })
      assert.equal(cm.get().chat.temperature, 0.85)
      assert.equal(cm.get().voice.asr.apiKey, 'secret-asr-key')
      assert.equal(cm.get().voice.tts.apiKey, 'secret-tts-key')

      // C# Mod push event triggers debounced pollOnce
      const pushRes = await (await fetch(`${panel.url}/api/game-event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'warped', location: 'SeedShop' }),
      })).json()
      assert.equal(pushRes.ok, true)
      await new Promise(r => setTimeout(r, 320))
      assert.ok(pollCalls >= 1)
    } finally {
      await panel.close()
      runtime.dispose()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Host plugin wires agent/assistant-stream to TTS & MemoryExtractor and gates vision tools by config', async () => {
  const dir = makeTempDir()
  try {
    const listeners = new Map()
    const registered = []
    const promptVars = new Map()
    const teardowns = []
    const agent = {
      id: 'sess-voice-1',
      status: 'idle',
      session: { header: { id: 'sess-voice-1', agentPreset: 'stardew-partner' } },
      inject() {},
      followup() {},
    }
    const services = {
      agents: { get: () => agent, list: () => [agent], create: async () => agent },
      agentPresets: { presetForSession: () => 'stardew-partner' },
      llm: { async *stream() { yield { type: 'text-delta', index: 0, text: '{"preferences":[]}' } } },
      tools: {
        register: (tool, opts) => {
          registered.push({ tool, opts })
          return () => {}
        },
      },
      systemPrompt: {
        variable: (name, provider) => {
          promptVars.set(name, provider)
          return () => { promptVars.delete(name) }
        },
      },
      attachments: {
        saveImage: async input => ({ id: 'att-proxy-1', mediaType: input.mediaType }),
      },
    }
    const makeStrictCordisCtx = (allowedInjects) => {
      const allowed = new Set(['on', 'effect', 'get', ...allowedInjects])
      const base = {
        get: name => services[name],
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, [])
          listeners.get(ev).push(fn)
        },
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') teardowns.push(d)
        },
      }
      return new Proxy(base, {
        get(target, prop) {
          if (typeof prop === 'symbol' || prop in target) return target[prop]
          if (!allowed.has(prop)) {
            throw new Error(`cannot get property "${String(prop)}" without inject`)
          }
          return services[prop]
        },
      })
    }

    const hostCtx = makeStrictCordisCtx(['agents'])
    const presetCtx = makeStrictCordisCtx(['tools', 'systemPrompt'])

    try {
      applyPlugin(hostCtx, {
        dataDir: dir,
        chat: { personaStyle: 'banter', extraPersona: '叫我老王' },
        panel: { enabled: false },
        vision: { enabled: false },
      })
      applyPresetPlugin(presetCtx)

      // 9 core tools (redundant wiki tools removed in v0.8.0) + 2 conditional vision tools
      assert.equal(registered.length, 11)
      assert.equal(registered.some(r => r.tool.name.startsWith('stardew_wiki_')), false)
      const visionReg = registered.find(r => r.tool.name === 'stardew_get_screenshot')
      assert.ok(visionReg)
      assert.equal(visionReg.opts.when(), false)

      // Dynamic base persona + persona addon variables resolve cleanly
      const baseFn = promptVars.get('stardew_base_persona')
      assert.equal(typeof baseFn, 'function')
      assert.ok(baseFn({}).includes('陪玩搭子'))

      const addonFn = promptVars.get('stardew_persona_addon')
      assert.equal(typeof addonFn, 'function')
      const renderedAddon = addonFn({})
      assert.ok(renderedAddon.includes('吐槽损友'))
      assert.ok(renderedAddon.includes('叫我老王'))
      assert.ok(buildPersonaAddon({ personaStyle: 'unknown' }).includes('随和搭子'))
    } finally {
      for (const d of teardowns) d()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
