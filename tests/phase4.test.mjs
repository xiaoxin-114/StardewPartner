import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { StardewRuntime } from '../src/companion-loop.mjs'
import { buildPersonaAddon, ConfigManager, normalizeConfig } from '../src/config.mjs'
import { extractScreenshotPng, OBSERVATION_FIELDS, projectObservation } from '../src/game-source.mjs'
import { runHostVisionAnalysis } from '../src/index.mjs'
import { Store } from '../src/store.mjs'
import { createStardewVisionTools } from '../src/tools.mjs'
import { getAsrProvider } from '../src/voice/asr-providers.mjs'
import { DashScopeDuplexSession, supportsDashScopeDuplexStream } from '../src/voice/dashscope-stream.mjs'
import {
  EmotionPrefixParser,
  mapEmotionForProvider,
  parseLeadingEmotionTag,
} from '../src/voice/emotion.mjs'
import { VoiceController } from '../src/voice/voice-controller.mjs'
import { WinPlaybackClient } from '../src/voice/win-playback-client.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stardew-phase4-'))
}

function makeFakeWs() {
  const listeners = { text: [], binary: [], error: [], close: [] }
  const sent = []
  let closed = false
  return {
    sent,
    get closed() { return closed },
    onText(fn) { listeners.text.push(fn) },
    onBinary(fn) { listeners.binary.push(fn) },
    onError(fn) { listeners.error.push(fn) },
    onClose(fn) { listeners.close.push(fn) },
    emit(ev, payload) {
      for (const fn of listeners[ev] || []) fn(payload)
    },
    sendText(text) {
      sent.push(JSON.parse(text))
    },
    close() {
      closed = true
    },
    drainInitial() {},
  }
}

test('parseLeadingEmotionTag & EmotionPrefixParser handle all 8 emotions and split streaming tokens cleanly', () => {
  const cases = [
    ['[平静] 今天天气不错。', 'neutral', '今天天气不错。'],
    ['[开心] 恭喜发财！', 'excited', '恭喜发财！'],
    ['[紧张] 快两点了赶紧回家！', 'urgent', '快两点了赶紧回家！'],
    ['[温柔] 下雨天适合慢慢钓鱼。', 'gentle', '下雨天适合慢慢钓鱼。'],
    ['[调侃] 又忘带水壶了吧？', 'playful', '又忘带水壶了吧？'],
    ['[心疼] 哎呀晕倒掉东西了，没事明天再来。', 'sympathetic', '哎呀晕倒掉东西了，没事明天再来。'],
    ['[惊讶] 哇居然钓上来了传说鱼！', 'surprised', '哇居然钓上来了传说鱼！'],
    ['[干练] 留 4000G 买鸡舍，其余全买草莓。', 'serious', '留 4000G 买鸡舍，其余全买草莓。'],
    ['[sympathetic] 抱抱你。', 'sympathetic', '抱抱你。'],
  ]
  for (const [input, expectedEmo, expectedText] of cases) {
    const out = parseLeadingEmotionTag(input)
    assert.equal(out.emotion, expectedEmo)
    assert.equal(out.text, expectedText)
  }

  // Split across tiny streaming chunks: '[' + '心' + '疼' + '] ' + '哎呀' + '没事！'
  const parser = new EmotionPrefixParser()
  assert.deepEqual(parser.push('['), { decided: false, emotion: null, text: '' })
  assert.deepEqual(parser.push('心'), { decided: false, emotion: null, text: '' })
  assert.deepEqual(parser.push('疼'), { decided: false, emotion: null, text: '' })
  const decided = parser.push('] 哎呀')
  assert.equal(decided.decided, true)
  assert.equal(decided.emotion, 'sympathetic')
  assert.equal(decided.text, '哎呀')
  assert.deepEqual(parser.push('没事！'), { decided: true, emotion: 'sympathetic', text: '没事！' })
  assert.deepEqual(parser.flush(), { emotion: 'sympathetic', text: '' })

  // Non-tag plain text passes through immediately on first token
  const plainParser = new EmotionPrefixParser()
  const first = plainParser.push('直接说正文')
  assert.equal(first.decided, true)
  assert.equal(first.emotion, null)
  assert.equal(first.text, '直接说正文')

  // Unknown bracket prefix passes through unchanged
  const unknownParser = new EmotionPrefixParser()
  const unk = unknownParser.push('[农场主] 早上好')
  assert.equal(unk.decided, true)
  assert.equal(unk.emotion, null)
  assert.equal(unk.text, '[农场主] 早上好')

  // Provider mappings exist for new emotions
  assert.ok(mapEmotionForProvider('dashscope', 'sympathetic').instructions.length > 0)
  assert.equal(mapEmotionForProvider('doubao', 'surprised').emotion, 'surprised')
})

