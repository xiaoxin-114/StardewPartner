import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { StardewRuntime } from '../src/companion-loop.mjs'
import { ConfigManager, DEFAULT_BASE_PERSONA, normalizeConfig, resolveBasePersona } from '../src/config.mjs'
import { apply as applyHostPlugin, resolveSupportedReasoningEffort } from '../src/index.mjs'
import { startStatusPanel } from '../src/status-panel.mjs'
import { Store } from '../src/store.mjs'
import { createStardewTools } from '../src/tools.mjs'
import { AsrClient } from '../src/voice/asr-client.mjs'
import { extractDashScopeAsrMeta, formatUserVocalToneHint, parseSenseVoiceTags } from '../src/voice/asr-providers.mjs'
import { DashScopeDuplexSession } from '../src/voice/dashscope-stream.mjs'
import { applyInlineEmotionTag, mapEmotionForProvider, resolveDashScopeModelProfile } from '../src/voice/emotion.mjs'
import { getTtsProvider } from '../src/voice/tts-providers.mjs'
import { VoiceController } from '../src/voice/voice-controller.mjs'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stardew-v080-'))
}

function makeFakeWs() {
  const sent = []
  let onTextCb = null
  let onBinaryCb = null
  let onCloseCb = null
  return {
    sent,
    ws: {
      onText(cb) { onTextCb = cb },
      onBinary(cb) { onBinaryCb = cb },
      onError() {},
      onClose(cb) { onCloseCb = cb },
      drainInitial() {},
      sendText(s) {
        const msg = JSON.parse(s)
        sent.push(msg)
        if (msg?.header?.action === 'run-task') {
          queueMicrotask(() => onTextCb?.(JSON.stringify({ header: { event: 'task-started' } })))
        } else if (msg?.header?.action === 'finish-task') {
          queueMicrotask(() => {
            onBinaryCb?.(Buffer.alloc(64, 1))
            onTextCb?.(JSON.stringify({ header: { event: 'task-finished' } }))
          })
        } else if (msg?.type === 'session.update') {
          queueMicrotask(() => onTextCb?.(JSON.stringify({ type: 'session.updated' })))
        } else if (msg?.type === 'input_text_buffer.commit') {
          queueMicrotask(() => {
            onTextCb?.(JSON.stringify({ type: 'response.audio.delta', delta: Buffer.alloc(64, 2).toString('base64') }))
            onTextCb?.(JSON.stringify({ type: 'response.done' }))
          })
        }
      },
      close() { onCloseCb?.({ code: 1000 }) },
    },
  }
}

test('Emotion engine: 3D acoustics + DashScope model-family profiles (qwen-audio-3.1, cosyvoice, realtime)', () => {
  const p31 = resolveDashScopeModelProfile('qwen-audio-3.1-tts-flash')
  assert.equal(p31.family, 'qwen-audio-3.1')
  assert.equal(p31.supportsFreeInstruction, true)
  assert.equal(p31.supportsInlineTags, true)

  const m31Excited = mapEmotionForProvider('dashscope', 'excited', {
    model: 'qwen-audio-3.1-tts-flash',
    intensity: 1.2,
    inlineTags: true,
  })
  assert.ok(m31Excited.rateDelta > 0.08)
  assert.ok(m31Excited.pitch > 1.05)
  assert.ok(m31Excited.volume > 55)
  assert.ok(m31Excited.instructions.includes('开心'))
  assert.equal(m31Excited.inlineTag, '[excited]')

  const m31NoTags = mapEmotionForProvider('dashscope', 'excited', {
    model: 'qwen-audio-3.1-tts-flash',
    inlineTags: false,
  })
  assert.equal(m31NoTags.inlineTag, '')

  const mGentle = mapEmotionForProvider('dashscope', 'gentle', {
    model: 'qwen-audio-3.1-tts-flash',
    intensity: 1.0,
  })
  assert.ok(mGentle.pitch < 1.0)
  assert.ok(mGentle.volume < 50)
  assert.ok(mGentle.rateDelta < 0)

  const mCosy = mapEmotionForProvider('dashscope', 'sympathetic', {
    model: 'cosyvoice-v3-flash',
    inlineTags: true,
  })
  assert.equal(mCosy.instructions, '你正在进行闲聊互动，你说话的情感是sad。')
  assert.equal(mCosy.inlineTag, '')

  const mRealtimePlain = mapEmotionForProvider('dashscope', 'excited', {
    model: 'qwen3-tts-flash-realtime',
  })
  assert.equal(mRealtimePlain.instructions, '')
  assert.ok(mRealtimePlain.pitch > 1.0)

  const mRealtimeInstruct = mapEmotionForProvider('dashscope', 'excited', {
    model: 'qwen3-tts-instruct-flash-realtime',
  })
  assert.ok(mRealtimeInstruct.instructions.includes('开心'))

  assert.equal(applyInlineEmotionTag('太棒了！', '[excited]'), '[excited]太棒了！')
  assert.equal(applyInlineEmotionTag('[excited]太棒了！', '[excited]'), '[excited]太棒了！')
})

