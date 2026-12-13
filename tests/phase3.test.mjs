import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ConfigManager } from '../src/config.mjs'
import { AsrClient } from '../src/voice/asr-client.mjs'
import { buildEdgeSsml, generateSecMsGecV2 } from '../src/voice/edge-tts.mjs'
import { inferSpeechEmotion, mapEmotionForProvider } from '../src/voice/emotion.mjs'
import { SentenceChunker } from '../src/voice/stream-speaker.mjs'
import { TtsPlayer } from '../src/voice/tts-player.mjs'
import { getTtsProvider, listTtsProviders, registerTtsProvider } from '../src/voice/tts-providers.mjs'
import { VoiceController } from '../src/voice/voice-controller.mjs'

function makeTempDir(prefix = 'stardew-p3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeLoudPcm(durationMs = 500) {
  const samples = Math.floor((16000 * durationMs) / 1000)
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((i / 16000) * Math.PI * 2 * 440) * 10000), i * 2)
  }
  return buf
}

test('Emotion engine infers non-invasive emotion from game state, text, and persona style', () => {
  // Late night past 00:30 AM -> urgent
  const late = inferSpeechEmotion({
    text: '你现在在农场门口。',
    gameObservation: { data: { game_clock: { time_hhmm: 2440 } } },
    personaStyle: 'casual',
  })
  assert.equal(late.emotion, 'urgent')
  assert.equal(late.reason, 'game_late_night')

  // Low health in mines -> urgent
  const lowHp = inferSpeechEmotion({
    text: '背包里还有两个奶酪。',
    gameObservation: { data: { health: 20, max_health: 100 } },
    personaStyle: 'warm',
  })
  assert.equal(lowHp.emotion, 'urgent')
  assert.equal(lowHp.reason, 'game_low_health')

  // Celebration text -> excited
  const win = inferSpeechEmotion({ text: '太棒了，这波大丰收直接发财！', personaStyle: 'casual' })
  assert.equal(win.emotion, 'excited')

  // Rainy ambiance -> gentle
  const rain = inferSpeechEmotion({
    text: '今天去铁匠铺升级水壶正好。',
    gameObservation: { data: { weather: 'rainy', game_clock: { time_hhmm: 1000 } } },
    personaStyle: 'casual',
  })
  assert.equal(rain.emotion, 'gentle')

  // Provider mappings
  const doubaoExcited = mapEmotionForProvider('doubao', 'excited', { intensity: 1.0 })
  assert.equal(doubaoExcited.emotion, 'happy')
  assert.ok(doubaoExcited.emotion_scale >= 4)

  const openaiGentle = mapEmotionForProvider('openai', 'gentle', { intensity: 1.0 })
  assert.ok(openaiGentle.instructions.includes('温柔'))

  const sysDegrade = mapEmotionForProvider('system', 'urgent', { intensity: 1.0 })
  assert.ok(sysDegrade.rateDelta > 0)
})

test('SentenceChunker streams sentences incrementally and flushes trailing text', () => {
  const chunker = new SentenceChunker({ minChars: 6, maxSoftChars: 24 })
  assert.deepEqual(chunker.push('你现在有'), [])
  assert.deepEqual(chunker.push(' 3200 金币。'), ['你现在有 3200 金币。'])
  assert.deepEqual(chunker.push('如果打算买鸡舍，'), [])
  const mid = chunker.push('建议先把木材攒够三百块再去找罗宾，这样一次就能搞定')
  assert.equal(mid.length, 2)
  assert.ok(mid[0].includes('鸡舍'))
  assert.ok(mid[1].includes('罗宾'))
  const tail = chunker.flush()
  assert.equal(tail.length, 1)
  assert.ok(tail[0].includes('一次就能搞定'))
})

test('Edge-TTS V2 token format & SSML builder escape XML safely', () => {
  const token = generateSecMsGecV2(1796990000)
  assert.match(token, /^[0-9A-F]{16}-[0-9A-F]{64}$/)
  const ssml = buildEdgeSsml({
    text: '金币 > 4000 & 买 <鸡舍>',
    voice: 'zh-CN-XiaoxiaoNeural',
    speed: 1.15,
    pitchHz: 4,
  })
  assert.ok(ssml.includes('zh-CN-XiaoxiaoNeural'))
  assert.ok(ssml.includes("rate='+15%'"))
  assert.ok(ssml.includes("pitch='+4Hz'"))
  assert.ok(ssml.includes('&amp;'))
  assert.ok(ssml.includes('&lt;鸡舍&gt;'))
})