test('buildPersonaAddon injects 8-emotion LLM tag rule only when voice emotion tag is enabled', () => {
  const withoutVoice = buildPersonaAddon({ personaStyle: 'casual' }, { enabled: false })
  assert.doesNotMatch(withoutVoice, /标准情绪标签/)

  const disabledTag = buildPersonaAddon(
    { personaStyle: 'casual' },
    { enabled: true, speakReplies: true, emotion: { enabled: true, llmTagEnabled: false } },
  )
  assert.doesNotMatch(disabledTag, /标准情绪标签/)

  const enabledTag = buildPersonaAddon(
    { personaStyle: 'casual' },
    { enabled: true, speakReplies: true, emotion: { enabled: true, llmTagEnabled: true } },
  )
  assert.match(enabledTag, /\[平静\]/)
  assert.match(enabledTag, /\[心疼\]/)
  assert.match(enabledTag, /\[惊讶\]/)
})

test('normalizeConfig preserves v0.6.0 vision.model, voice.attachLiveContext and voice.emotion.llmTagEnabled', () => {
  const cfg = normalizeConfig({
    vision: { enabled: true, model: 'zai/glm-4.6v-flash' },
    voice: {
      attachLiveContext: false,
      emotion: { enabled: true, llmTagEnabled: false, intensity: 1.2 },
    },
  })
  assert.equal(cfg.vision.enabled, true)
  assert.equal(cfg.vision.model, 'zai/glm-4.6v-flash')
  assert.equal(cfg.voice.attachLiveContext, false)
  assert.equal(cfg.voice.emotion.llmTagEnabled, false)
  assert.equal(cfg.voice.emotion.intensity, 1.2)
})