test('DashScopeDuplexSession & single-shot TTS send 3D pitch/volume + model-specific instruction & once-only inline tag', async () => {
  const { sent, ws } = makeFakeWs()
  const pcmChunks = []
  const duplex = new DashScopeDuplexSession({
    ttsConfig: {
      provider: 'dashscope',
      apiKey: 'sk-test',
      model: 'qwen-audio-3.1-tts-flash',
      voice: 'longanhuan_v3.1',
      speed: 1.0,
      emotionIntensity: 1.0,
      emotionInlineTags: true,
    },
    emotion: 'playful',
    emotionEnabled: true,
    onPcmChunk: buf => pcmChunks.push(buf),
    wsFactory: async () => ws,
  })
  await duplex.start()
  duplex.pushText('哈哈又忘带水壶了吧，')
  duplex.pushText('赶紧回去拿呀！')
  const res = await duplex.finishInput()
  assert.equal(res.aborted, false)
  assert.ok(pcmChunks.length >= 1)

  const runTask = sent.find(m => m?.header?.action === 'run-task')
  assert.ok(runTask)
  assert.ok(runTask.payload.parameters.pitch > 1.0)
  assert.ok(runTask.payload.parameters.volume > 50)
  assert.ok(runTask.payload.parameters.instruction.includes('调侃'))

  const continues = sent.filter(m => m?.header?.action === 'continue-task').map(m => m.payload.input.text)
  assert.ok(continues[0].startsWith('[giggles]'))
  assert.equal(continues.slice(1).some(t => t.includes('[giggles]')), false)

  // Verify CosyVoice uses official fixed sentence template without inline tag
  const cosyMock = makeFakeWs()
  const dashAdapter = getTtsProvider('dashscope')
  const cosyRes = await dashAdapter.synthesize({
    text: '哎呀太可惜了。',
    ttsConfig: {
      provider: 'dashscope',
      apiKey: 'sk-test',
      model: 'cosyvoice-v3-flash',
      voice: 'longanyang',
      speed: 1.0,
      emotionIntensity: 1.0,
      emotionInlineTags: true,
    },
    emotion: 'sympathetic',
    emotionEnabled: true,
    wsFactory: async () => cosyMock.ws,
  })
  const cosyRun = cosyMock.sent.find(m => m?.header?.action === 'run-task')
  assert.equal(cosyRun.payload.parameters.instruction, '你正在进行闲聊互动，你说话的情感是sad。')
  assert.ok(cosyRun.payload.parameters.pitch < 1.0)
  assert.ok(cosyRun.payload.parameters.volume < 50)
  const cosyText = cosyMock.sent.find(m => m?.header?.action === 'continue-task')?.payload?.input?.text
  assert.equal(cosyText, '哎呀太可惜了。')
  assert.equal(cosyRes.appliedParams.inlineTag, '')
})

