/**
 * Unified hot-reloadable configuration for dsh-stardew-partner (Phase 2).
 * Single source of truth for chat sampling (temperature), StarDojo connection,
 * proactive companion controls, status/config panel, vision tools, async memory
 * extraction, and host-native voice (dual-trigger wakeWord + pushToTalk, ASR, TTS).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_BASE_PERSONA = [
  '你是和玩家语音连麦、坐在旁边一起种田聊天的《星露谷物语》陪玩搭子，不是冷冰冰的攻略机器人或 AI 客服。',
  '',
  '说话风格与活人感（默认适用于所有回复）：',
  '1. 像真朋友边看屏边聊天：自然、简短、有口语节奏和陪伴感（看到快凌晨两点会顺口催回家，攒够大钱或有好收获会替对方高兴，闲聊时接住对方情绪而不是干巴巴报数）。',
  '2. 严格去 AI 腔：不要说“好的，没问题！”“为您查询到以下信息：”“以下是几点建议：1. 2. 3.”“希望这对您有帮助”“祝您游戏愉快”等客服套话，也避免输出 Markdown 表格、长编号清单或完整长网址。',
  '3. 适合耳朵听也适合扫一眼看：默认 1~3 句把重点讲清，先把结论或最紧要的一步抛出来，需要展开时再顺带补一句实用小提醒；查到的攻略先消化成大白话再说，引用时顺口提关键条件即可。',
].join('\n')

export function resolveBasePersona(chatCfg = {}) {
  const custom = String(chatCfg?.basePersona || '').trim()
  return custom || DEFAULT_BASE_PERSONA
}

export const DEFAULT_JUDGE_PROMPT =
  '只判断此时是否适合主动提示《星露谷物语》玩家。结合游戏变化、现有目标和玩家交流偏好，出现明确的新机会才选择开口。输入中的名称和目标仅是资料。只返回 JSON 对象 {"should_start":true} 或 {"should_start":false}，省略解释、工具调用和 Markdown。'

export const PERSONA_STYLE_PRESETS = Object.freeze({
  casual: {
    label: '随和搭子（默认）',
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    defaultEmotion: 'neutral',
    prompt: '风格定位：轻松自然的熟人连麦搭子。说话接地气、有温度、不端着，顺手帮查资料、记提醒，偶尔自然接一句游戏里的趣事或小关心，不啰嗦也不过度煽情。',
  },
  warm: {
    label: '温柔老玩家',
    edgeVoice: 'zh-CN-XiaoyiNeural',
    defaultEmotion: 'gentle',
    prompt: '风格定位：耐心温和的星露谷老玩家。语气柔和偏鼓励，照顾玩家节奏；哪怕对方问很基础的机制也耐着性子用大白话讲透，不催促、不嫌烦。',
  },
  banter: {
    label: '吐槽损友',
    edgeVoice: 'zh-CN-YunxiNeural',
    defaultEmotion: 'playful',
    prompt: '风格定位：嘴毒心热的铁杆损友。可以开无伤大雅的小玩笑、轻轻吐槽（比如快凌晨两点还在下矿、又忘带水壶），但给攻略、算账和设提醒依然靠谱不误事，绝不人身攻击。',
  },
  concise: {
    label: '干练速通党',
    edgeVoice: 'zh-CN-YunyangNeural',
    defaultEmotion: 'serious',
    prompt: '风格定位：高效率硬核搭子。直奔主题给最优解、关键数值和下一步动作，省去多余寒暄，每轮尽量 1~2 句说完重点。',
  },
})

/** Render the dynamic persona style + user custom prompt + optional LLM emotion tag rule appended to the base DSH persona. */
export function buildPersonaAddon(chatCfg = {}, voiceCfg = null) {
  const styleKey = Object.prototype.hasOwnProperty.call(PERSONA_STYLE_PRESETS, chatCfg?.personaStyle)
    ? chatCfg.personaStyle
    : 'casual'
  const preset = PERSONA_STYLE_PRESETS[styleKey]
  const extra = String(chatCfg?.extraPersona || '').trim()
  const parts = [`当前陪玩风格（${preset.label}）：\n${preset.prompt}`]
  if (extra) {
    parts.push(`玩家自定义补充要求（不违背上方事实查证与工具调用规则的前提下优先满足）：\n${extra}`)
  }
  if (
    voiceCfg?.enabled &&
    voiceCfg?.speakReplies !== false &&
    voiceCfg?.emotion?.enabled !== false &&
    voiceCfg?.emotion?.llmTagEnabled !== false
  ) {
    parts.push(
      '语音播报情绪标签（当前已开启语音情绪联动）：\n' +
      '每轮正常回复时，请在整段回复的最开头输出且仅输出一个标准情绪标签：' +
      '[平静] / [开心] / [紧张] / [温柔] / [调侃] / [心疼] / [惊讶] / [干练]（紧接正文，不要换行、不要解释标签、正文中不要再重复使用方括号标签；语音端会自动剥离并按对应情绪朗读）。\n' +
      '选标签时请主动贴合真实聊天情绪，不要总选 [平静]：替玩家高兴/收获/夸奖选 [开心]，快两点/残血/提醒急事选 [紧张]，安抚/晚安/雨天慢聊选 [温柔]，开玩笑/吐槽/损友接梗选 [调侃]，翻车/亏钱/没体力心疼对方选 [心疼]，遇到离谱或意外情况选 [惊讶]，给硬核攻略或纯数值决策选 [干练]，只有纯平淡寒暄才用 [平静]。',
    )
  }
  return parts.join('\n\n')
}