test('DashScopeDuplexSession streams Inference WSS (qwen-audio-3.1-tts-flash) over 1 connection per turn', async () => {
  assert.equal(supportsDashScopeDuplexStream({ provider: 'dashscope', apiKey: 'sk-x', model: 'qwen-audio-3.1-tts-flash' }), true)
  assert.equal(supportsDashScopeDuplexStream({ provider: 'dashscope', apiKey: 'sk-x', model: 'qwen3-tts-flash' }), false)

  const ws = makeFakeWs()
  let connectCount = 0
  let capturedUrl = ''
  const receivedPcm = []

  const session = new DashScopeDuplexSession({
    ttsConfig: {
      provider: 'dashscope',
      apiKey: 'sk-test',
      model: 'qwen-audio-3.1-tts-flash',
      voice: 'longanhuan_v3.1',
      speed: 1.0,
    },
    emotion: 'sympathetic',
    emotionEnabled: true,
    onPcmChunk: (buf) => receivedPcm.push(buf),
    wsFactory: async (url) => {
      connectCount += 1
      capturedUrl = url
      return ws
    },
  })

  await session.start()
  assert.equal(connectCount, 1)
  assert.equal(capturedUrl, 'wss://dashscope.aliyuncs.com/api-ws/v1/inference')
  assert.equal(ws.sent.length, 1)
  assert.equal(ws.sent[0].header.action, 'run-task')
  assert.equal(ws.sent[0].payload.parameters.format, 'pcm')
  assert.equal(ws.sent[0].payload.parameters.sample_rate, 24000)
  assert.ok(ws.sent[0].payload.parameters.instruction.length > 0)

  // Queue text before task-started arrives; should buffer cleanly
  session.pushText('哎呀没事，')
  assert.equal(ws.sent.length, 1)

  ws.emit('text', JSON.stringify({ header: { event: 'task-started' } }))
  assert.equal(ws.sent.length, 2)
  assert.equal(ws.sent[1].header.action, 'continue-task')
  assert.equal(ws.sent[1].payload.input.text, '[sighing]哎呀没事，')

  // Stream second chunk & incoming binary PCM frames
  session.pushText('明天再去下矿吧！')
  assert.equal(ws.sent.length, 3)
  assert.equal(ws.sent[2].header.action, 'continue-task')

  ws.emit('binary', Buffer.from([1, 2, 3, 4]))
  ws.emit('binary', Buffer.from([5, 6, 7, 8]))
  assert.equal(receivedPcm.length, 2)
  assert.equal(session.receivedAudioBytes, 8)

  const finishPromise = session.finishInput()
  assert.equal(ws.sent[3].header.action, 'finish-task')
  ws.emit('text', JSON.stringify({ header: { event: 'task-finished' } }))

  const res = await finishPromise
  assert.equal(res.aborted, false)
  assert.equal(res.bytes, 8)
  assert.equal(ws.closed, true)
})

test('DashScopeDuplexSession streams Realtime WSS and supports instant abort()', async () => {
  const ws = makeFakeWs()
  const receivedPcm = []
  const session = new DashScopeDuplexSession({
    ttsConfig: {
      provider: 'dashscope',
      apiKey: 'sk-test',
      model: 'qwen3-tts-flash-realtime',
      voice: 'Cherry',
    },
    emotion: 'excited',
    emotionEnabled: true,
    onPcmChunk: (buf) => receivedPcm.push(buf),
    wsFactory: async () => ws,
  })

  await session.start()
  ws.emit('text', JSON.stringify({ type: 'session.created' }))
  assert.equal(ws.sent[0].type, 'session.update')
  assert.equal(ws.sent[0].session.response_format, 'pcm')

  ws.emit('text', JSON.stringify({ type: 'session.updated' }))
  session.pushText('太棒啦，钓到大鱼了！')
  assert.equal(ws.sent[1].type, 'input_text_buffer.append')

  ws.emit('text', JSON.stringify({ type: 'response.audio.delta', delta: Buffer.from([9, 10, 11, 12]).toString('base64') }))
  assert.equal(receivedPcm.length, 1)

  const finishPromise = session.finishInput()
  session.abort()
  const res = await finishPromise
  assert.equal(res.aborted, true)
  assert.equal(ws.closed, true)
})

