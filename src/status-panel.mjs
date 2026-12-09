/**
 * Lightweight zero-dependency local status & configuration dashboard (default http://127.0.0.1:8766).
 * Lets Phase 1 players verify live game connection, goals/reminders/preferences, and tune
 * chat temperature + plugin settings with instant hot-reload.
 */

import http from 'node:http'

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
    .wrap { max-width: 960px; margin: 0 auto; display: grid; gap: 16px; }
    header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; }
    h1 { margin:0; font-size:20px; }
    .sub { color:var(--muted); font-size:13px; }
    .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; }
    .card h2 { margin:0 0 12px; font-size:15px; display:flex; justify-content:space-between; align-items:center; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; background:#253040; color:var(--fg); }
    .badge.ok { background:rgba(88,196,114,.18); color:var(--accent); }
    .badge.warn { background:rgba(240,173,78,.18); color:var(--warn); }
    .badge.err { background:rgba(229,83,83,.18); color:var(--err); }
    .kv { display:grid; grid-template-columns: 110px 1fr; gap:6px 10px; font-size:13px; }
    .kv .k { color:var(--muted); }
    ul { margin:0; padding-left:18px; font-size:13px; line-height:1.6; }
    .empty { color:var(--muted); font-size:13px; }
    label { display:block; font-size:13px; color:var(--muted); margin-top:10px; }
    input[type=text], input[type=number], textarea { width:100%; margin-top:4px; padding:7px 10px; border-radius:6px; border:1px solid var(--border); background:#11151b; color:var(--fg); font-size:13px; }
    .row { display:flex; gap:12px; flex-wrap:wrap; align-items:center; margin-top:10px; }
    .check { display:flex; align-items:center; gap:6px; font-size:13px; color:var(--fg); margin-top:8px; cursor:pointer; }
    button { background:var(--accent); color:#0c1710; border:none; border-radius:6px; padding:8px 14px; font-weight:600; cursor:pointer; font-size:13px; }
    button.sec { background:#273142; color:var(--fg); }
    .msg { font-size:13px; margin-left:10px; }
    code { background:#10141a; padding:1px 5px; border-radius:4px; font-size:12px; }
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>星露谷陪玩助手（DSH 插件状态与配置）</h1>
      <div class="sub">此页面用于实时查看游戏连接、目标/提醒与调整对话采样参数；聊天请直接前往 DSH Web 页面。</div>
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
      <h2>活跃目标与待触发提醒</h2>
      <div style="font-size:12px;color:var(--muted);margin-bottom:4px">活跃目标</div>
      <ul id="goalsList"></ul>
      <div style="font-size:12px;color:var(--muted);margin:10px 0 4px">待触发提醒</div>
      <ul id="remindersList"></ul>
      <div style="font-size:12px;color:var(--muted);margin:10px 0 4px">生效偏好</div>
      <ul id="prefsList"></ul>
    </section>
  </div>

  <section class="card">
    <h2>插件统一配置（保存后对下一轮 DSH 对话热生效）</h2>
    <div class="grid">
      <div>
        <label>对话 Temperature（0.0 ~ 2.0，留空使用服务商默认）
          <input type="number" step="0.05" min="0" max="2" id="chatTemp" placeholder="0.7" />
        </label>
        <label>最大回复 Token（maxTokens，留空使用默认）
          <input type="number" step="64" min="1" max="131072" id="chatMaxTokens" placeholder="留空表示不限制" />
        </label>
        <label>StarDojo 端口（默认 10783）
          <input type="number" min="1" max="65535" id="gamePort" />
        </label>
        <label>SMAPI 日志路径（留空自动探测 Windows 默认位置）
          <input type="text" id="smapiLogPath" placeholder="留空自动探测" />
        </label>
        <label>后台轮询周期（秒）
          <input type="number" min="5" max="3600" id="pollSeconds" />
        </label>
      </div>
      <div>
        <label class="check"><input type="checkbox" id="proEnabled" /> 开启后台主动陪玩插话（复用 DSH 模型）</label>
        <label class="check"><input type="checkbox" id="proQuiet" /> 临时静音主动插话（到期提醒仍会送达）</label>
        <label class="check"><input type="checkbox" id="saveShots" /> 后台保存降采样 PNG 截图（供二期视觉使用）</label>
        <label>主动插话冷却（秒）
          <input type="number" min="10" max="3600" id="proCooldown" />
        </label>
        <label>主动判断覆盖模型（可选，格式 provider/model，留空复用当前会话模型）
          <input type="text" id="judgeModel" placeholder="例如 zai/glm-4.5-flash" />
        </label>
        <hr style="border:none;border-top:1px solid var(--border);margin:14px 0" />
        <div style="font-size:12px;color:var(--muted)">二期语音双触发配置（提前预留，可独立开关其中一种）</div>
        <label class="check"><input type="checkbox" id="voiceWake" /> 启用特定词唤醒（Wake Word）</label>
        <label>唤醒词
          <input type="text" id="voicePhrase" />
        </label>
        <label class="check"><input type="checkbox" id="voicePtt" /> 启用手柄 / 键盘按住说话（Push-to-Talk）</label>
        <div class="row">
          <label style="flex:1;margin-top:4px">键盘热键<input type="text" id="voiceHotkey" /></label>
          <label style="flex:1;margin-top:4px">手柄按键<input type="text" id="voiceGamepad" /></label>
          <label style="flex:1;margin-top:4px">追问窗口(秒)<input type="number" min="0" max="120" id="voiceFollowUp" /></label>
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
function renderList(el, items, emptyText, fmt) {
  el.innerHTML = items.length ? items.map(i => '<li>' + fmt(i) + '</li>').join('') : '<li class="empty">' + emptyText + '</li>';
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}
async function loadStatus() {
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
    ['DSH 会话', d.active_session_id ? '<code>' + esc(d.active_session_id) + '</code> (' + (d.dsh_busy ? '忙碌' : '空闲') + ')' : '等待创建'],
    ['对话采样', 'temperature = <code>' + (d.config.chat.temperature ?? '默认') + '</code>' + (d.config.chat.maxTokens ? ', maxTokens = <code>' + d.config.chat.maxTokens + '</code>' : '')],
    ['配置文件', '<code>' + esc(d.config_path) + '</code>'],
  ];
  $('statusKv').innerHTML = rows.map(([k, v]) => '<div class="k">' + k + '</div><div>' + v + '</div>').join('');
  renderList($('goalsList'), d.brief?.goals || [], '暂无活跃目标', g =>
    esc(g.title) + (g.constraints?.reserve_gold != null ? ' (留款 ' + g.constraints.reserve_gold + 'G)' : '') + (g.needs_recheck ? ' <b>[待回档确认]</b>' : '')
  );
  renderList($('remindersList'), d.brief?.reminders || [], '暂无待触发提醒', r =>
    esc(r.title) + ' <code>' + esc(JSON.stringify(r.trigger)) + '</code>'
  );
  renderList($('prefsList'), d.brief?.preferences || [], '暂无已保存偏好', p =>
    '<code>' + esc(p.key) + '</code> = ' + esc(p.value) + ' (' + esc(p.scope) + ')'
  );

  const c = d.config;
  $('chatTemp').value = c.chat.temperature ?? '';
  $('chatMaxTokens').value = c.chat.maxTokens ?? '';
  $('gamePort').value = c.game.port;
  $('smapiLogPath').value = c.game.smapiLogPath || '';
  $('pollSeconds').value = c.game.pollSeconds;
  $('proEnabled').checked = !!c.proactive.enabled;
  $('proQuiet').checked = !!c.proactive.quiet;
  $('saveShots').checked = !!c.game.saveScreenshots;
  $('proCooldown').value = c.proactive.cooldownSeconds;
  $('judgeModel').value = c.proactive.judgeModel || '';
  $('voiceWake').checked = !!c.voice.wakeWord.enabled;
  $('voicePhrase').value = c.voice.wakeWord.phrase || '';
  $('voicePtt').checked = !!c.voice.pushToTalk.enabled;
  $('voiceHotkey').value = c.voice.pushToTalk.hotkey || '';
  $('voiceGamepad').value = c.voice.pushToTalk.gamepadButton || '';
  $('voiceFollowUp').value = c.voice.followUpWindowSeconds;
}
$('refreshBtn').onclick = () => loadStatus();
$('saveBtn').onclick = async () => {
  const msg = $('saveMsg');
  msg.textContent = '保存中...';
  const payload = {
    chat: {
      temperature: $('chatTemp').value === '' ? null : Number($('chatTemp').value),
      maxTokens: $('chatMaxTokens').value === '' ? null : Number($('chatMaxTokens').value),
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
    voice: {
      wakeWord: { enabled: $('voiceWake').checked, phrase: $('voicePhrase').value },
      pushToTalk: { enabled: $('voicePtt').checked, hotkey: $('voiceHotkey').value, gamepadButton: $('voiceGamepad').value },
      followUpWindowSeconds: Number($('voiceFollowUp').value),
    },
  };
  const res = await fetch('/api/config', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) });
  const data = await res.json();
  if (res.ok) {
    msg.style.color = 'var(--accent)';
    msg.textContent = '已保存并热生效！';
    await loadStatus();
  } else {
    msg.style.color = 'var(--err)';
    msg.textContent = data.message || '保存失败';
  }
};
loadStatus();
setInterval(loadStatus, 8000);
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
        jsonResponse(res, 200, await runtime.statusSnapshot())
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/brief') {
        jsonResponse(res, 200, runtime.formatInitialBrief())
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/config') {
        jsonResponse(res, 200, runtime.configManager.get())
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/config') {
        const patch = await readJsonBody(req)
        const updated = runtime.configManager.update(patch)
        jsonResponse(res, 200, { ok: true, config: updated })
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
        close: () => new Promise(done => server.close(() => done())),
      })
    })
  })
}