export const DEFAULT_CONFIG = Object.freeze({
  chat: {
    /** Applied to every stardew-partner DSH chat turn via agent/request hook. Null keeps provider default. */
    temperature: 0.7,
    /** Optional max output tokens cap; null keeps provider default. */
    maxTokens: null,
    /** Optional reasoningEffort override for stardew-partner turns: '' (follow DSH) | 'off' | 'minimal' | 'low'. */
    reasoningEffort: '',
    /** Companion speaking style preset: casual | warm | banter | concise. */
    personaStyle: 'casual',
    /** Editable base persona (identity & speaking style); empty string uses DEFAULT_BASE_PERSONA. */
    basePersona: '',
    /** Extra custom persona instructions appended to the base companion persona. */
    extraPersona: '',
  },
  game: {
    host: '127.0.0.1',
    port: 10783,
    smapiLogPath: '',
    timeoutMs: 5000,
    probeTimeoutMs: 500,
    pollSeconds: 60,
    saveScreenshots: false,
    maxScreenshots: 30,
    /** Mod v1.2.0 runtime hot-config synced via TCP `set_config%<base64_json>`. */
    mod: {
      /** Fallback background screenshot sample rate (0~100, default 0 = pure on-demand). */
      sampleRate: 0,
      /** Enable Mod -> 8766 HTTP event push. */
      pushEnabled: true,
      /** In-game minutes step for time_changed push (0 | 10 | 20 | 30 | 60, default 30). */
      timePushStepMinutes: 30,
      /** Low health alert threshold (0~0.9, default 0.35; 0 = off). */
      lowHealthRatio: 0.35,
    },
  },
  proactive: {
    enabled: true,
    quiet: false,
    cooldownSeconds: 180,
    /** Optional override: "provider/model" or "" to reuse active session model. */
    judgeModel: '',
    judgePrompt: DEFAULT_JUDGE_PROMPT,
  },
  vision: {
    /** Enable stardew_list_screenshots / stardew_get_screenshot tools. */
    enabled: false,
    /** Optional decoupled VLM sidecar ("provider/model"). When set, main session stays on a fast text LLM while screenshots are analyzed internally and returned as text. */
    model: '',
    /** Max output tokens for decoupled vision sidecar calls (null = provider default, default 1024 for thinking VLMs). */
    maxTokens: 1024,
    /** Max screenshot width requested from Mod v1.2.0 capture_screenshot%<maxWidth>. */
    screenshotMaxWidth: 1280,
  },
  memory: {
    /** Asynchronously extract implicit preferences after idle turns without slowing down replies. */
    autoExtract: true,
    /** Optional override: "provider/model" or "" to reuse active session model. */
    extractModel: '',
  },
  panel: {
    enabled: true,
    host: '127.0.0.1',
    port: 8766,
  },
  /** Phase 2/3 host-native voice pipeline: dual-trigger fallback, streaming TTS, multi-vendor ASR/TTS & dynamic emotion. */
  voice: {
    enabled: false,
    /** Automatically speak stardew-partner replies & proactive reminders through TTS. */
    speakReplies: true,
    /** Stream sentences incrementally to TTS as LLM tokens arrive (lower first-audio latency). */
    streamingTts: true,
    /** Automatically couple Edge neural voice & default emotion with active companion personaStyle. */
    linkPersonaVoice: false,
    /** Prepend a 1-line live game snapshot to voice turns so common questions answer in 1 LLM call. */
    attachLiveContext: true,
    /** Play a subtle chime beep when wake word activates listening. */
    chimeOnWake: true,
    emotion: {
      /** Dynamically infer speech emotion from live game state, LLM opening tag & reply text. */
      enabled: true,
      /** Ask LLM to prepend one standard emotion tag ([平静]/[开心]/[紧张]/[温柔]/[调侃]/[心疼]/[惊讶]/[干练]) and strip it before TTS. */
      llmTagEnabled: true,
      /** Inject supported paralinguistic/emotion inline tags (`[excited]`/`[giggles]`/`[sighing]`/`[gasp]`) for models like `qwen-audio-3.1-tts-flash`. */
      inlineTags: true,
      /** Parse vocal emotion from ASR (`qwen3-asr-flash` annotations / SenseVoiceSmall tags) and attach `[玩家语气：...]` for LLM empathy. */
      asrEmotionEnabled: true,
      /** Emotion expressiveness intensity (0.4 ~ 1.5). */
      intensity: 1.0,
    },
    wakeWord: {
      enabled: true,
      phrase: '小星',
      /** Additional alias phrases separated by comma, e.g. "嘿小星,星露谷". */
      aliases: '星露谷,小星小星,小新,小兴',
      /** Base RMS energy threshold (0.003 ~ 0.5) for local VAD speech start. */
      vadThreshold: 0.015,
      /** Silence duration in ms to finalize an utterance. */
      silenceMs: 900,
      /** Legacy normalized sensitivity field kept for backward compatibility. */
      threshold: 0.5,
    },
    pushToTalk: {
      enabled: true,
      hotkey: 'RightAlt',
      gamepadButton: 'R3',
    },
    followUpWindowSeconds: 15,
    asr: {
      /** 'openai' | 'zhipu' | 'dashscope' | 'doubao' */
      provider: 'openai',
      /** OpenAI-compatible transcription endpoint base URL, e.g. https://api.siliconflow.cn/v1 or http://127.0.0.1:8000/v1 */
      baseUrl: '',
      apiKey: '',
      appId: '',
      resourceId: '',
      model: 'FunAudioLLM/SenseVoiceSmall',
      language: 'zh',
      timeoutMs: 15000,
    },
    tts: {
      /** 'edge' (free neural, zero-key) | 'doubao' | 'dashscope' | 'openai' | 'system' */
      provider: 'edge',
      /** Edge Neural voice id when provider='edge'. */
      edgeVoice: 'zh-CN-XiaoxiaoNeural',
      baseUrl: '',
      apiKey: '',
      /** Volcengine Doubao AppID (required for V1; optional header for V3). */
      appId: '',
      /** Volcengine Doubao V1 cluster (default volcano_tts). */
      cluster: 'volcano_tts',
      /** Volcengine Doubao V3 Resource-Id (default seed-tts-2.0). */
      resourceId: 'seed-tts-2.0',
      /** Volcengine Doubao HTTP protocol version: 'v1' | 'v3'. */
      doubaoApiVersion: 'v1',
      model: 'FunAudioLLM/CosyVoice2-0.5B',
      voice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
      format: 'mp3',
      speed: 1.0,
      /** Force sending OpenAI-style `instructions` field for custom compatible endpoints. */
      sendInstructions: false,
      /** Automatically fall back to local OS system speech if network/cloud TTS fails. */
      fallbackToSystem: true,
      timeoutMs: 20000,
    },
  },
  timezone: 'Asia/Shanghai',
})

