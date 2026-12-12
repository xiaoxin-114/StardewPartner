/**
 * Lightweight zero-dependency local status & configuration dashboard (default http://127.0.0.1:8766).
 * Phase 2 upgrade: live voice status, TTS/wake-word test triggers, ASR/TTS/Vision/Memory config,
 * and C# StarDojo Mod push-event receiver (`POST /api/game-event`).
 */

import http from 'node:http'

import { redactConfigForClient } from './config.mjs'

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
      <h1>星露谷陪玩助手（DSH 插件 · 二期状态与配置）</h1>
      <div class="sub">实时查看游戏连接、目标/提醒与本机语音状态，调整参数保存即热生效。</div>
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
        <button class="sec" id="testTtsBtn">测试语音播报</button>
        <button class="danger" id="stopTtsBtn">停止播报</button>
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
        <label>搭子说话风格（每轮实时生效，内置去 AI 腔活人感底座）
          <select id="personaStyle">
            <option value="casual">随和搭子（默认 · 轻松自然连麦感）</option>
            <option value="warm">温柔老玩家（耐心鼓励 · 照顾节奏）</option>
            <option value="banter">吐槽损友（嘴毒心热 · 爱开小玩笑）</option>
            <option value="concise">干练速通党（极简高效 · 直给结论）</option>
          </select>
        </label>
        <label>自定义补充人设 / 回答要求（可热更新，不影响底层工具规则）
          <textarea id="extraPersona" placeholder="例如：叫我老王，别剧透姜岛剧情，重点帮我盯紧社区中心献祭进度"></textarea>
        </label>
        <label>StarDojo 端口（默认 10783）
          <input type="number" min="1" max="65535" id="gamePort" />
        </label>
        <label>SMAPI 日志路径（留空自动探测）
          <input type="text" id="smapiLogPath" placeholder="留空自动探测" />
        </label>
        <label>后台轮询周期（秒）
          <input type="number" min="5" max="3600" id="pollSeconds" />
        </label>
        <label class="check"><input type="checkbox" id="proEnabled" /> 开启后台主动陪玩插话（复用 DSH 模型）</label>
        <label class="check"><input type="checkbox" id="proQuiet" /> 临时静音主动插话（到期提醒仍会送达）</label>
        <label class="check"><input type="checkbox" id="saveShots" /> 后台保存降采样 PNG 截图</label>
        <label class="check"><input type="checkbox" id="visionEnabled" /> 开放视觉看图工具（仅视觉模型时开启）</label>
        <label class="check"><input type="checkbox" id="memoryAutoExtract" /> 异步旁路记忆提炼（空闲时自动沉淀偏好）</label>
        <label>主动插话冷却（秒）
          <input type="number" min="10" max="3600" id="proCooldown" />
        </label>
        <label>主动判断模型覆盖（provider/model，留空复用当前会话模型）
          <input type="text" id="judgeModel" placeholder="例如 zai/glm-4.5-flash" />
        </label>
      </div>

      <div>
        <div class="sub">二期免点击本机语音（双触发兜底，可独立关闭其中一种）</div>
        <label class="check"><input type="checkbox" id="voiceEnabled" /> <b>启用本机免点击语音陪玩</b></label>
        <label class="check"><input type="checkbox" id="voiceSpeakReplies" /> 自动语音播报助手回复与到期提醒</label>
        <label class="check"><input type="checkbox" id="voiceChime" /> 唤醒成功播放提示音</label>

        <hr />
        <label class="check"><input type="checkbox" id="voiceWake" /> 启用特定词唤醒（Wake Word）</label>
        <div class="row">
          <label style="flex:1;margin-top:4px">主唤醒词<input type="text" id="voicePhrase" /></label>
          <label style="flex:1;margin-top:4px">别名（逗号分隔）<input type="text" id="voiceAliases" /></label>
        </div>
        <div class="row">
          <label style="flex:1;margin-top:4px">VAD 音量阈值<input type="number" step="0.005" min="0.003" max="0.5" id="voiceVad" /></label>
          <label style="flex:1;margin-top:4px">停顿判尾(ms)<input type="number" step="50" min="300" max="5000" id="voiceSilence" /></label>
          <label style="flex:1;margin-top:4px">追问窗口(秒)<input type="number" min="0" max="120" id="voiceFollowUp" /></label>
        </div>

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
        </div>

        <hr />
        <div class="sub">快捷填入语音厂商预设（填入后只需补 API Key 并点保存）</div>
        <div class="row" style="margin-top:6px">
          <button type="button" class="sec mini" id="presetZhipu">智谱 BigModel (glm-asr/tts)</button>
          <button type="button" class="sec mini" id="presetSilicon">硅基流动 (SenseVoice/CosyVoice)</button>
          <button type="button" class="sec mini" id="presetLocal">本机 Whisper + 免费系统语音</button>
        </div>

        <hr />
        <div class="sub">ASR 语音转文字（OpenAI Whisper 兼容，如硅基流动 / 智谱 / 本机 Whisper）</div>
        <label>ASR Base URL
          <input type="text" id="asrBaseUrl" placeholder="例如 https://api.siliconflow.cn/v1 或 https://open.bigmodel.cn/api/paas/v4" />
        </label>
        <div class="row">
          <label style="flex:1;margin-top:4px">ASR Model<input type="text" id="asrModel" /></label>
          <label style="flex:1;margin-top:4px">ASR API Key<input type="password" id="asrApiKey" placeholder="留空保持已保存密钥" /></label>
        </div>

        <hr />
        <div class="sub">TTS 语音播报（默认 Windows 系统语音零配置兜底）</div>
        <div class="row">
          <label style="flex:1;margin-top:4px">TTS 引擎
            <select id="ttsProvider">
              <option value="system">系统自带语音（免费零配置）</option>
              <option value="openai">OpenAI 兼容云端/本地 TTS</option>
            </select>
          </label>
          <label style="flex:0.8;margin-top:4px">返回格式
            <select id="ttsFormat">
              <option value="mp3">mp3（通用）</option>
              <option value="wav">wav（智谱必选）</option>
            </select>
          </label>
          <label style="flex:0.8;margin-top:4px">语速 (0.5~2.0)<input type="number" step="0.1" min="0.5" max="2.0" id="ttsSpeed" /></label>
        </div>
        <label>TTS Base URL（仅 openai 模式需要）
          <input type="text" id="ttsBaseUrl" placeholder="例如 https://api.siliconflow.cn/v1 或 https://open.bigmodel.cn/api/paas/v4" />
        </label>
        <div class="row">
          <label style="flex:1;margin-top:4px">TTS Model<input type="text" id="ttsModel" /></label>
          <label style="flex:1;margin-top:4px">TTS Voice<input type="text" id="ttsVoice" /></label>
          <label style="flex:1;margin-top:4px">TTS API Key<input type="password" id="ttsApiKey" placeholder="留空保持已保存密钥" /></label>
        </div>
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
  const rows = [
    ['当前存档', prof ? esc(prof.player_name || prof.display_name) + ' (<code>' + esc(prof.directory_name) + '</code>)' : '未加载'],
    ['游戏记录', prof ? esc(prof.last_game_clock_text || '未知') + ' · 金币 ' + (prof.last_balance ?? '未知') + 'G' : '-'],
    ['DSH 会话', d.active_session_id ? '<code>' + esc(d.active_session_id) + '</code> (' + (d.dsh_busy ? '忙碌' : '空闲') + ')' : '等待切换到星露谷模式'],
    ['对话与风格', 'style = <code>' + esc(d.config.chat.personaStyle || 'casual') + '</code> · temperature = <code>' + (d.config.chat.temperature ?? '默认') + '</code>' + (d.config.chat.maxTokens ? ', maxTokens = <code>' + d.config.chat.maxTokens + '</code>' : '')],
    ['二期特性', '视觉工具: <code>' + (d.config.vision?.enabled ? '开' : '关') + '</code> · 记忆提炼: <code>' + (d.config.memory?.autoExtract ? '开' : '关') + '</code> (已提炼 ' + (d.memory_extracted_count || 0) + ')'],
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
    ['触发模式', (v.wake_word_enabled ? '唤醒词「' + esc(v.wake_phrase) + '」' : '唤醒词关闭') + ' / ' + (v.ptt_enabled ? '按键 ' + esc(v.ptt_hotkey) + ' · 手柄 ' + esc(v.ptt_gamepad) : '按键关闭')],
    ['硬件状态', '辅助进程: <code>' + (v.helper_running ? '运行中' : '未启动') + '</code> · 麦克风: <code>' + (v.mic_available ? '已就绪' : '未捕获') + '</code> (帧 ' + (v.audio_chunks_seen || 0) + ')'],
    ['实时音量', '当前 <code>' + (v.current_rms ?? 0) + '</code> · 峰值 <code>' + (v.peak_rms ?? 0) + '</code> · 底噪 <code>' + (v.noise_floor ?? 0) + '</code> · 触发线 <code>' + (v.effective_threshold ?? 0) + '</code><div class="meter"><div style="width:' + pct + '%"></div></div>'],
    ['最近识别', v.last_transcript ? esc(v.last_transcript) + ' (' + esc(v.last_triggered_by || '-') + ')' : '-'],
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
    const c = d.config;
    $('chatTemp').value = c.chat.temperature ?? '';
    $('chatMaxTokens').value = c.chat.maxTokens ?? '';
    $('personaStyle').value = c.chat.personaStyle || 'casual';
    $('extraPersona').value = c.chat.extraPersona || '';
    $('gamePort').value = c.game.port;
    $('smapiLogPath').value = c.game.smapiLogPath || '';
    $('pollSeconds').value = c.game.pollSeconds;
    $('proEnabled').checked = !!c.proactive.enabled;
    $('proQuiet').checked = !!c.proactive.quiet;
    $('saveShots').checked = !!c.game.saveScreenshots;
    $('visionEnabled').checked = !!c.vision?.enabled;
    $('memoryAutoExtract').checked = !!c.memory?.autoExtract;
    $('proCooldown').value = c.proactive.cooldownSeconds;
    $('judgeModel').value = c.proactive.judgeModel || '';

    $('voiceEnabled').checked = !!c.voice.enabled;
    $('voiceSpeakReplies').checked = !!c.voice.speakReplies;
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

    $('asrBaseUrl').value = c.voice.asr?.baseUrl || '';
    $('asrModel').value = c.voice.asr?.model || '';
    $('asrApiKey').value = '';
    $('asrApiKey').placeholder = c.voice.asr?.hasApiKey ? '已保存密钥（留空保持不变）' : '填写 ASR API Key（本地服务可留空）';

    $('ttsProvider').value = c.voice.tts?.provider || 'system';
    $('ttsFormat').value = c.voice.tts?.format || 'mp3';
    $('ttsSpeed').value = c.voice.tts?.speed ?? 1.0;
    $('ttsBaseUrl').value = c.voice.tts?.baseUrl || '';
    $('ttsModel').value = c.voice.tts?.model || '';
    $('ttsVoice').value = c.voice.tts?.voice || '';
    $('ttsApiKey').value = '';
    $('ttsApiKey').placeholder = c.voice.tts?.hasApiKey ? '已保存密钥（留空保持不变）' : '填写 TTS API Key';
  }
}