test('Multi-vendor TTS adapters support Doubao V1/V3, DashScope Qwen-TTS, OpenAI instructions, and custom providers', async () => {
  // 1. Doubao V1 with native emotion & emotion_scale
  let doubaoV1Body = null
  const v1 = await getTtsProvider('doubao').synthesize({
    text: '恭喜发财，大丰收啦！',
    emotion: 'excited',
    emotionEnabled: true,
    ttsConfig: {
      doubaoApiVersion: 'v1',
      appId: 'app-123',
      apiKey: 'tok-xyz',
      cluster: 'volcano_tts',
      voice: 'zh_female_shuangkuaisisi_moon_bigtts',
      format: 'mp3',
      speed: 1.0,
    },
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://openspeech.bytedance.com/api/v1/tts')
      assert.equal(init.headers.Authorization, 'Bearer;tok-xyz')
      doubaoV1Body = JSON.parse(init.body)
      return new Response(JSON.stringify({ code: 3000, data: Buffer.from('FAKE_MP3').toString('base64') }), { status: 200 })
    },
  })
  assert.equal(v1.provider, 'doubao')
  assert.equal(v1.audio.toString('utf8'), 'FAKE_MP3')
  assert.equal(doubaoV1Body.audio.emotion, 'happy')
  assert.ok(doubaoV1Body.audio.emotion_scale >= 4)

  // 2. Doubao V3 NDJSON chunk concatenation
  const v3 = await getTtsProvider('doubao').synthesize({
    text: '测试 V3 豆包语音',
    emotion: 'gentle',
    emotionEnabled: true,
    ttsConfig: {
      doubaoApiVersion: 'v3',
      appId: 'app-123',
      apiKey: 'key-v3',
      resourceId: 'seed-tts-2.0',
      voice: 'zh_female_shuangkuaisisi_moon_bigtts',
    },
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://openspeech.bytedance.com/api/v3/tts/unidirectional')
      assert.equal(init.headers['X-Api-Resource-Id'], 'seed-tts-2.0')
      const body = JSON.parse(init.body)
      assert.equal(body.req_params.audio_params.emotion, 'gentle')
      const ndjson = [
        JSON.stringify({ code: 0, data: Buffer.from('CHUNK1_').toString('base64') }),
        JSON.stringify({ code: 0, data: Buffer.from('CHUNK2').toString('base64') }),
        JSON.stringify({ code: 20000000 }),
      ].join('\n')
      return new Response(ndjson, { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.equal(v3.audio.toString('utf8'), 'CHUNK1_CHUNK2')

  // 3. DashScope Qwen-TTS URL download flow
  const ds = await getTtsProvider('dashscope').synthesize({
    text: '百炼语音测试',
    emotion: 'neutral',
    emotionEnabled: true,
    ttsConfig: { apiKey: 'dsk-test', model: 'qwen3-tts-flash', voice: 'Cherry' },
    fetchImpl: async (url) => {
      if (String(url).includes('multimodal-generation')) {
        return new Response(JSON.stringify({ output: { audio: { url: 'https://cdn.example/out.wav' } } }), { status: 200 })
      }
      assert.equal(String(url), 'https://cdn.example/out.wav')
      return new Response(Buffer.from('RIFF_WAV_DATA'), { status: 200 })
    },
  })
  assert.equal(ds.provider, 'dashscope')
  assert.equal(ds.format, 'wav')
  assert.equal(ds.audio.toString('utf8'), 'RIFF_WAV_DATA')

  // 3b. DashScope Inference WSS protocol (`qwen-audio-3.1-tts-flash` & `cosyvoice-*`: run-task -> task-started -> continue-task -> finish-task)
  const sentFrames = []
  const dsWss = await getTtsProvider('dashscope').synthesize({
    text: '百炼 Qwen-Audio 3.1 WSS 测试',
    emotion: 'excited',
    emotionEnabled: true,
    ttsConfig: { apiKey: 'dsk-wss', model: 'qwen-audio-3.1-tts-flash', voice: 'longanhuan_v3.1', format: 'mp3' },
    wsFactory: async (url, opts) => {
      assert.equal(url, 'wss://dashscope.aliyuncs.com/api-ws/v1/inference')
      assert.equal(opts.headers.Authorization, 'Bearer dsk-wss')
      const listeners = { text: [], binary: [], close: [], error: [] }
      return {
        onText: fn => listeners.text.push(fn),
        onBinary: fn => listeners.binary.push(fn),
        onClose: fn => listeners.close.push(fn),
        onError: fn => listeners.error.push(fn),
        close() {},
        drainInitial() {},
        sendText(str) {
          const msg = JSON.parse(str)
          sentFrames.push(msg)
          if (msg.header.action === 'run-task') {
            setTimeout(() => {
              for (const fn of listeners.text) fn(JSON.stringify({ header: { event: 'task-started', task_id: msg.header.task_id } }))
            }, 2)
          } else if (msg.header.action === 'finish-task') {
            setTimeout(() => {
              for (const fn of listeners.binary) fn(Buffer.from('COSY_MP3_1'))
              for (const fn of listeners.binary) fn(Buffer.from('_PART2'))
              for (const fn of listeners.text) fn(JSON.stringify({ header: { event: 'task-finished', task_id: msg.header.task_id } }))
            }, 2)
          }
        },
      }
    },
  })
  assert.equal(dsWss.provider, 'dashscope')
  assert.equal(dsWss.format, 'mp3')
  assert.equal(dsWss.audio.toString('utf8'), 'COSY_MP3_1_PART2')
  assert.deepEqual(sentFrames.map(f => f.header.action), ['run-task', 'continue-task', 'finish-task'])
  assert.equal(sentFrames[0].payload.model, 'qwen-audio-3.1-tts-flash')
  assert.equal(sentFrames[0].payload.parameters.voice, 'longanhuan_v3.1')
  assert.equal(sentFrames[0].payload.parameters.sample_rate, 24000)

  // 3c. DashScope Realtime WSS protocol (`qwen3-tts-flash-realtime` -> session.created -> session.update -> append/commit -> response.audio.delta -> WAV)
  const rtSent = []
  const dsRt = await getTtsProvider('dashscope').synthesize({
    text: '百炼 Qwen3-TTS Realtime 测试',
    emotion: 'gentle',
    emotionEnabled: true,
    ttsConfig: { apiKey: 'dsk-rt', model: 'qwen3-tts-flash-realtime', voice: 'Cherry', speed: 1.0 },
    wsFactory: async (url, opts) => {
      assert.equal(url, 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-tts-flash-realtime')
      assert.equal(opts.headers.Authorization, 'Bearer dsk-rt')
      const listeners = { text: [], binary: [], close: [], error: [] }
      return {
        onText: fn => listeners.text.push(fn),
        onBinary: fn => listeners.binary.push(fn),
        onClose: fn => listeners.close.push(fn),
        onError: fn => listeners.error.push(fn),
        close() {},
        drainInitial() {
          setTimeout(() => {
            for (const fn of listeners.text) fn(JSON.stringify({ type: 'session.created' }))
          }, 2)
        },
        sendText(str) {
          const ev = JSON.parse(str)
          rtSent.push(ev)
          if (ev.type === 'session.update') {
            setTimeout(() => {
              for (const fn of listeners.text) fn(JSON.stringify({ type: 'session.updated' }))
            }, 2)
          } else if (ev.type === 'input_text_buffer.commit') {
            setTimeout(() => {
              const pcm = Buffer.alloc(4800, 0x11)
              for (const fn of listeners.text) {
                fn(JSON.stringify({ type: 'response.audio.delta', delta: pcm.toString('base64') }))
                fn(JSON.stringify({ type: 'response.done' }))
              }
            }, 2)
          }
        },
      }
    },
  })
  assert.equal(dsRt.provider, 'dashscope')
  assert.equal(dsRt.format, 'wav')
  assert.equal(dsRt.audio.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(dsRt.audio.readUInt32LE(24), 24000) // 24kHz WAV header
  assert.deepEqual(rtSent.map(e => e.type), ['session.update', 'input_text_buffer.append', 'input_text_buffer.commit'])
  assert.equal(rtSent[0].session.voice, 'Cherry')

  // 4. OpenAI gpt-4o-mini-tts sends dynamic `instructions`
  let oaBody = null
  await getTtsProvider('openai').synthesize({
    text: '快两点了！',
    emotion: 'urgent',
    emotionEnabled: true,
    ttsConfig: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-oa', model: 'gpt-4o-mini-tts', voice: 'coral' },
    fetchImpl: async (_url, init) => {
      oaBody = JSON.parse(init.body)
      return new Response(Buffer.from('OA_MP3'), { status: 200 })
    },
  })
  assert.ok(oaBody.instructions.includes('紧迫'))

  // 5. Custom provider registration extensibility
  registerTtsProvider('custom-test', {
    label: 'Custom Test',
    supportsEmotion: false,
    requiresApiKey: false,
    async synthesize() { return { audio: Buffer.from('CUSTOM'), format: 'mp3', provider: 'custom-test' } },
  })
  assert.ok(listTtsProviders().some(p => p.id === 'custom-test'))
})

test('Multi-vendor ASR supports Doubao Flash ASR and DashScope Qwen3-ASR chat/completions input_audio', async () => {
  const client = new AsrClient({
    fetchImpl: async (url, init) => {
      if (String(url).includes('openspeech.bytedance.com')) {
        assert.equal(init.headers['X-Api-Access-Key'], 'db-token')
        return new Response(JSON.stringify({ result: { text: '豆包识别结果' } }), { status: 200 })
      }
      assert.equal(String(url), 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
      const body = JSON.parse(init.body)
      assert.equal(body.model, 'qwen3-asr-flash')
      const userMsg = body.messages.find(m => m.role === 'user')
      assert.ok(userMsg.content[0].input_audio.data.startsWith('data:audio/wav;base64,'))
      return new Response(JSON.stringify({ choices: [{ message: { content: '百炼识别结果' } }] }), { status: 200 })
    },
  })
  const r1 = await client.transcribePcm16(makeLoudPcm(500), { provider: 'doubao', apiKey: 'db-token', appId: 'app1' })
  assert.equal(r1, '豆包识别结果')
  const r2 = await client.transcribePcm16(makeLoudPcm(500), { provider: 'dashscope', apiKey: 'dsk-1' })
  assert.equal(r2, '百炼识别结果')
})

test('VoiceController streams sentences incrementally with persona-coupled voice & barge-in cancellation', async () => {
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    cm.update({
      chat: { personaStyle: 'banter' },
      voice: {
        enabled: true,
        speakReplies: true,
        streamingTts: true,
        linkPersonaVoice: true,
        emotion: { enabled: true, intensity: 1.0 },
        tts: { provider: 'edge' },
      },
    })

    const spokenCalls = []
    let stoppedCount = 0
    const fakeTts = {
      isSpeaking: false,
      stop() {
        stoppedCount += 1
        this.isSpeaking = false
      },
      async playChime() {},
      async speak(text, ttsCfg, opts) {
        this.isSpeaking = true
        spokenCalls.push({ text, voice: ttsCfg.edgeVoice, emotion: opts.emotion })
        this.isSpeaking = false
        return { spoken: true, aborted: false, provider: 'edge', emotion: opts.emotion }
      },
    }

    const vc = new VoiceController({
      configManager: cm,
      getContext: () => ({ gameObservation: { data: { game_clock: { time_hhmm: 2440 } } }, personaStyle: 'banter' }),
      ttsPlayer: fakeTts,
      platform: 'linux',
    })
    vc.start()

    // Stream deltas incrementally: sentence 1 speaks before turn ends!
    vc.beginStreamTurn('turn-1')
    vc.pushStreamDelta('turn-1', '好家伙，都快两点了还在下矿！')
    await new Promise(r => setTimeout(r, 15))
    assert.equal(spokenCalls.length, 1)
    assert.equal(spokenCalls[0].voice, 'zh-CN-YunxiNeural') // coupled with 'banter' persona
    assert.equal(spokenCalls[0].emotion, 'urgent') // inferred from late-night game state & text

    vc.pushStreamDelta('turn-1', '赶紧回家睡觉吧')
    await vc.endStreamTurn('turn-1', { hasToolCall: false, fullText: '...', openFollowUp: true })
    assert.equal(spokenCalls.length, 2)
    assert.equal(spokenCalls[1].text, '赶紧回家睡觉吧')

    // PTT press cancels an active stream turn immediately (barge-in)
    vc.beginStreamTurn('turn-2')
    fakeTts.isSpeaking = true
    vc.handlePttSignal(true, 'hotkey')
    assert.equal(stoppedCount, 1)
    vc.pushStreamDelta('turn-2', '这句被打断了绝对不应该念出来。')
    const endRes = await vc.endStreamTurn('turn-2', { hasToolCall: false, fullText: '被取消', openFollowUp: false })
    assert.equal(endRes.aborted, true)
    assert.equal(spokenCalls.length, 2)

    vc.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('TtsPlayer supports parallel pre-fetch ordering and stop() cancels queued items', async () => {
  const player = new TtsPlayer({
    platform: 'linux',
    fetchImpl: async () => new Response(Buffer.from('AUDIO'), { status: 200 }),
  })
  const p1 = player.speak('第一句。', { provider: 'openai', baseUrl: 'http://127.0.0.1:9/v1' })
  const p2 = player.speak('第二句。', { provider: 'openai', baseUrl: 'http://127.0.0.1:9/v1' })
  player.stop()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.aborted, true)
  assert.equal(r2.aborted, true)
})