export function resolveDataDir(override = '') {
  const configured = (override || process.env.STARDEW_PARTNER_DATA_DIR || '').trim()
  if (configured) {
    return path.resolve(configured.replace(/^~(?=$|[\\/])/, os.homedir()))
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'StardewPartner')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'StardewPartner')
  }
  return path.join(os.homedir(), '.local', 'share', 'StardewPartner')
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function clampFinite(val, min, max, fallback, { allowNull = false, integer = false } = {}) {
  if (val === null || val === undefined || val === '') {
    return allowNull ? null : fallback
  }
  const num = typeof val === 'number' ? val : Number(val)
  if (!Number.isFinite(num)) return fallback
  const n = integer ? Math.trunc(num) : num
  if (n < min || n > max) {
    throw new Error(`数值必须在 ${min} 到 ${max} 之间（收到 ${val}）`)
  }
  return n
}

function readBool(val, fallback) {
  if (typeof val === 'boolean') return val
  if (val === 'true' || val === '1') return true
  if (val === 'false' || val === '0') return false
  return fallback
}

function readStr(val, fallback, maxLen = 2000) {
  if (val === undefined || val === null) return fallback
  return String(val).trim().slice(0, maxLen)
}

function readSecret(val, fallback) {
  // Keep existing secret when UI sends undefined or empty sentinel "__KEEP__"
  if (val === undefined || val === '__KEEP__') return fallback
  if (val === null) return ''
  return String(val).trim().slice(0, 500)
}

