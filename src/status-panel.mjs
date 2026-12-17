/**
 * Lightweight zero-dependency local status & configuration dashboard (default http://127.0.0.1:8766).
 * Phase 2 upgrade: live voice status, TTS/wake-word test triggers, ASR/TTS/Vision/Memory config,
 * and C# StarDojo Mod push-event receiver (`POST /api/game-event`).
 */

import http from 'node:http'

import { DEFAULT_BASE_PERSONA, redactConfigForClient } from './config.mjs'

function jsonResponse(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(new Error('无效的 JSON 请求体'))
      }
    })
    req.on('error', reject)
  })
}

const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>星露谷陪玩助手 · 状态与配置面板</title>
  <style>
    :root { color-scheme: dark; --bg:#12151a; --card:#1b2028; --border:#2b3340; --fg:#e8edf5; --muted:#9aa6b8; --accent:#58c472; --warn:#f0ad4e; --err:#e55353; }
    * { box-sizing: border-box; }
    body { margin:0; padding:20px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
    .wrap { max-width: 1020px; margin: 0 auto; display: grid; gap: 16px; }
    header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; }
    h1 { margin:0; font-size:20px; }
    .sub { color:var(--muted); font-size:13px; }
    .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; }
    .card h2 { margin:0 0 12px; font-size:15px; display:flex; justify-content:space-between; align-items:center; gap:8px; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; background:#253040; color:var(--fg); }
    .badge.ok { background:rgba(88,196,114,.18); color:var(--accent); }
    .badge.warn { background:rgba(240,173,78,.18); color:var(--warn); }
    .badge.err { background:rgba(229,83,83,.18); color:var(--err); }
    .kv { display:grid; grid-template-columns: 112px 1fr; gap:6px 10px; font-size:13px; }
    .kv .k { color:var(--muted); }
    ul { margin:0; padding-left:18px; font-size:13px; line-height:1.6; }
    .empty { color:var(--muted); font-size:13px; }
    label { display:block; font-size:13px; color:var(--muted); margin-top:10px; }
    input[type=text], input[type=password], input[type=number], select, textarea { width:100%; margin-top:4px; padding:7px 10px; border-radius:6px; border:1px solid var(--border); background:#11151b; color:var(--fg); font-size:13px; font-family:inherit; }
    textarea { min-height:66px; resize:vertical; line-height:1.45; }
    button.mini { padding:5px 10px; font-size:12px; font-weight:500; }
    .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:10px; }
    .check { display:flex; align-items:center; gap:6px; font-size:13px; color:var(--fg); margin-top:8px; cursor:pointer; }
    button { background:var(--accent); color:#0c1710; border:none; border-radius:6px; padding:8px 14px; font-weight:600; cursor:pointer; font-size:13px; }
    button.sec { background:#273142; color:var(--fg); }
    button.danger { background:#592629; color:#ffd7d9; }
    .msg { font-size:13px; margin-left:6px; }
    code { background:#10141a; padding:1px 5px; border-radius:4px; font-size:12px; }
    hr { border:none; border-top:1px solid var(--border); margin:14px 0; }
    .logbox { margin-top:10px; max-height:160px; overflow-y:auto; background:#0e1217; border:1px solid var(--border); border-radius:6px; padding:8px 10px; font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:12px; line-height:1.5; color:#cdd6e3; }
    .logbox .ts { color:var(--muted); margin-right:6px; }
    .logbox .ev { color:var(--accent); margin-right:6px; }
    .meter { height:6px; background:#0e1217; border:1px solid var(--border); border-radius:4px; overflow:hidden; margin-top:4px; }
    .meter > div { height:100%; background:var(--accent); transition:width 0.15s; }
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>星露谷陪玩助手（DSH 插件 · 全双工语音与情绪版）</h1>
      <div class="sub">实时查看游戏连接、目标/提醒、全双工流式语音、LLM 情绪联动与视觉副模型配置，保存即热生效。</div>
    </div>
    <div>
      <button class="sec" id="refreshBtn">刷新状态</button>
    </div>
  </header>

  <div class="grid">
    <section class="card">
      <h2>游戏与会话状态 <span id="connBadge" class="badge">检测中...</span></h2>
      <div class="kv" id="statusKv"></div>
    </section>

    <section class="card">
      <h2>本机语音状态 <span id="voiceBadge" class="badge">未开启</span></h2>
      <div class="kv" id="voiceKv"></div>
      <div class="row" style="margin-top:12px">
        <select id="testEmotion" style="width:auto;margin-top:0">
          <option value="">自动情绪</option>
          <option value="neutral">自然平静</option>
          <option value="excited">开心激动</option>
          <option value="urgent">紧张催促</option>
          <option value="gentle">温柔轻声</option>
          <option value="playful">俏皮调侃</option>
          <option value="sympathetic">心疼安慰</option>
          <option value="surprised">惊讶意外</option>
          <option value="serious">冷静干练</option>
        </select>
        <button class="sec" id="testTtsBtn">测试语音播报</button>
        <button class="danger" id="stopTtsBtn">停止播报</button>
      </div>
      <div class="row">
        <input type="text" id="testTtsText" placeholder="试听台词（留空用默认句；切换上方情绪可直接 AB 对比同一句话）" style="flex:1;margin-top:0" />
      </div>
      <div class="row">
        <input type="text" id="simText" placeholder="模拟唤醒词输入，例如：小星，我现在有多少钱？" style="flex:1;margin-top:0" />
        <button class="sec" id="simVoiceBtn">模拟触发</button>
      </div>
      <div id="voiceTestMsg" class="sub" style="margin-top:6px"></div>
      <div class="logbox" id="voiceLogBox"><span class="empty">暂无语音日志（开启语音后自动记录 VAD、ASR 原始识别与唤醒词命中情况）</span></div>
    </section>
  </div>

  <section class="card">
    <h2>活跃目标、待触发提醒与生效偏好</h2>
    <div class="grid">
      <div>
        <div class="sub" style="margin-bottom:4px">活跃目标</div>
        <ul id="goalsList"></ul>
      </div>
      <div>
        <div class="sub" style="margin-bottom:4px">待触发提醒</div>
        <ul id="remindersList"></ul>
      </div>
      <div>
        <div class="sub" style="margin-bottom:4px">生效偏好</div>
        <ul id="prefsList"></ul>
      </div>
    </div>
  </section>

  <section class="card">
    <h2>插件统一配置（保存后立即热生效）</h2>
    <div class="grid">
      <div>
        <div class="sub">对话与游戏</div>
        <label>对话 Temperature（0.0 ~ 2.0，留空用默认）
          <input type="number" step="0.05" min="0" max="2" id="chatTemp" placeholder="0.7" />
        </label>
        <label>最大回复 Token（maxTokens，留空不限制）
          <input type="number" step="64" min="1" max="131072" id="chatMaxTokens" placeholder="留空表示不限制" />
        </label>
        <label>推理思考控制（仅影响陪玩模式，若模型支持 off 可直接关闭思考加速）
          <select id="chatReasoningEffort">
            <option value="">跟随 DSH 模型默认</option>
            <option value="off">尽量关闭思考（off · 极速对话推荐）</option>
            <option value="minimal">极低思考（minimal）</option>
            <option value="low">低思考（low）</option>
          </select>
        </label>
        <label>搭子说话风格（每轮实时生效，内置去 AI 腔活人感底座）
          <select id="personaStyle">
            <option value="casual">随和搭子（默认 · 轻松自然连麦感）</option>
            <option value="warm">温柔老玩家（耐心鼓励 · 照顾节奏）</option>
            <option value="banter">吐槽损友（嘴毒心热 · 爱开小玩笑）</option>
            <option value="concise">干练速通党（极简高效 · 直给结论）</option>
          </select>
        </label>
        <label style="display:flex;justify-content:space-between;align-items:center">
          <span>默认人设（身份与活人感底座，底层工具与事实规则独立保护）</span>
          <button type="button" class="sec mini" id="resetBasePersonaBtn">恢复默认人设</button>
        </label>
        <textarea id="basePersona" style="min-height:110px" placeholder="默认陪玩人设与说话风格"></textarea>
        <label>自定义补充人设 / 回答要求（追加在默认人设后，可热更新）
          <textarea id="extraPersona" placeholder="例如：叫我老王，别剧透姜岛剧情，重点帮我盯紧社区中心献祭进度"></textarea>
        </label>
        <label>StarDojo 端口（默认 10783）
          <input type="number" min="1" max="65535" id="gamePort" />
        </label>
        <label>SMAPI 日志路径（留空自动探测）
          <input type="text" id="smapiLogPath" placeholder="留空自动探测" />
        </label>
        <label>后台轮询周期（秒；Mod v1.2+ 开启事件推送后可填 0 彻底免轮询）
          <input type="number" min="0" max="3600" id="pollSeconds" />
        </label>
        <hr />
        <div class="sub">StarDojo Mod v1.2+ 热控制（保存时自动通过 TCP 同步到游戏，免重启游戏）</div>
        <label class="check"><input type="checkbox" id="modPushEnabled" /> 启用 Mod 事件主动推送（切图/开店/换天/低血量/时间步长）</label>
        <div class="row">
          <label style="flex:1;margin-top:4px">时间推送步长（游戏分钟）
            <select id="modTimePushStep">
              <option value="0">0（仅深夜≥23:30与换天）</option>
              <option value="10">10（约每7秒 · 最密）</option>
              <option value="20">20（约每14秒）</option>
              <option value="30">30（约每21秒 · 推荐）</option>
              <option value="60">60（约每42秒 · 省事）</option>
            </select>
          </label>
          <label style="flex:0.8;margin-top:4px">兜底截屏采样率 (0=按需)
            <input type="number" min="0" max="100" id="modSampleRate" />
          </label>
          <label style="flex:0.8;margin-top:4px">低血量提醒阈值 (0关)
            <input type="number" step="0.05" min="0" max="0.9" id="modLowHealthRatio" />
          </label>
        </div>
        <div class="row">
          <button type="button" class="sec mini" id="syncModBtn">立即同步配置到 Mod</button>
          <span id="modSyncMsg" class="sub"></span>
        </div>
        <hr />
        <label class="check"><input type="checkbox" id="proEnabled" /> 开启后台主动陪玩插话（复用 DSH 模型）</label>
        <label class="check"><input type="checkbox" id="proQuiet" /> 临时静音主动插话（到期提醒仍会送达）</label>
        <label class="check"><input type="checkbox" id="saveShots" /> 后台保存降采样 PNG 截图</label>
        <label class="check"><input type="checkbox" id="visionEnabled" /> 开放视觉看图工具（可配下方视觉副模型，主会话保持极速纯文本模型）</label>
        <div class="row">
          <label style="flex:1.4;margin-top:4px">视觉副模型覆盖（provider/model，留空主模型直看）
            <input type="text" id="visionModel" placeholder="例如 zai/glm-4.6v 或 openai/gpt-4o-mini" />
          </label>
          <label style="flex:0.7;margin-top:4px">视觉 maxTokens（留空不限）
            <input type="number" step="64" min="64" max="16384" id="visionMaxTokens" placeholder="1024" />
          </label>
        </div>
        <label class="check"><input type="checkbox" id="memoryAutoExtract" /> 异步旁路记忆提炼（空闲时自动沉淀偏好）</label>
        <label>主动插话冷却（秒）
          <input type="number" min="10" max="3600" id="proCooldown" />
        </label>
        <label>主动判断模型覆盖（provider/model，留空复用当前会话模型）
          <input type="text" id="judgeModel" placeholder="例如 zai/glm-4.5-flash" />
        </label>
      </div>

      <div>
        <div class="sub">免点击本机语音（按键触发优先 / 可选唤醒词，支持流式分句与动态情绪）</div>
        <label class="check"><input type="checkbox" id="voiceEnabled" /> <b>启用本机语音陪玩</b></label>
        <label class="check"><input type="checkbox" id="voiceSpeakReplies" /> 自动语音播报助手回复与到期提醒</label>
        <label class="check"><input type="checkbox" id="voiceStreamingTts" /> <b>流式低延迟播报</b>（百炼 WSS 走单连接全双工 PCM 直出，无句间停顿）</label>
        <label class="check"><input type="checkbox" id="voiceAttachLiveContext" /> <b>语音附带本轮实时状态</b>（问时间/金币/位置/体力直接一轮答出，省一次工具调用）</label>
        <label class="check"><input type="checkbox" id="voiceEmotionEnabled" /> <b>动态情绪联动</b>（8 类情绪：语速 + 音高 + 音量 + 导演指令多维联动）</label>
        <label class="check"><input type="checkbox" id="voiceLlmEmotionTag" /> <b>LLM 句首标准情绪标签</b>（由大模型判断语境输出标签，播报前自动剥离）</label>
        <label class="check"><input type="checkbox" id="voiceEmotionInlineTags" /> <b>百炼 3.1 细粒度副语言标签</b>（强情绪轻度注入 <code>[excited]</code>/<code>[giggles]</code>/<code>[sighing]</code>/<code>[gasp]</code>，觉得戏太足可关）</label>
        <label class="check"><input type="checkbox" id="voiceAsrEmotion" /> <b>ASR 听情绪共情</b>（解析百炼 <code>qwen3-asr-flash</code> 情绪标注 / SenseVoice 标签，附带 <code>[玩家语气]</code> 给主模型）</label>
        <label class="check"><input type="checkbox" id="voiceLinkPersona" /> 随搭子风格自动联动 Edge 神经音色</label>
        <label class="check"><input type="checkbox" id="voiceChime" /> 唤醒成功播放提示音</label>

        <hr />
        <label class="check"><input type="checkbox" id="voicePtt" /> 启用手柄 / 键盘按住说话（支持随时打断播报）</label>
        <div class="row">
          <label style="flex:1;margin-top:4px">键盘热键
            <select id="voiceHotkey">
              <option value="RightAlt">RightAlt (右 Alt)</option>
              <option value="LeftAlt">LeftAlt (左 Alt)</option>
              <option value="RightCtrl">RightCtrl (右 Ctrl)</option>
              <option value="CapsLock">CapsLock</option>
              <option value="Mouse4">Mouse4 (鼠标侧键1)</option>
              <option value="Mouse5">Mouse5 (鼠标侧键2)</option>
              <option value="F8">F8</option>
              <option value="F9">F9</option>
              <option value="None">禁用键盘</option>
            </select>
          </label>
          <label style="flex:1;margin-top:4px">手柄按键
            <select id="voiceGamepad">
              <option value="R3">R3 (右摇杆按下)</option>
              <option value="L3">L3 (左摇杆按下)</option>
              <option value="Select">Select / Back</option>
              <option value="LB">LB</option>
              <option value="RB">RB</option>
              <option value="None">禁用手柄</option>
            </select>
          </label>
          <label style="flex:0.8;margin-top:4px">追问窗口(秒)<input type="number" min="0" max="120" id="voiceFollowUp" /></label>
        </div>

        <label class="check"><input type="checkbox" id="voiceWake" /> 启用特定词唤醒（可选，不用可直接取消勾选）</label>
        <div class="row">
          <label style="flex:1;margin-top:4px">主唤醒词<input type="text" id="voicePhrase" /></label>
          <label style="flex:1;margin-top:4px">别名（逗号分隔）<input type="text" id="voiceAliases" /></label>
        </div>
        <div class="row">
          <label style="flex:1;margin-top:4px">VAD 音量阈值<input type="number" step="0.005" min="0.003" max="0.5" id="voiceVad" /></label>
          <label style="flex:1;margin-top:4px">停顿判尾(ms)<input type="number" step="50" min="300" max="5000" id="voiceSilence" /></label>
          <label style="flex:1;margin-top:4px">情绪强度 (0.4~1.5)<input type="number" step="0.1" min="0.4" max="1.5" id="voiceEmotionIntensity" /></label>
        </div>

        <hr />
        <div class="sub">一键快捷预设（按厂商自动填入协议与推荐模型）</div>
        <div class="row" style="margin-top:6px">
          <button type="button" class="sec mini" id="presetEdge">微软 Edge 神经语音（免费零Key）</button>
          <button type="button" class="sec mini" id="presetDoubaoV1">豆包 TTS V1（多情感）</button>
          <button type="button" class="sec mini" id="presetDoubaoV3">豆包 TTS V3（Seed-TTS 2.0）</button>
          <button type="button" class="sec mini" id="presetDashscopeRealtime">百炼 Qwen-Audio 3.1 (WSS)</button>
          <button type="button" class="sec mini" id="presetDashscopeCosy">百炼 CosyVoice (WSS)</button>
          <button type="button" class="sec mini" id="presetDashscope">百炼 Qwen3-TTS (HTTP)</button>
          <button type="button" class="sec mini" id="presetSilicon">硅基流动</button>
          <button type="button" class="sec mini" id="presetZhipu">智谱 BigModel</button>
          <button type="button" class="sec mini" id="presetLocal">本机 Whisper</button>
        </div>

        <hr />
        <div class="sub">ASR 语音转文字（按协议厂商切换）</div>
        <div class="row">
          <label style="flex:1;margin-top:4px">ASR 厂商协议
            <select id="asrProvider">
              <option value="openai">OpenAI 兼容（硅基流动 / OpenAI / 本机 Whisper）</option>
              <option value="zhipu">智谱 BigModel（glm-asr-2512）</option>
              <option value="dashscope">阿里云百炼 · DashScope</option>
              <option value="doubao">火山引擎 · 豆包极速识别 (Flash ASR)</option>
            </select>
          </label>
          <label style="flex:1;margin-top:4px">ASR Model<input type="text" id="asrModel" /></label>
        </div>
        <label>ASR Base URL（智谱/百炼/豆包可留空用官方默认）
          <input type="text" id="asrBaseUrl" placeholder="例如 https://api.siliconflow.cn/v1 或 http://127.0.0.1:8000/v1" />
        </label>
        <div class="row">
          <label style="flex:1;margin-top:4px">ASR API Key / Token<input type="password" id="asrApiKey" placeholder="留空保持已保存密钥" /></label>
          <label style="flex:0.8;margin-top:4px" id="asrAppIdWrap">ASR AppID（豆包用）<input type="text" id="asrAppId" placeholder="可选" /></label>
        </div>

        <hr />
        <div class="sub">TTS 语音播报（默认微软 Edge 免费高拟真神经语音，告别系统人机声）</div>
        <div class="row">
          <label style="flex:1.4;margin-top:4px">TTS 厂商协议
            <select id="ttsProvider">
              <option value="edge">微软 Edge 神经语音（免费零 Key 推荐）</option>
              <option value="doubao">火山引擎 · 豆包语音大模型（原生多情感）</option>
              <option value="dashscope">阿里云百炼 · DashScope（Qwen-TTS / CosyVoice）</option>
              <option value="openai">OpenAI 兼容（OpenAI / 硅基流动 / 智谱 / 本地）</option>
              <option value="system">系统自带语音（纯离线兜底）</option>
            </select>
          </label>
          <label style="flex:0.7;margin-top:4px">语速 (0.5~2.0)<input type="number" step="0.1" min="0.5" max="2.0" id="ttsSpeed" /></label>
          <label style="flex:0.7;margin-top:4px" id="ttsFormatWrap">返回格式
            <select id="ttsFormat">
              <option value="mp3">mp3</option>
              <option value="wav">wav</option>
            </select>
          </label>
        </div>

        <div id="ttsEdgeSection">
          <label>Edge 中文神经音色（免费零 Key，选好点保存立刻可试听）
            <select id="ttsEdgeVoice">
              <option value="zh-CN-XiaoxiaoNeural">晓晓 · 温暖自然女声（推荐）</option>
              <option value="zh-CN-XiaoyiNeural">晓伊 · 活泼亲切女声</option>
              <option value="zh-CN-YunxiNeural">云希 · 阳光少年男声</option>
              <option value="zh-CN-YunjianNeural">云健 · 沉稳活力男声</option>
              <option value="zh-CN-YunyangNeural">云扬 · 清晰干练男声</option>
              <option value="zh-CN-liaoning-XiaobeiNeural">晓北 · 东北俏皮女声</option>
              <option value="zh-TW-HsiaoChenNeural">晓臻 · 温柔台湾女声</option>
            </select>
          </label>
        </div>

        <div id="ttsDoubaoSection" style="display:none">
          <div class="row">
            <label style="flex:0.7;margin-top:4px">豆包接口版本
              <select id="ttsDoubaoVer">
                <option value="v1">V1 (/api/v1/tts · AppID + Token)</option>
                <option value="v3">V3 (/api/v3/tts · Seed-TTS 2.0)</option>
              </select>
            </label>
            <label style="flex:1;margin-top:4px">AppID<input type="text" id="ttsAppId" placeholder="火山引擎控制台 AppID" /></label>
          </div>
          <div class="row">
            <label style="flex:1;margin-top:4px">Cluster (V1)<input type="text" id="ttsCluster" placeholder="volcano_tts" /></label>
            <label style="flex:1;margin-top:4px">Resource-Id (V3)<input type="text" id="ttsResourceId" placeholder="seed-tts-2.0" /></label>
          </div>
        </div>

        <div id="ttsCloudSection">
          <label id="ttsBaseUrlWrap">TTS Base URL（豆包/百炼留空自动走官方接口，OpenAI/硅基流动/智谱必填）
            <input type="text" id="ttsBaseUrl" placeholder="例如 https://api.siliconflow.cn/v1 或 https://open.bigmodel.cn/api/paas/v4" />
          </label>
          <div class="row">
            <label style="flex:1;margin-top:4px" id="ttsModelWrap">TTS Model<input type="text" id="ttsModel" /></label>
            <label style="flex:1;margin-top:4px">音色 Voice / Speaker<input type="text" id="ttsVoice" placeholder="如 Cherry / zh_female_shuangkuaisisi_moon_bigtts" /></label>
            <label style="flex:1;margin-top:4px">TTS API Key / Token<input type="password" id="ttsApiKey" placeholder="留空保持已保存密钥" /></label>
          </div>
          <label class="check" id="ttsInstructWrap"><input type="checkbox" id="ttsSendInstructions" /> 透传情绪自然语言 instructions（OpenAI gpt-4o-mini-tts 等支持）</label>
        </div>
        <label class="check"><input type="checkbox" id="ttsFallbackSystem" /> 断网或云端 TTS 报错时自动回退本机系统语音兜底</label>
      </div>
    </div>
    <div class="row" style="margin-top:16px">
      <button id="saveBtn">保存并热生效</button>
      <span id="saveMsg" class="msg"></span>
    </div>
  </section>
</div>
<script>
const $ = id => document.getElementById(id);
let hydratedForm = false;
function renderList(el, items, emptyText, fmt) {
  el.innerHTML = items.length ? items.map(i => '<li>' + fmt(i) + '</li>').join('') : '<li class="empty">' + emptyText + '</li>';
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}
async function loadStatus(forceForm = false) {
  const res = await fetch('/api/status');
  const d = await res.json();
  const badge = $('connBadge');
  if (d.game_status === 'loaded' && d.game_reachable) {
    badge.className = 'badge ok'; badge.textContent = '已进入存档 · StarDojo 在线';
  } else if (d.game_reachable) {
    badge.className = 'badge warn'; badge.textContent = 'StarDojo 在线 · 未读档 (' + d.game_status + ')';
  } else {
    badge.className = 'badge err'; badge.textContent = '未连接游戏 (' + d.game_status + ')';
  }
  const prof = d.brief?.save_profile;
  const modCaps = d.mod_capabilities;
  const lastPush = d.last_game_push_event;
  const modText = modCaps
    ? '<code>v' + esc(modCaps.mod_version) + '</code> (' + esc((modCaps.capabilities || []).join(', ')) + ')'
    : (d.game_reachable ? '<code>经典 StarDojo</code> (或未探测)' : '-');
  const pushText = lastPush
    ? '<code>' + esc(lastPush.event) + '</code>' + (lastPush.location ? ' @ ' + esc(lastPush.location) : '') + ' (' + esc((lastPush.received_at || '').slice(11, 19)) + ')'
    : '暂无';
  const rows = [
    ['当前存档', prof ? esc(prof.player_name || prof.display_name) + ' (<code>' + esc(prof.directory_name) + '</code>)' : '未加载'],
    ['游戏记录', prof ? esc(prof.last_game_clock_text || '未知') + ' · 金币 ' + (prof.last_balance ?? '未知') + 'G' : '-'],
    ['Mod 协议', modText + ' · 最近推送: ' + pushText],
    ['DSH 会话', d.active_session_id ? '<code>' + esc(d.active_session_id) + '</code> (' + (d.dsh_busy ? '忙碌' : '空闲') + ')' : '等待切换到星露谷模式'],
    ['对话与风格', 'style = <code>' + esc(d.config.chat.personaStyle || 'casual') + '</code> · temperature = <code>' + (d.config.chat.temperature ?? '默认') + '</code>' + (d.config.chat.maxTokens ? ', maxTokens = <code>' + d.config.chat.maxTokens + '</code>' : '')],
    ['视觉与记忆', '视觉工具: <code>' + (d.config.vision?.enabled ? (d.config.vision?.model ? '副模型 ' + esc(d.config.vision.model) + (d.config.vision.maxTokens ? ' (max ' + d.config.vision.maxTokens + ')' : '') : '主模型直看') : '关') + '</code> · 记忆提炼: <code>' + (d.config.memory?.autoExtract ? '开' : '关') + '</code> (已提炼 ' + (d.memory_extracted_count || 0) + ')'],
    ['配置文件', '<code>' + esc(d.config_path) + '</code>'],
  ];
  $('statusKv').innerHTML = rows.map(([k, v]) => '<div class="k">' + k + '</div><div>' + v + '</div>').join('');

  const v = d.voice || {};
  const vBadge = $('voiceBadge');
  if (!v.enabled) { vBadge.className = 'badge'; vBadge.textContent = '未开启'; }
  else if (v.state === 'speaking') { vBadge.className = 'badge ok'; vBadge.textContent = '播报中'; }
  else if (v.state === 'listening_ptt' || v.state === 'listening_vad') { vBadge.className = 'badge warn'; vBadge.textContent = '录音中 (' + v.state + ')'; }
  else if (v.state === 'followup') { vBadge.className = 'badge ok'; vBadge.textContent = '连续追问窗口'; }
  else { vBadge.className = 'badge ok'; vBadge.textContent = '待命中 (' + (v.state || 'standby') + ')'; }

  const pct = Math.min(100, Math.round(((v.current_rms || 0) / Math.max(0.05, (v.effective_threshold || 0.02) * 3)) * 100));
  const vRows = [
    ['触发模式', (v.ptt_enabled ? '按键 ' + esc(v.ptt_hotkey) + ' · 手柄 ' + esc(v.ptt_gamepad) : '按键关闭') + ' / ' + (v.wake_word_enabled ? '唤醒词「' + esc(v.wake_phrase) + '」' : '唤醒词关闭')],
    ['TTS & 情绪', '引擎 <code>' + esc(v.tts_provider || 'edge') + '</code> · 链路 <code>' + esc(v.playback_mode || (v.streaming_tts ? 'streaming' : 'batch')) + '</code> · 情绪 <code>' + esc(v.last_emotion_label || v.last_emotion || '自然') + '</code>' + (v.last_emotion_reason ? ' (' + esc(v.last_emotion_reason) + ')' : '')],
    ['硬件状态', '辅助进程: <code>' + (v.helper_running ? '运行中' : '未启动') + '</code> · 麦克风: <code>' + (v.mic_available ? '已就绪' : '未捕获') + '</code> (帧 ' + (v.audio_chunks_seen || 0) + ')'],
    ['实时音量', '当前 <code>' + (v.current_rms ?? 0) + '</code> · 峰值 <code>' + (v.peak_rms ?? 0) + '</code> · 底噪 <code>' + (v.noise_floor ?? 0) + '</code> · 触发线 <code>' + (v.effective_threshold ?? 0) + '</code><div class="meter"><div style="width:' + pct + '%"></div></div>'],
    ['最近识别', v.last_transcript ? esc(v.last_transcript) + ' (' + esc(v.last_triggered_by || '-') + (v.last_user_emotion_label ? ' · 玩家语气:' + esc(v.last_user_emotion_label) : '') + ')' : '-'],
    ['最近播报', v.last_spoken ? esc(v.last_spoken) : '-'],
    ['日志文件', v.debug_log_path ? '<code>' + esc(v.debug_log_path) + '</code>' : '-'],
    ['异常信息', v.last_error ? '<span style="color:var(--err)">' + esc(v.last_error) + '</span>' : '无'],
  ];
  $('voiceKv').innerHTML = vRows.map(([k, val]) => '<div class="k">' + k + '</div><div>' + val + '</div>').join('');
  const vLogs = Array.isArray(v.logs) ? v.logs : [];
  $('voiceLogBox').innerHTML = vLogs.length
    ? vLogs.slice().reverse().map(l => '<div><span class="ts">[' + esc(l.ts) + ']</span><span class="ev">' + esc(l.event) + '</span>' + esc(l.detail) + '</div>').join('')
    : '<span class="empty">暂无语音日志（开启语音后自动记录 VAD、ASR 原始识别与唤醒词命中情况）</span>';
  window.__voiceEnabledLive = !!v.enabled;

  renderList($('goalsList'), d.brief?.goals || [], '暂无活跃目标', g =>
    esc(g.title) + (g.constraints?.reserve_gold != null ? ' (留款 ' + g.constraints.reserve_gold + 'G)' : '') + (g.needs_recheck ? ' <b>[待回档确认]</b>' : '')
  );
  renderList($('remindersList'), d.brief?.reminders || [], '暂无待触发提醒', r =>
    esc(r.title) + ' <code>' + esc(JSON.stringify(r.trigger)) + '</code>'
  );
  renderList($('prefsList'), d.brief?.preferences || [], '暂无已保存偏好', p =>
    '<code>' + esc(p.key) + '</code> = ' + esc(p.value) + ' (' + esc(p.scope) + ')'
  );

  if (!hydratedForm || forceForm) {
    hydratedForm = true;
    window.__defaultBasePersona = d.default_base_persona || '';
    const c = d.config;
    $('chatTemp').value = c.chat.temperature ?? '';
    $('chatMaxTokens').value = c.chat.maxTokens ?? '';
    $('chatReasoningEffort').value = c.chat.reasoningEffort || '';
    $('personaStyle').value = c.chat.personaStyle || 'casual';
    $('basePersona').value = c.chat.basePersona || window.__defaultBasePersona || '';
    $('extraPersona').value = c.chat.extraPersona || '';
    $('gamePort').value = c.game.port;
    $('smapiLogPath').value = c.game.smapiLogPath || '';
    $('pollSeconds').value = c.game.pollSeconds;
    $('modPushEnabled').checked = c.game.mod?.pushEnabled !== false;
    $('modTimePushStep').value = String(c.game.mod?.timePushStepMinutes ?? 30);
    $('modSampleRate').value = c.game.mod?.sampleRate ?? 0;
    $('modLowHealthRatio').value = c.game.mod?.lowHealthRatio ?? 0.35;
    $('proEnabled').checked = !!c.proactive.enabled;
    $('proQuiet').checked = !!c.proactive.quiet;
    $('saveShots').checked = !!c.game.saveScreenshots;
    $('visionEnabled').checked = !!c.vision?.enabled;
    $('visionModel').value = c.vision?.model || '';
    $('visionMaxTokens').value = c.vision?.maxTokens ?? '';
    $('memoryAutoExtract').checked = !!c.memory?.autoExtract;
    $('proCooldown').value = c.proactive.cooldownSeconds;
    $('judgeModel').value = c.proactive.judgeModel || '';

    $('voiceEnabled').checked = !!c.voice.enabled;
    $('voiceSpeakReplies').checked = !!c.voice.speakReplies;
    $('voiceStreamingTts').checked = c.voice.streamingTts !== false;
    $('voiceAttachLiveContext').checked = c.voice.attachLiveContext !== false;
    $('voiceEmotionEnabled').checked = c.voice.emotion?.enabled !== false;
    $('voiceLlmEmotionTag').checked = c.voice.emotion?.llmTagEnabled !== false;
    $('voiceEmotionInlineTags').checked = c.voice.emotion?.inlineTags !== false;
    $('voiceAsrEmotion').checked = c.voice.emotion?.asrEmotionEnabled !== false;
    $('voiceEmotionIntensity').value = c.voice.emotion?.intensity ?? 1.0;
    $('voiceLinkPersona').checked = !!c.voice.linkPersonaVoice;
    $('voiceChime').checked = !!c.voice.chimeOnWake;
    $('voiceWake').checked = !!c.voice.wakeWord.enabled;
    $('voicePhrase').value = c.voice.wakeWord.phrase || '';
    $('voiceAliases').value = c.voice.wakeWord.aliases || '';
    $('voiceVad').value = c.voice.wakeWord.vadThreshold;
    $('voiceSilence').value = c.voice.wakeWord.silenceMs;
    $('voicePtt').checked = !!c.voice.pushToTalk.enabled;
    $('voiceHotkey').value = c.voice.pushToTalk.hotkey || 'RightAlt';
    $('voiceGamepad').value = c.voice.pushToTalk.gamepadButton || 'R3';
    $('voiceFollowUp').value = c.voice.followUpWindowSeconds;

    $('asrProvider').value = c.voice.asr?.provider || 'openai';
    $('asrBaseUrl').value = c.voice.asr?.baseUrl || '';
    $('asrModel').value = c.voice.asr?.model || '';
    $('asrAppId').value = c.voice.asr?.appId || '';
    $('asrApiKey').value = '';
    $('asrApiKey').placeholder = c.voice.asr?.hasApiKey ? '已保存密钥（留空保持不变）' : '填写 ASR API Key（本地服务可留空）';

    $('ttsProvider').value = c.voice.tts?.provider || 'edge';
    $('ttsEdgeVoice').value = c.voice.tts?.edgeVoice || 'zh-CN-XiaoxiaoNeural';
    $('ttsFormat').value = c.voice.tts?.format || 'mp3';
    $('ttsSpeed').value = c.voice.tts?.speed ?? 1.0;
    $('ttsDoubaoVer').value = c.voice.tts?.doubaoApiVersion || 'v1';
    $('ttsAppId').value = c.voice.tts?.appId || '';
    $('ttsCluster').value = c.voice.tts?.cluster || 'volcano_tts';
    $('ttsResourceId').value = c.voice.tts?.resourceId || 'seed-tts-2.0';
    $('ttsBaseUrl').value = c.voice.tts?.baseUrl || '';
    $('ttsModel').value = c.voice.tts?.model || '';
    $('ttsVoice').value = c.voice.tts?.voice || '';
    $('ttsSendInstructions').checked = !!c.voice.tts?.sendInstructions;
    $('ttsFallbackSystem').checked = c.voice.tts?.fallbackToSystem !== false;
    $('ttsApiKey').value = '';
    $('ttsApiKey').placeholder = c.voice.tts?.hasApiKey ? '已保存密钥（留空保持不变）' : '填写 TTS API Key / Token';
    syncProviderVisibility();
  }
}

function syncProviderVisibility() {
  const tp = $('ttsProvider').value;
  $('ttsEdgeSection').style.display = tp === 'edge' ? '' : 'none';
  $('ttsDoubaoSection').style.display = tp === 'doubao' ? '' : 'none';
  $('ttsCloudSection').style.display = (tp === 'edge' || tp === 'system') ? 'none' : '';
  $('ttsFormatWrap').style.display = (tp === 'edge' || tp === 'system') ? 'none' : '';
  $('ttsModelWrap').style.display = tp === 'doubao' ? 'none' : '';
  $('ttsInstructWrap').style.display = tp === 'openai' ? '' : 'none';
  const ap = $('asrProvider').value;
  $('asrAppIdWrap').style.display = ap === 'doubao' ? '' : 'none';
}
$('ttsProvider').onchange = syncProviderVisibility;
$('asrProvider').onchange = syncProviderVisibility;

$('refreshBtn').onclick = () => loadStatus(true);
$('resetBasePersonaBtn').onclick = () => {
  $('basePersona').value = window.__defaultBasePersona || '';
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已恢复默认人设文案（点击下方「保存并热生效」即可生效）';
};
$('syncModBtn').onclick = async () => {
  $('modSyncMsg').textContent = '正在同步到 Mod...';
  const r = await (await fetch('/api/mod/sync-config', { method: 'POST' })).json();
  $('modSyncMsg').style.color = r.ok ? 'var(--accent)' : 'var(--warn)';
  $('modSyncMsg').textContent = r.ok
    ? '同步成功 (Mod v' + (r.mod_version || '1.2+') + ' · step=' + (r.config?.time_push_step_minutes ?? '-') + 'm, sample=' + (r.config?.sample_rate ?? 0) + ')'
    : ('同步未成功：' + (r.message || '游戏未运行或处于暂停状态'));
  loadStatus(false);
};
$('presetEdge').onclick = () => {
  $('ttsProvider').value = 'edge';
  $('ttsEdgeVoice').value = 'zh-CN-XiaoxiaoNeural';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--accent)';
  $('saveMsg').textContent = '已切换微软 Edge 免费神经语音（晓晓，零 API Key），点保存后即可直接试听！';
};
$('presetDoubaoV1').onclick = () => {
  $('ttsProvider').value = 'doubao';
  $('ttsDoubaoVer').value = 'v1';
  $('ttsCluster').value = 'volcano_tts';
  $('ttsBaseUrl').value = '';
  $('ttsFormat').value = 'mp3';
  $('ttsVoice').value = 'zh_female_shuangkuaisisi_moon_bigtts';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入豆包 TTS V1 多情感参数（补全 AppID 和 Access Token 后点保存）';
};
$('presetDoubaoV3').onclick = () => {
  $('ttsProvider').value = 'doubao';
  $('ttsDoubaoVer').value = 'v3';
  $('ttsResourceId').value = 'seed-tts-2.0';
  $('ttsBaseUrl').value = '';
  $('ttsFormat').value = 'mp3';
  $('ttsVoice').value = 'zh_female_shuangkuaisisi_moon_bigtts';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入豆包 TTS V3 (Seed-TTS 2.0) 参数（填入 API Key / AppID 后点保存）';
};
$('presetDashscopeRealtime').onclick = () => {
  $('asrProvider').value = 'dashscope';
  $('asrBaseUrl').value = '';
  $('asrModel').value = 'qwen-audio-3.1-asr-flash';
  $('ttsProvider').value = 'dashscope';
  $('ttsBaseUrl').value = '';
  $('ttsModel').value = 'qwen-audio-3.1-tts-flash';
  $('ttsVoice').value = 'longanhuan_v3.1';
  $('ttsFormat').value = 'mp3';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入百炼 3.1 套件（qwen-audio-3.1-asr-flash + qwen-audio-3.1-tts-flash / longanhuan_v3.1，填入 DashScope API Key 后点保存）';
};
$('presetDashscopeCosy').onclick = () => {
  $('asrProvider').value = 'dashscope';
  $('asrBaseUrl').value = '';
  $('asrModel').value = 'qwen3-asr-flash';
  $('ttsProvider').value = 'dashscope';
  $('ttsBaseUrl').value = '';
  $('ttsModel').value = 'cosyvoice-v3-flash';
  $('ttsVoice').value = 'longanyang';
  $('ttsFormat').value = 'mp3';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入阿里云百炼 CosyVoice WSS 参数（自动走 wss://dashscope.aliyuncs.com/api-ws/v1/inference，填入 DashScope API Key 后点保存）';
};
$('presetDashscope').onclick = () => {
  $('asrProvider').value = 'dashscope';
  $('asrBaseUrl').value = '';
  $('asrModel').value = 'qwen3-asr-flash';
  $('ttsProvider').value = 'dashscope';
  $('ttsBaseUrl').value = '';
  $('ttsModel').value = 'qwen3-tts-flash';
  $('ttsVoice').value = 'Cherry';
  $('ttsFormat').value = 'wav';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入阿里云百炼 Qwen-TTS HTTP 参数（填入 DashScope API Key 后点保存）';
};
$('presetZhipu').onclick = () => {
  $('asrProvider').value = 'zhipu';
  $('asrBaseUrl').value = 'https://open.bigmodel.cn/api/paas/v4';
  $('asrModel').value = 'glm-asr-2512';
  $('ttsProvider').value = 'openai';
  $('ttsFormat').value = 'wav';
  $('ttsBaseUrl').value = 'https://open.bigmodel.cn/api/paas/v4';
  $('ttsModel').value = 'glm-tts';
  $('ttsVoice').value = 'tongtong';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入智谱 BigModel 参数（需填写开放平台标准 API Key，点保存生效）';
};
$('presetSilicon').onclick = () => {
  $('asrProvider').value = 'openai';
  $('asrBaseUrl').value = 'https://api.siliconflow.cn/v1';
  $('asrModel').value = 'FunAudioLLM/SenseVoiceSmall';
  $('ttsProvider').value = 'openai';
  $('ttsFormat').value = 'mp3';
  $('ttsBaseUrl').value = 'https://api.siliconflow.cn/v1';
  $('ttsModel').value = 'FunAudioLLM/CosyVoice2-0.5B';
  $('ttsVoice').value = 'FunAudioLLM/CosyVoice2-0.5B:alex';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入硅基流动参数（填写 API Key 后点保存生效）';
};
$('presetLocal').onclick = () => {
  $('asrProvider').value = 'openai';
  $('asrBaseUrl').value = 'http://127.0.0.1:8000/v1';
  $('asrModel').value = 'whisper-1';
  $('ttsProvider').value = 'edge';
  syncProviderVisibility();
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入本机 Whisper + 微软 Edge 免费神经语音参数（无需 API Key，点保存生效）';
};
$('testTtsBtn').onclick = async () => {
  const emo = $('testEmotion').value;
  const customText = $('testTtsText').value.trim();
  $('voiceTestMsg').textContent = '正在合成并试听语音...';
  const r = await (await fetch('/api/voice/test-tts', {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ emotion: emo || null, ...(customText ? { text: customText } : {}) }),
  })).json();
  const ap = r.appliedParams;
  const apStr = ap ? (' · rate=' + ap.speed + ' pitch=' + ap.pitch + ' vol=' + ap.volume + (ap.hasInstruction ? ' inst=on' : '') + (ap.inlineTag ? ' ' + ap.inlineTag : '')) : '';
  $('voiceTestMsg').textContent = r.ok
    ? '播报完成 (' + (r.provider || 'edge') + (r.emotion ? ' · ' + r.emotion : '') + apStr + (r.fallbackFrom ? ' · 已从 ' + r.fallbackFrom + ' 降级' : '') + ')'
    : ('播报失败：' + (r.message || '未知错误'));
  loadStatus(false);
};
$('stopTtsBtn').onclick = async () => {
  await fetch('/api/voice/stop', { method: 'POST' });
  $('voiceTestMsg').textContent = '已停止当前播报';
  loadStatus(false);
};
$('simVoiceBtn').onclick = async () => {
  const txt = $('simText').value.trim();
  if (!txt) return;
  $('voiceTestMsg').textContent = '正在模拟语音输入...';
  const r = await (await fetch('/api/voice/simulate', {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ text: txt, requireWakeWord: true }),
  })).json();
  $('voiceTestMsg').textContent = r.handled
    ? (r.wakeOnly ? ('已唤醒「' + r.phrase + '」，进入追问窗口！') : ('已识别并发送到 DSH：' + r.command))
    : ('未触发（原因：' + (r.reason || r.message || '未匹配唤醒词') + '）');
  loadStatus(false);
};
$('saveBtn').onclick = async () => {
  const msg = $('saveMsg');
  msg.textContent = '保存中...';
  const payload = {
    chat: {
      temperature: $('chatTemp').value === '' ? null : Number($('chatTemp').value),
      maxTokens: $('chatMaxTokens').value === '' ? null : Number($('chatMaxTokens').value),
      reasoningEffort: $('chatReasoningEffort').value,
      personaStyle: $('personaStyle').value,
      basePersona: $('basePersona').value,
      extraPersona: $('extraPersona').value,
    },
    game: {
      port: Number($('gamePort').value),
      smapiLogPath: $('smapiLogPath').value,
      pollSeconds: Number($('pollSeconds').value),
      saveScreenshots: $('saveShots').checked,
      mod: {
        pushEnabled: $('modPushEnabled').checked,
        timePushStepMinutes: Number($('modTimePushStep').value),
        sampleRate: Number($('modSampleRate').value),
        lowHealthRatio: Number($('modLowHealthRatio').value),
      },
    },
    proactive: {
      enabled: $('proEnabled').checked,
      quiet: $('proQuiet').checked,
      cooldownSeconds: Number($('proCooldown').value),
      judgeModel: $('judgeModel').value,
    },
    vision: {
      enabled: $('visionEnabled').checked,
      model: $('visionModel').value,
      maxTokens: $('visionMaxTokens').value === '' ? null : Number($('visionMaxTokens').value),
    },
    memory: {
      autoExtract: $('memoryAutoExtract').checked,
    },
    voice: {
      enabled: $('voiceEnabled').checked,
      speakReplies: $('voiceSpeakReplies').checked,
      streamingTts: $('voiceStreamingTts').checked,
      attachLiveContext: $('voiceAttachLiveContext').checked,
      linkPersonaVoice: $('voiceLinkPersona').checked,
      chimeOnWake: $('voiceChime').checked,
      emotion: {
        enabled: $('voiceEmotionEnabled').checked,
        llmTagEnabled: $('voiceLlmEmotionTag').checked,
        inlineTags: $('voiceEmotionInlineTags').checked,
        asrEmotionEnabled: $('voiceAsrEmotion').checked,
        intensity: Number($('voiceEmotionIntensity').value),
      },
      wakeWord: {
        enabled: $('voiceWake').checked,
        phrase: $('voicePhrase').value,
        aliases: $('voiceAliases').value,
        vadThreshold: Number($('voiceVad').value),
        silenceMs: Number($('voiceSilence').value),
      },
      pushToTalk: {
        enabled: $('voicePtt').checked,
        hotkey: $('voiceHotkey').value,
        gamepadButton: $('voiceGamepad').value,
      },
      followUpWindowSeconds: Number($('voiceFollowUp').value),
      asr: {
        provider: $('asrProvider').value,
        baseUrl: $('asrBaseUrl').value,
        model: $('asrModel').value,
        appId: $('asrAppId').value,
        apiKey: $('asrApiKey').value === '' ? '__KEEP__' : $('asrApiKey').value,
      },
      tts: {
        provider: $('ttsProvider').value,
        edgeVoice: $('ttsEdgeVoice').value,
        doubaoApiVersion: $('ttsDoubaoVer').value,
        appId: $('ttsAppId').value,
        cluster: $('ttsCluster').value,
        resourceId: $('ttsResourceId').value,
        format: $('ttsFormat').value,
        speed: Number($('ttsSpeed').value),
        baseUrl: $('ttsBaseUrl').value,
        model: $('ttsModel').value,
        voice: $('ttsVoice').value,
        sendInstructions: $('ttsSendInstructions').checked,
        fallbackToSystem: $('ttsFallbackSystem').checked,
        apiKey: $('ttsApiKey').value === '' ? '__KEEP__' : $('ttsApiKey').value,
      },
    },
  };
  const res = await fetch('/api/config', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) });
  const data = await res.json();
  if (res.ok) {
    msg.style.color = 'var(--accent)';
    msg.textContent = '已保存并热生效！';
    await loadStatus(true);
  } else {
    msg.style.color = 'var(--err)';
    msg.textContent = data.message || '保存失败';
  }
};
loadStatus(true);
let pollTick = 0;
setInterval(() => {
  pollTick++;
  if (window.__voiceEnabledLive || pollTick % 4 === 0) loadStatus(false);
}, 1500);
</script>
</body>
</html>`

export function startStatusPanel(runtime, { host = '127.0.0.1', port = 8766 } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}:${port}`)
      if (req.method === 'GET' && url.pathname === '/health') {
        jsonResponse(res, 200, { status: 'ok' })
        return
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const body = Buffer.from(PANEL_HTML, 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length })
        res.end(body)
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const snap = await runtime.statusSnapshot()
        snap.config = redactConfigForClient(snap.config)
        snap.default_base_persona = DEFAULT_BASE_PERSONA
        jsonResponse(res, 200, snap)
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/brief') {
        jsonResponse(res, 200, runtime.formatInitialBrief())
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/config') {
        jsonResponse(res, 200, redactConfigForClient(runtime.configManager.get()))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/config') {
        const patch = await readJsonBody(req)
        const updated = runtime.configManager.update(patch)
        jsonResponse(res, 200, { ok: true, config: redactConfigForClient(updated) })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/game-event') {
        const body = await readJsonBody(req)
        jsonResponse(res, 200, runtime.handleGameEventPush(body))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/mod/sync-config') {
        const out = await runtime.syncModConfig({ silent: false })
        jsonResponse(res, out?.ok ? 200 : 200, out)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/test-tts') {
        const body = await readJsonBody(req)
        if (!runtime.voiceController) {
          jsonResponse(res, 503, { ok: false, message: '语音控制器未初始化' })
          return
        }
        const out = await runtime.voiceController.testSpeak(body?.text || undefined, {
          emotion: body?.emotion || null,
        })
        jsonResponse(res, out.ok ? 200 : 400, out)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/stop') {
        if (runtime.voiceController?.stopSpeaking) {
          runtime.voiceController.stopSpeaking()
        } else {
          runtime.voiceController?.tts?.stop()
        }
        jsonResponse(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/simulate') {
        const body = await readJsonBody(req)
        if (!runtime.voiceController) {
          jsonResponse(res, 503, { ok: false, message: '语音控制器未初始化' })
          return
        }
        const out = await runtime.voiceController.handleTranscript(body?.text || '', {
          source: 'panel_simulate',
          requireWakeWord: body?.requireWakeWord !== false,
        })
        jsonResponse(res, 200, out)
        return
      }
      jsonResponse(res, 404, { ok: false, message: 'Not Found' })
    } catch (err) {
      jsonResponse(res, 400, { ok: false, message: err?.message || '请求处理失败' })
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      const addr = server.address()
      const actualPort = typeof addr === 'object' && addr ? addr.port : port
      resolve({
        server,
        url: `http://${host}:${actualPort}`,
        port: actualPort,
        close: () => new Promise((done) => {
          server.close(() => done())
          server.closeIdleConnections?.()
          server.closeAllConnections?.()
        }),
      })
    })
  })
}