$('refreshBtn').onclick = () => loadStatus(true);
$('presetZhipu').onclick = () => {
  $('asrBaseUrl').value = 'https://open.bigmodel.cn/api/paas/v4';
  $('asrModel').value = 'glm-asr-2512';
  $('ttsProvider').value = 'openai';
  $('ttsFormat').value = 'wav';
  $('ttsBaseUrl').value = 'https://open.bigmodel.cn/api/paas/v4';
  $('ttsModel').value = 'glm-tts';
  $('ttsVoice').value = 'tongtong';
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入智谱 BigModel 参数（需填写开放平台标准 API Key，点保存生效）';
};
$('presetSilicon').onclick = () => {
  $('asrBaseUrl').value = 'https://api.siliconflow.cn/v1';
  $('asrModel').value = 'FunAudioLLM/SenseVoiceSmall';
  $('ttsProvider').value = 'openai';
  $('ttsFormat').value = 'mp3';
  $('ttsBaseUrl').value = 'https://api.siliconflow.cn/v1';
  $('ttsModel').value = 'FunAudioLLM/CosyVoice2-0.5B';
  $('ttsVoice').value = 'FunAudioLLM/CosyVoice2-0.5B:alex';
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入硅基流动参数（填写 API Key 后点保存生效；也可把 TTS 改回系统语音免费用）';
};
$('presetLocal').onclick = () => {
  $('asrBaseUrl').value = 'http://127.0.0.1:8000/v1';
  $('asrModel').value = 'whisper-1';
  $('ttsProvider').value = 'system';
  $('saveMsg').style.color = 'var(--warn)';
  $('saveMsg').textContent = '已填入本机 Whisper + 系统自带语音参数（无需 API Key，点保存生效）';
};
$('testTtsBtn').onclick = async () => {
  $('voiceTestMsg').textContent = '正在测试语音播报...';
  const r = await (await fetch('/api/voice/test-tts', { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' })).json();
  $('voiceTestMsg').textContent = r.ok ? '播报完成 (' + (r.provider || 'system') + ')' : ('播报失败：' + (r.message || '未知错误'));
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
      personaStyle: $('personaStyle').value,
      extraPersona: $('extraPersona').value,
    },
    game: {
      port: Number($('gamePort').value),
      smapiLogPath: $('smapiLogPath').value,
      pollSeconds: Number($('pollSeconds').value),
      saveScreenshots: $('saveShots').checked,
    },
    proactive: {
      enabled: $('proEnabled').checked,
      quiet: $('proQuiet').checked,
      cooldownSeconds: Number($('proCooldown').value),
      judgeModel: $('judgeModel').value,
    },
    vision: {
      enabled: $('visionEnabled').checked,
    },
    memory: {
      autoExtract: $('memoryAutoExtract').checked,
    },
    voice: {
      enabled: $('voiceEnabled').checked,
      speakReplies: $('voiceSpeakReplies').checked,
      chimeOnWake: $('voiceChime').checked,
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
        baseUrl: $('asrBaseUrl').value,
        model: $('asrModel').value,
        apiKey: $('asrApiKey').value === '' ? '__KEEP__' : $('asrApiKey').value,
      },
      tts: {
        provider: $('ttsProvider').value,
        format: $('ttsFormat').value,
        speed: Number($('ttsSpeed').value),
        baseUrl: $('ttsBaseUrl').value,
        model: $('ttsModel').value,
        voice: $('ttsVoice').value,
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
      if (req.method === 'POST' && url.pathname === '/api/voice/test-tts') {
        const body = await readJsonBody(req)
        if (!runtime.voiceController) {
          jsonResponse(res, 503, { ok: false, message: '语音控制器未初始化' })
          return
        }
        const out = await runtime.voiceController.testSpeak(body?.text || undefined)
        jsonResponse(res, out.ok ? 200 : 400, out)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/voice/stop') {
        runtime.voiceController?.tts?.stop()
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