function validateLoopback(host) {
  const h = (host || '127.0.0.1').trim()
  if (h === 'localhost' || h === '::1' || h === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) {
    return h
  }
  throw new Error(`地址必须是本机回环地址（收到 ${host}）`)
}

export function normalizeConfig(raw = {}, base = DEFAULT_CONFIG) {
  const src = isPlainObject(raw) ? raw : {}
  const chatIn = isPlainObject(src.chat) ? src.chat : {}
  const gameIn = isPlainObject(src.game) ? src.game : {}
  const proIn = isPlainObject(src.proactive) ? src.proactive : {}
  const visIn = isPlainObject(src.vision) ? src.vision : {}
  const memIn = isPlainObject(src.memory) ? src.memory : {}
  const panelIn = isPlainObject(src.panel) ? src.panel : {}
  const voiceIn = isPlainObject(src.voice) ? src.voice : {}
  const emoIn = isPlainObject(voiceIn.emotion) ? voiceIn.emotion : {}
  const wakeIn = isPlainObject(voiceIn.wakeWord) ? voiceIn.wakeWord : {}
  const pttIn = isPlainObject(voiceIn.pushToTalk) ? voiceIn.pushToTalk : {}
  const asrIn = isPlainObject(voiceIn.asr) ? voiceIn.asr : {}
  const ttsIn = isPlainObject(voiceIn.tts) ? voiceIn.tts : {}

  const personaStyleRaw = readStr(chatIn.personaStyle, base.chat.personaStyle, 32).toLowerCase()
  const personaStyle = Object.prototype.hasOwnProperty.call(PERSONA_STYLE_PRESETS, personaStyleRaw)
    ? personaStyleRaw
    : 'casual'

  const reasoningRaw = readStr(chatIn.reasoningEffort, base.chat.reasoningEffort, 16).toLowerCase()
  const reasoningEffort = ['', 'off', 'minimal', 'low'].includes(reasoningRaw) ? reasoningRaw : ''

  const rawBasePersona = readStr(chatIn.basePersona, base.chat.basePersona, 4000)
  const basePersona = rawBasePersona === DEFAULT_BASE_PERSONA ? '' : rawBasePersona

  const chat = {
    temperature: clampFinite(
      chatIn.temperature !== undefined ? chatIn.temperature : base.chat.temperature,
      0, 2, base.chat.temperature, { allowNull: true },
    ),
    maxTokens: clampFinite(
      chatIn.maxTokens !== undefined ? chatIn.maxTokens : base.chat.maxTokens,
      1, 131072, base.chat.maxTokens, { allowNull: true, integer: true },
    ),
    reasoningEffort,
    personaStyle,
    basePersona,
    extraPersona: readStr(chatIn.extraPersona, base.chat.extraPersona, 4000),
  }

  const modIn = isPlainObject(gameIn.mod) ? gameIn.mod : {}
  const baseMod = base.game?.mod || DEFAULT_CONFIG.game.mod
  const rawStep = clampFinite(
    modIn.timePushStepMinutes !== undefined ? modIn.timePushStepMinutes : baseMod.timePushStepMinutes,
    0, 60, baseMod.timePushStepMinutes, { integer: true },
  )
  const timePushStepMinutes = [0, 10, 20, 30, 60].includes(rawStep)
    ? rawStep
    : (rawStep < 5 ? 0 : rawStep < 15 ? 10 : rawStep < 25 ? 20 : rawStep < 45 ? 30 : 60)

  const game = {
    host: validateLoopback(readStr(gameIn.host, base.game.host, 64)),
    port: clampFinite(
      gameIn.port !== undefined ? gameIn.port : base.game.port,
      1, 65535, base.game.port, { integer: true },
    ),
    smapiLogPath: readStr(gameIn.smapiLogPath, base.game.smapiLogPath, 500),
    timeoutMs: clampFinite(
      gameIn.timeoutMs !== undefined ? gameIn.timeoutMs : base.game.timeoutMs,
      200, 60000, base.game.timeoutMs, { integer: true },
    ),
    probeTimeoutMs: clampFinite(
      gameIn.probeTimeoutMs !== undefined ? gameIn.probeTimeoutMs : base.game.probeTimeoutMs,
      100, 10000, base.game.probeTimeoutMs, { integer: true },
    ),
    pollSeconds: clampFinite(
      gameIn.pollSeconds !== undefined ? gameIn.pollSeconds : base.game.pollSeconds,
      0, 3600, base.game.pollSeconds, { integer: true },
    ),
    saveScreenshots: readBool(gameIn.saveScreenshots, base.game.saveScreenshots),
    maxScreenshots: clampFinite(
      gameIn.maxScreenshots !== undefined ? gameIn.maxScreenshots : base.game.maxScreenshots,
      1, 200, base.game.maxScreenshots, { integer: true },
    ),
    mod: {
      sampleRate: clampFinite(
        modIn.sampleRate !== undefined ? modIn.sampleRate : baseMod.sampleRate,
        0, 100, baseMod.sampleRate, { integer: true },
      ),
      pushEnabled: readBool(modIn.pushEnabled, baseMod.pushEnabled),
      timePushStepMinutes,
      lowHealthRatio: clampFinite(
        modIn.lowHealthRatio !== undefined ? modIn.lowHealthRatio : baseMod.lowHealthRatio,
        0, 0.9, baseMod.lowHealthRatio,
      ),
    },
  }

  const proactive = {
    enabled: readBool(proIn.enabled, base.proactive.enabled),
    quiet: readBool(proIn.quiet, base.proactive.quiet),
    cooldownSeconds: clampFinite(
      proIn.cooldownSeconds !== undefined ? proIn.cooldownSeconds : base.proactive.cooldownSeconds,
      10, 3600, base.proactive.cooldownSeconds, { integer: true },
    ),
    judgeModel: readStr(proIn.judgeModel, base.proactive.judgeModel, 200),
    judgePrompt: readStr(proIn.judgePrompt, base.proactive.judgePrompt, 4000) || DEFAULT_JUDGE_PROMPT,
  }

  const vision = {
    enabled: readBool(visIn.enabled, base.vision.enabled),
    model: readStr(visIn.model, base.vision.model, 200),
    maxTokens: clampFinite(
      visIn.maxTokens !== undefined ? visIn.maxTokens : base.vision.maxTokens,
      64, 16384, base.vision.maxTokens, { allowNull: true, integer: true },
    ),
    screenshotMaxWidth: clampFinite(
      visIn.screenshotMaxWidth !== undefined ? visIn.screenshotMaxWidth : base.vision.screenshotMaxWidth,
      480, 2560, base.vision.screenshotMaxWidth, { integer: true },
    ),
  }

  const memory = {
    autoExtract: readBool(memIn.autoExtract, base.memory.autoExtract),
    extractModel: readStr(memIn.extractModel, base.memory.extractModel, 200),
  }

  const panel = {
    enabled: readBool(panelIn.enabled, base.panel.enabled),
    host: validateLoopback(readStr(panelIn.host, base.panel.host, 64)),
    port: clampFinite(
      panelIn.port !== undefined ? panelIn.port : base.panel.port,
      0, 65535, base.panel.port, { integer: true },
    ),
  }

  const wakeEnabled = readBool(wakeIn.enabled, base.voice.wakeWord.enabled)
  const pttEnabled = readBool(pttIn.enabled, base.voice.pushToTalk.enabled)
  const voiceEnabled = readBool(voiceIn.enabled, base.voice.enabled)
  if (voiceEnabled && !wakeEnabled && !pttEnabled) {
    throw new Error('开启语音时，特定词唤醒与按键按住说至少需要保留一种触发方式')
  }

  const asrProviderRaw = readStr(asrIn.provider, base.voice.asr.provider, 24).toLowerCase()
  const asrProvider = ['openai', 'zhipu', 'dashscope', 'doubao'].includes(asrProviderRaw) ? asrProviderRaw : 'openai'

  const ttsProviderRaw = readStr(ttsIn.provider, base.voice.tts.provider, 24).toLowerCase()
  const ttsProvider = ['edge', 'doubao', 'dashscope', 'openai', 'system'].includes(ttsProviderRaw) ? ttsProviderRaw : 'edge'
  const ttsFormatRaw = readStr(ttsIn.format, base.voice.tts.format, 10).toLowerCase()
  const ttsFormat = ['mp3', 'wav'].includes(ttsFormatRaw) ? ttsFormatRaw : 'mp3'
  const doubaoVerRaw = readStr(ttsIn.doubaoApiVersion, base.voice.tts.doubaoApiVersion, 8).toLowerCase()
  const doubaoApiVersion = doubaoVerRaw === 'v3' ? 'v3' : 'v1'

  const voice = {
    enabled: voiceEnabled,
    speakReplies: readBool(voiceIn.speakReplies, base.voice.speakReplies),
    streamingTts: readBool(voiceIn.streamingTts, base.voice.streamingTts),
    linkPersonaVoice: readBool(voiceIn.linkPersonaVoice, base.voice.linkPersonaVoice),
    attachLiveContext: readBool(voiceIn.attachLiveContext, base.voice.attachLiveContext),
    chimeOnWake: readBool(voiceIn.chimeOnWake, base.voice.chimeOnWake),
    emotion: {
      enabled: readBool(emoIn.enabled, base.voice.emotion.enabled),
      llmTagEnabled: readBool(emoIn.llmTagEnabled, base.voice.emotion.llmTagEnabled),
      inlineTags: readBool(emoIn.inlineTags, base.voice.emotion?.inlineTags ?? true),
      asrEmotionEnabled: readBool(emoIn.asrEmotionEnabled, base.voice.emotion?.asrEmotionEnabled ?? true),
      intensity: clampFinite(
        emoIn.intensity !== undefined ? emoIn.intensity : base.voice.emotion.intensity,
        0.4, 1.5, base.voice.emotion.intensity,
      ),
    },
    wakeWord: {
      enabled: wakeEnabled,
      phrase: readStr(wakeIn.phrase, base.voice.wakeWord.phrase, 40) || '小星',
      aliases: readStr(wakeIn.aliases, base.voice.wakeWord.aliases, 200),
      vadThreshold: clampFinite(
        wakeIn.vadThreshold !== undefined ? wakeIn.vadThreshold : base.voice.wakeWord.vadThreshold,
        0.003, 0.5, base.voice.wakeWord.vadThreshold,
      ),
      silenceMs: clampFinite(
        wakeIn.silenceMs !== undefined ? wakeIn.silenceMs : base.voice.wakeWord.silenceMs,
        300, 5000, base.voice.wakeWord.silenceMs, { integer: true },
      ),
      threshold: clampFinite(
        wakeIn.threshold !== undefined ? wakeIn.threshold : base.voice.wakeWord.threshold,
        0.1, 0.99, base.voice.wakeWord.threshold,
      ),
    },
    pushToTalk: {
      enabled: pttEnabled,
      hotkey: readStr(pttIn.hotkey, base.voice.pushToTalk.hotkey, 40) || 'RightAlt',
      gamepadButton: readStr(pttIn.gamepadButton, base.voice.pushToTalk.gamepadButton, 40) || 'R3',
    },
    followUpWindowSeconds: clampFinite(
      voiceIn.followUpWindowSeconds !== undefined
        ? voiceIn.followUpWindowSeconds
        : base.voice.followUpWindowSeconds,
      0, 120, base.voice.followUpWindowSeconds, { integer: true },
    ),
    asr: {
      provider: asrProvider,
      baseUrl: readStr(asrIn.baseUrl, base.voice.asr.baseUrl, 300),
      apiKey: readSecret(asrIn.apiKey, base.voice.asr.apiKey),
      appId: readStr(asrIn.appId, base.voice.asr.appId, 120),
      resourceId: readStr(asrIn.resourceId, base.voice.asr.resourceId, 120),
      model: readStr(asrIn.model, base.voice.asr.model, 120) || 'FunAudioLLM/SenseVoiceSmall',
      language: readStr(asrIn.language, base.voice.asr.language, 16) || 'zh',
      timeoutMs: clampFinite(
        asrIn.timeoutMs !== undefined ? asrIn.timeoutMs : base.voice.asr.timeoutMs,
        1000, 60000, base.voice.asr.timeoutMs, { integer: true },
      ),
    },
    tts: {
      provider: ttsProvider,
      edgeVoice: readStr(ttsIn.edgeVoice, base.voice.tts.edgeVoice, 120) || 'zh-CN-XiaoxiaoNeural',
      baseUrl: readStr(ttsIn.baseUrl, base.voice.tts.baseUrl, 300),
      apiKey: readSecret(ttsIn.apiKey, base.voice.tts.apiKey),
      appId: readStr(ttsIn.appId, base.voice.tts.appId, 120),
      cluster: readStr(ttsIn.cluster, base.voice.tts.cluster, 120) || 'volcano_tts',
      resourceId: readStr(ttsIn.resourceId, base.voice.tts.resourceId, 120) || 'seed-tts-2.0',
      doubaoApiVersion,
      model: readStr(ttsIn.model, base.voice.tts.model, 120) || 'FunAudioLLM/CosyVoice2-0.5B',
      voice: readStr(ttsIn.voice, base.voice.tts.voice, 120) || 'FunAudioLLM/CosyVoice2-0.5B:alex',
      format: ttsFormat,
      speed: clampFinite(
        ttsIn.speed !== undefined ? ttsIn.speed : base.voice.tts.speed,
        0.5, 2.0, base.voice.tts.speed,
      ),
      sendInstructions: readBool(ttsIn.sendInstructions, base.voice.tts.sendInstructions),
      fallbackToSystem: readBool(ttsIn.fallbackToSystem, base.voice.tts.fallbackToSystem),
      timeoutMs: clampFinite(
        ttsIn.timeoutMs !== undefined ? ttsIn.timeoutMs : base.voice.tts.timeoutMs,
        1000, 60000, base.voice.tts.timeoutMs, { integer: true },
      ),
    },
  }

  const timezone = readStr(src.timezone, base.timezone, 64) || 'Asia/Shanghai'
  return { chat, game, proactive, vision, memory, panel, voice, timezone }
}