test('ASR emotion parsing: Bailian qwen3-asr-flash annotations & SenseVoiceSmall tags + VoiceController propagation', async () => {
  // 1. SenseVoiceSmall tag parser
  const sv = parseSenseVoiceTags('<|zh|><|HAPPY|><|LAUGHTER|><|woitn|>今天钓到传说鱼啦！')
  assert.equal(sv.text, '今天钓到传说鱼啦！')
  assert.equal(sv.emotion, 'happy')
  assert.deepEqual(sv.audioEvents, ['laughter'])
  assert.equal(sv.language, 'zh')
  assert.equal(formatUserVocalToneHint(sv), '[玩家语气：开心，带笑声]')
  assert.equal(formatUserVocalToneHint({ emotion: 'neutral', audioEvents: [] }), '')

  // 2. Bailian qwen3-asr-flash compatible-mode & native output annotations
  const metaCompat = extractDashScopeAsrMeta({
    choices: [{
      message: {
        content: '又在矿洞里晕倒了',
        annotations: [{ type: 'audio_info', language: 'zh', emotion: 'sad' }],
      },
    }],
  })
  assert.equal(metaCompat.emotion, 'sad')
  assert.equal(metaCompat.language, 'zh')

  const metaNative = extractDashScopeAsrMeta({
    output: {
      choices: [{
        message: {
          content: [{ text: '哇发财了' }],
          annotations: [{ type: 'audio_info', language: 'zh', emotion: 'surprised' }],
        },
      }],
    },
  })
  assert.equal(metaNative.emotion, 'surprised')

  // 3. AsrClient.transcribePcm16Detailed with Bailian dashscope response
  const asrClient = new AsrClient({
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: '太气人了又忘了带水壶',
          annotations: [{ type: 'audio_info', language: 'zh', emotion: 'angry' }],
        },
      }],
    }), { status: 200 }),
  })
  const pcm = Buffer.alloc(16000)
  const detailed = await asrClient.transcribePcm16Detailed(pcm, {
    provider: 'dashscope',
    apiKey: 'sk-dash',
    model: 'qwen3-asr-flash',
  })
  assert.equal(detailed.text, '太气人了又忘了带水壶')
  assert.equal(detailed.emotion, 'angry')
  assert.equal(formatUserVocalToneHint(detailed), '[玩家语气：生气/急躁]')

  // 4. DashScope qwen-audio-3.1-asr-flash routes automatically to native multimodal-generation HTTP endpoint
  const nativeCalls = []
  const asr31Client = new AsrClient({
    fetchImpl: async (url, init) => {
      nativeCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({
        output: {
          choices: [{
            message: {
              role: 'assistant',
              content: [{ text: '帮我看看明天是不是阿比盖尔生日' }],
              annotations: [{ type: 'audio_info', language: 'zh', emotion: 'happy' }],
            },
          }],
        },
      }), { status: 200 })
    },
  })
  const res31 = await asr31Client.transcribePcm16Detailed(pcm, {
    provider: 'dashscope',
    apiKey: 'sk-dash',
    model: 'qwen-audio-3.1-asr-flash',
    language: 'zh',
  })
  assert.equal(nativeCalls.length, 1)
  assert.equal(nativeCalls[0].url, 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation')
  assert.equal(nativeCalls[0].headers['X-DashScope-SSE'], 'disable')
  assert.equal(nativeCalls[0].body.model, 'qwen-audio-3.1-asr-flash')
  assert.equal(nativeCalls[0].body.input.messages[0].role, 'system')
  assert.ok(nativeCalls[0].body.input.messages[1].content[0].audio.startsWith('data:audio/wav;base64,'))
  assert.equal(nativeCalls[0].body.parameters.format, 'wav')
  assert.equal(nativeCalls[0].body.parameters.sample_rate, 16000)
  assert.equal(nativeCalls[0].body.parameters.asr_options.enable_itn, true)
  assert.equal(res31.text, '帮我看看明天是不是阿比盖尔生日')
  assert.equal(res31.emotion, 'happy')

  // 5. VoiceController propagates userEmotion to onUserUtterance & status()
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({
      dataDir: dir,
      pluginOverrides: {
        voice: {
          enabled: true,
          wakeWord: { enabled: false },
          pushToTalk: { enabled: true },
          asr: { provider: 'dashscope', apiKey: 'sk-dash', model: 'qwen3-asr-flash' },
        },
      },
    })
    let receivedMeta = null
    const vc = new VoiceController({
      configManager: cm,
      asrClient,
      ttsPlayer: { isSpeaking: false, stop() {}, dispose() {}, speak: async () => ({ spoken: true }) },
      platform: 'linux',
      onUserUtterance: async (_cmd, meta) => { receivedMeta = meta },
    })
    await vc.processUtterancePcm(pcm, { source: 'ptt', requireWakeWord: false })
    assert.equal(receivedMeta?.userEmotion, 'angry')
    assert.equal(vc.status().last_user_emotion, 'angry')
    assert.equal(vc.status().last_user_emotion_label, '生气/急躁')
    vc.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Editable default basePersona, deduplicated cordis.patch.yml, 9 core tools, and panel API', async () => {
  // 9 core tools (stardew_wiki_* removed)
  const tools = createStardewTools({})
  assert.equal(tools.length, 9)
  assert.equal(tools.some(t => t.name.startsWith('stardew_wiki_')), false)

  // cordis.patch.yml aligns with official tool-web & uses dynamic {{stardew_base_persona}}
  const patchYml = fs.readFileSync(path.resolve('cordis.patch.yml'), 'utf8')
  assert.ok(patchYml.includes('{{stardew_base_persona}}'))
  assert.ok(patchYml.includes('{{stardew_persona_addon}}'))
  assert.ok(patchYml.includes('- id: tool-web'))
  assert.ok(patchYml.includes('searchTimeoutMs: 60000'))
  assert.equal(patchYml.includes('stardew_wiki_'), false)

  // Config normalization & resolveBasePersona
  assert.equal(resolveBasePersona({}), DEFAULT_BASE_PERSONA)
  assert.equal(resolveBasePersona({ basePersona: '自定义星露谷搭子人设' }), '自定义星露谷搭子人设')
  assert.equal(normalizeConfig({ chat: { basePersona: DEFAULT_BASE_PERSONA } }).chat.basePersona, '')
  assert.equal(normalizeConfig({}).voice.emotion.inlineTags, true)
  assert.equal(normalizeConfig({}).voice.emotion.asrEmotionEnabled, true)

  // Status panel serves default_base_persona & persists new toggles
  const dir = makeTempDir()
  try {
    const cm = new ConfigManager({ dataDir: dir })
    const store = new Store(path.join(dir, 'test.sqlite3'))
    const runtime = new StardewRuntime({
      configManager: cm,
      store,
      game: { reachable: async () => false, identity: () => ({ status: 'offline', directory_name: null }) },
    })
    const panel = await startStatusPanel(runtime, { host: '127.0.0.1', port: 0 })
    try {
      const s1 = await (await fetch(`${panel.url}/api/status`)).json()
      assert.equal(s1.default_base_persona, DEFAULT_BASE_PERSONA)
      const saveRes = await (await fetch(`${panel.url}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat: { basePersona: '我是东北口音星露谷陪玩搭子' },
          voice: { emotion: { inlineTags: false, asrEmotionEnabled: false } },
        }),
      })).json()
      assert.equal(saveRes.ok, true)
      assert.equal(cm.get().chat.basePersona, '我是东北口音星露谷陪玩搭子')
      assert.equal(cm.get().voice.emotion.inlineTags, false)
      assert.equal(cm.get().voice.emotion.asrEmotionEnabled, false)
    } finally {
      await panel.close()
      runtime.dispose()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('reasoningEffort uses agent.model.select() via llm.listModels() before step preparation and never mutates agent/request', async () => {
  // 1. resolveSupportedReasoningEffort supports real DSH llm.listModels(provider)
  const fakeLlm = {
    async listModels(provider) {
      if (provider === 'zai') {
        return [{ id: 'glm-5.3-flash', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } }]
      }
      if (provider === 'deepseek-official') {
        return [{ id: 'deepseek-v4-flash', reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } }]
      }
      return []
    },
  }
  assert.equal(await resolveSupportedReasoningEffort(fakeLlm, 'zai', 'glm-5.3-flash', 'off'), 'low')
  assert.equal(await resolveSupportedReasoningEffort(fakeLlm, 'deepseek-official', 'deepseek-v4-flash', 'off'), 'off')
  assert.equal(await resolveSupportedReasoningEffort(fakeLlm, 'zai', 'glm-5.3-flash', 'minimal'), null)

  // 2. Host plugin applies reasoningEffort via agent.model.select() and NEVER mutates reasoningEffort in agent/request
  const dir = makeTempDir()
  try {
    const listeners = new Map()
    const teardowns = []
    const modelSelections = []
    let currentSelection = { provider: 'zai', model: 'glm-5.3-flash', reasoningEffort: 'high' }
    const agent = {
      id: 'sess-effort-1',
      status: 'idle',
      session: { header: { id: 'sess-effort-1', agentPreset: 'stardew-partner' } },
      model: {
        current: () => ({ ...currentSelection }),
        select: (sel) => {
          modelSelections.push(sel)
          currentSelection = { ...sel }
        },
      },
      inject() {},
      followup() {},
    }
    const ctx = {
      agents: { get: () => agent, list: () => [agent], create: async () => agent },
      get: name => (name === 'llm' ? fakeLlm : undefined),
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
      },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') teardowns.push(d)
      },
    }
    try {
      applyHostPlugin(ctx, {
        dataDir: dir,
        chat: { temperature: 0.6, reasoningEffort: 'off' },
        panel: { enabled: false },
      })
      // Allow async bindStardewAgent -> syncAgentReasoningEffort to settle
      await new Promise(r => setTimeout(r, 20))
      assert.equal(modelSelections.length, 1)
      assert.deepEqual(modelSelections[0], { provider: 'zai', model: 'glm-5.3-flash', reasoningEffort: 'low' })

      // Verify agent/request keeps base.reasoningEffort completely untouched (no DSH step-preparation violation!)
      const reqHandler = listeners.get('agent/request')[0]
      const out = await reqHandler({ agent }, async () => ({
        provider: 'zai',
        model: 'glm-5.3-flash',
        reasoningEffort: 'low',
      }))
      assert.equal(out.temperature, 0.6)
      assert.equal(out.reasoningEffort, 'low')
    } finally {
      for (const d of teardowns) d()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