test('VoiceController strips LLM emotion tag, streams 1 duplex WSS turn to waveOut, and supports PTT barge-in', async () => {
  const tmpDir = makeTmpDir()
  try {
    const cfgMgr = new ConfigManager({ dataDir: tmpDir })
    cfgMgr.update({
      voice: {
        enabled: true,
        speakReplies: true,
        streamingTts: true,
        emotion: { enabled: true, llmTagEnabled: true },
        pushToTalk: { enabled: true, hotkey: 'RightAlt', gamepadButton: 'R3' },
        wakeWord: { enabled: false },
        tts: {
          provider: 'dashscope',
          apiKey: 'sk-test',
          model: 'qwen-audio-3.1-tts-flash',
          voice: 'longanhuan_v3.1',
          fallbackToSystem: true,
        },
      },
    })

    const waveCalls = []
    const fakeWinPlayback = {
      isAvailable: true,
      async startPcmStream(id, opts) {
        waveCalls.push(['start', id, opts.sampleRate])
        return true
      },
      writePcmChunk(id, buf) {
        waveCalls.push(['write', id, buf.length])
      },
      async endPcmStream(id) {
        waveCalls.push(['end', id])
        return true
      },
      stop() {
        waveCalls.push(['stop'])
      },
      dispose() {},
    }

    const createdSessions = []
    const fakeTts = {
      winPlayback: fakeWinPlayback,
      tmpDir,
      stop() { waveCalls.push(['tts_stop']) },
      dispose() {},
      async speak(text, cfg) {
        waveCalls.push(['fallback_speak', cfg.provider, text])
        return { spoken: true, provider: cfg.provider }
      },
    }

    const vc = new VoiceController({
      configManager: cfgMgr,
      ttsPlayer: fakeTts,
      platform: 'linux',
      duplexFactory: (opts) => {
        const pushed = []
        let aborted = false
        const sess = {
          sampleRate: 24000,
          emotion: opts.emotion,
          pushed,
          async start() {},
          pushText(t) {
            pushed.push(t)
            opts.onPcmChunk(Buffer.alloc(32))
          },
          async finishInput() {
            return { aborted, bytes: pushed.length * 32 }
          },
          abort() {
            aborted = true
          },
        }
        createdSessions.push(sess)
        return sess
      },
    })

    // Turn 1: full-duplex streaming with split [惊讶] tag
    vc.beginStreamTurn('turn-1', { sourceKind: 'reply' })
    vc.pushStreamDelta('turn-1', '[惊')
    vc.pushStreamDelta('turn-1', '讶] 哇，')
    vc.pushStreamDelta('turn-1', '这把居然出了五彩碎片！')
    const res1 = await vc.endStreamTurn('turn-1', { openFollowUp: false })

    assert.equal(res1.spoken, true)
    assert.equal(res1.duplex, true)
    assert.equal(createdSessions.length, 1)
    assert.equal(createdSessions[0].emotion, 'surprised')
    assert.equal(createdSessions[0].pushed.join(''), '哇，这把居然出了五彩碎片！')
    assert.doesNotMatch(createdSessions[0].pushed.join(''), /\[惊讶\]/)
    assert.ok(waveCalls.some(c => c[0] === 'start' && c[2] === 24000))
    assert.ok(waveCalls.some(c => c[0] === 'write' && c[2] === 32))
    assert.ok(waveCalls.some(c => c[0] === 'end'))

    // Turn 2: PTT barge-in aborts active duplex turn immediately
    vc.beginStreamTurn('turn-2', { sourceKind: 'reply' })
    vc.pushStreamDelta('turn-2', '[开心] 今天赚大钱啦')
    vc.handlePttSignal(true, 'hotkey')
    const res2 = await vc.endStreamTurn('turn-2', { openFollowUp: false })
    assert.equal(res2.aborted, true)
    assert.ok(waveCalls.some(c => c[0] === 'tts_stop'))

    vc.dispose()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('StardewRuntime.getQuickVoiceContextSnapshot formats compact 1-line state for fast voice turns', async () => {
  const tmpDir = makeTmpDir()
  const store = new Store(path.join(tmpDir, 'companion.db'))
  try {
    const cfgMgr = new ConfigManager({ dataDir: tmpDir })
    const projected = projectObservation(
      {
        Player: { Name: '小新', Location: 'Mine', Money: 3250, Energy: 180.4, MaxEnergy: 270, Health: 85, MaxHealth: 100 },
        GameState: { Year: 1, Season: 'spring', DayOfMonth: 14, Time: 1830 },
      },
      ['game_clock', 'location', 'balance', 'energy', 'health'],
    )
    const runtime = new StardewRuntime({
      configManager: cfgMgr,
      store,
      game: {
        identity: () => ({ status: 'loaded', directory_name: 'XiaoXin_123', generation: 1 }),
        reconfigure: () => {},
        observe: async () => ({
          identity: { status: 'loaded', directory_name: 'XiaoXin_123', generation: 1 },
          observed_at: new Date().toISOString(),
          data: projected.data,
          missing: projected.missing,
        }),
      },
      wiki: {},
    })

    const snap = await runtime.getQuickVoiceContextSnapshot({ maxAgeMs: 10000, timeoutMs: 1000 })
    assert.match(snap, /^\[本轮实时状态：/)
    assert.match(snap, /3250G/)
    assert.match(snap, /Mine/)
    assert.match(snap, /180\/270/)
    assert.match(snap, /85\/100/)
  } finally {
    store.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('stardew_get_screenshot uses decoupled vision.model sidecar returning pure text without image block', async () => {
  const tmpDir = makeTmpDir()
  try {
    const cfgMgr = new ConfigManager({ dataDir: tmpDir })
    cfgMgr.update({ vision: { enabled: true, model: 'zai/glm-4.6v-flash' } })

    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    let analyzerCalledWith = null
    let saveAttachmentCalls = 0

    const fakeRuntime = {
      configManager: cfgMgr,
      async getScreenshot() {
        return {
          status: 'ok',
          screenshot_id: 'shot-1',
          source: 'live',
          game_clock_text: '第1年 春 14日 18:30',
          location: 'Farm',
          pngBuffer: fakePng,
          name: 'stardew-live.png',
        }
      },
      async visionAnalyzer(payload) {
        analyzerCalledWith = payload
        return '你正站在农舍门口，右边有 6 块刚浇过水的防风草地，上方有一个木箱。'
      },
    }

    const visionTools = createStardewVisionTools(fakeRuntime, {
      saveImageAttachment: async () => {
        saveAttachmentCalls += 1
        return { id: 'att-1' }
      },
    })
    const getShotTool = visionTools.find(t => t.name === 'stardew_get_screenshot')
    assert.ok(getShotTool)

    const raw = await getShotTool.execute({ target: 'current', question: '帮我看看农场布局' })
    const parsed = JSON.parse(raw)
    assert.equal(parsed.mode, 'vision_sidecar')
    assert.equal(parsed.vision_model, 'zai/glm-4.6v-flash')
    assert.match(parsed.visual_description, /防风草地/)
    assert.equal(analyzerCalledWith.modelSpec, 'zai/glm-4.6v-flash')
    assert.equal(analyzerCalledWith.question, '帮我看看农场布局')
    assert.equal(saveAttachmentCalls, 1)

    // Rendered output for main text-only LLM must be pure text (no image block)
    const rendered = getShotTool.output.render({}, raw)
    assert.ok(Array.isArray(rendered))
    assert.equal(rendered.length, 1)
    assert.equal(rendered[0].type, 'text')
    assert.doesNotMatch(rendered[0].text, /"attachment"/)

    // When vision.model is empty, falls back to native image attachment passthrough
    cfgMgr.update({ vision: { enabled: true, model: '' } })
    const rawNative = await getShotTool.execute({ target: 'current' })
    const renderedNative = getShotTool.output.render({}, rawNative)
    assert.equal(saveAttachmentCalls, 2)
    assert.ok(Array.isArray(renderedNative))
    assert.equal(renderedNative[1].type, 'image')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('runtime-registry shares singleton across distinct ESM module instances (DSH Desktop preset isolation fix)', async () => {
  const modA = await import(`../src/runtime-registry.mjs?inst=host-${Date.now()}`)
  const modB = await import(`../src/runtime-registry.mjs?inst=preset-${Date.now()}`)
  assert.notEqual(modA, modB)
  const sentinel = { id: 'rt-singleton-test' }
  modA.setActiveRuntime(sentinel)
  try {
    assert.equal(modB.getActiveRuntime(), sentinel)
  } finally {
    modB.clearActiveRuntime(sentinel)
  }
  assert.equal(modA.getActiveRuntime(), null)
})

test('v0.6.1 OBSERVATION_FIELDS includes energy/health, pollSeconds allows 0, reasoningEffort normalizes, and DashScope ASR sends Stardew hotwords', async () => {
  assert.equal(OBSERVATION_FIELDS.has('energy'), true)
  assert.equal(OBSERVATION_FIELDS.has('health'), true)

  const cfg = normalizeConfig({
    chat: { reasoningEffort: 'off' },
    game: { pollSeconds: 0, saveScreenshots: false },
  })
  assert.equal(cfg.chat.reasoningEffort, 'off')
  assert.equal(cfg.game.pollSeconds, 0)
  assert.equal(cfg.game.saveScreenshots, false)

  let capturedBody = null
  const adapter = getAsrProvider('dashscope')
  const text = await adapter.transcribe({
    wavBuffer: Buffer.from('RIFF0000WAVE'),
    asrConfig: { apiKey: 'sk-x', model: 'qwen3-asr-flash', language: 'zh' },
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body)
      return {
        ok: true,
        async text() {
          return JSON.stringify({ choices: [{ message: { content: '零颗心亲密度' } }] })
        },
      }
    },
  })
  assert.equal(text, '零颗心亲密度')
  assert.equal(capturedBody.messages[0].role, 'system')
  assert.match(capturedBody.messages[0].content, /阿比盖尔/)
  assert.equal(capturedBody.asr_options.language, 'zh')
})

test('extractScreenshotPng decodes real StarDojo MetaData.ViewportSize for arbitrary window sizes and detects all-zero buffer', () => {
  // Real StarDojo sends MetaData.ViewportSize = [w, h] (e.g. non-standard windowed 1916x1017 or 160x90)
  const w = 160
  const h = 92
  const rgba = Buffer.alloc(w * h * 4, 128)
  const shot = extractScreenshotPng({
    MetaData: { ViewportSize: [w, h] },
    ScreenShot: rgba.toString('base64'),
  })
  assert.ok(shot)
  assert.equal(shot.width, 80)
  assert.equal(shot.height, 46)
  assert.equal(shot.allZero, false)
  assert.ok(shot.png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))

  const blackShot = extractScreenshotPng({
    MetaData: { ViewportSize: [w, h] },
    ScreenShot: Buffer.alloc(w * h * 4, 0).toString('base64'),
  })
  assert.ok(blackShot)
  assert.equal(blackShot.allZero, true)
})

test('runHostVisionAnalysis surfaces DSH llm.stream finish error chunks instead of silent fallback and supports reasoningEffort off', async () => {
  let capturedOpts = null
  const fakeCtxErr = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async getModel() {
          return { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } }
        },
        async *stream(opts) {
          capturedOpts = opts
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'MODEL_NOT_FOUND', message: 'model glm-4.6-v not found' } },
          }
        },
      }
    },
  }
  await assert.rejects(
    () => runHostVisionAnalysis(fakeCtxErr, {
      attachment: { id: 'att-1' },
      question: '画面里有什么？',
      meta: { location: 'Mountain', game_clock_text: '第1年春16日 17:30' },
      modelSpec: 'zai/glm-4.6-v',
    }),
    /MODEL_NOT_FOUND.*glm-4\.6-v/,
  )
  assert.equal(capturedOpts.reasoningEffort, 'off')
  assert.equal(capturedOpts.maxTokens, 1024)
})

test('WinPlaybackClient.dispose() does not throw uncaught EPIPE when stdin fails during shutdown', () => {
  const client = new WinPlaybackClient({ platform: 'win32' })
  let killed = false
  let endedWith = ''
  client._proc = {
    killed: false,
    stdin: {
      destroyed: false,
      writable: true,
      end(data, cb) {
        endedWith = data
        cb?.(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      },
      write(_data, cb) {
        cb?.(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      },
    },
    kill() { killed = true },
  }
  assert.doesNotThrow(() => client.dispose())
  assert.equal(endedWith, 'QUIT\n')
  assert.equal(client._proc, null)
  assert.equal(killed, false)
})