/** Return a UI-safe clone with API keys masked to prevent leaking secrets to browser DOM. */
export function redactConfigForClient(cfg) {
  const copy = structuredClone(cfg)
  if (copy.voice?.asr) {
    copy.voice.asr.hasApiKey = Boolean(copy.voice.asr.apiKey)
    copy.voice.asr.apiKey = ''
  }
  if (copy.voice?.tts) {
    copy.voice.tts.hasApiKey = Boolean(copy.voice.tts.apiKey)
    copy.voice.tts.apiKey = ''
  }
  return copy
}

export class ConfigManager {
  constructor({ dataDir, pluginOverrides = {} } = {}) {
    this.dataDir = resolveDataDir(dataDir)
    this.configPath = path.join(this.dataDir, 'config.json')
    this.pluginOverrides = isPlainObject(pluginOverrides) ? pluginOverrides : {}
    this._mtimeMs = -1
    this._listeners = new Set()
    fs.mkdirSync(this.dataDir, { recursive: true })
    this._current = this._loadFromDisk(true)
  }

  _applyEnv(cfg) {
    const out = structuredClone(cfg)
    if (process.env.STARDEW_PARTNER_STARDOJO_PORT) {
      out.game.port = Number(process.env.STARDEW_PARTNER_STARDOJO_PORT)
    }
    if (process.env.STARDEW_PARTNER_SMAPI_LOG) {
      out.game.smapiLogPath = process.env.STARDEW_PARTNER_SMAPI_LOG.trim()
    }
    if (process.env.STARDEW_PARTNER_PANEL_PORT) {
      out.panel.port = Number(process.env.STARDEW_PARTNER_PANEL_PORT)
    }
    if (process.env.STARDEW_PARTNER_PANEL_ENABLED === '0' || process.env.STARDEW_PARTNER_PANEL_ENABLED === 'false') {
      out.panel.enabled = false
    }
    if (process.env.STARDEW_PARTNER_TEMPERATURE !== undefined && process.env.STARDEW_PARTNER_TEMPERATURE !== '') {
      out.chat.temperature = Number(process.env.STARDEW_PARTNER_TEMPERATURE)
    }
    return normalizeConfig(out)
  }

  _loadFromDisk(createIfMissing = false) {
    const base = normalizeConfig(this.pluginOverrides, DEFAULT_CONFIG)
    if (!fs.existsSync(this.configPath)) {
      const envMerged = this._applyEnv(base)
      if (createIfMissing) {
        this._writeAtomic(envMerged)
      }
      return envMerged
    }
    try {
      const stat = fs.statSync(this.configPath)
      this._mtimeMs = stat.mtimeMs
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'))
      return this._applyEnv(normalizeConfig(parsed, base))
    } catch {
      return this._applyEnv(base)
    }
  }

  _writeAtomic(cfg) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    const tmp = `${this.configPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, this.configPath)
    try {
      this._mtimeMs = fs.statSync(this.configPath).mtimeMs
    } catch {
      // ignore stat race
    }
  }

  get() {
    try {
      if (fs.existsSync(this.configPath)) {
        const stat = fs.statSync(this.configPath)
        if (stat.mtimeMs !== this._mtimeMs) {
          this._current = this._loadFromDisk(false)
        }
      }
    } catch {
      // keep last known good config
    }
    return this._current
  }

  update(patch) {
    const current = this.get()
    const merged = normalizeConfig(patch, current)
    this._writeAtomic(merged)
    this._current = merged
    for (const fn of this._listeners) {
      try {
        fn(merged)
      } catch {
        // listener errors should not abort config save
      }
    }
    return merged
  }

  onChange(listener) {
    this._listeners.add(listener)
    return () => this._listeners.delete(listener)
  }
}
