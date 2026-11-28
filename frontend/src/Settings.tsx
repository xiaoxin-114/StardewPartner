import { useEffect, useState } from 'react'
import { BellOff, BookHeart, Clock3, Settings2, Trash2 } from 'lucide-react'
import { api, displayValue, errorMessage, pathId, query } from './api'
import type { AssistantState, PageResult, Preference, Setting } from './api'

export function Preferences({ saveId }: { saveId?: string }) {
  const [items, setItems] = useState<Preference[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let active = true
    setLoading(true)
    void api<PageResult<Preference>>('/preferences').then((data) => {
      if (active) { setItems(data.items); setError('') }
    }).catch((cause) => { if (active) setError(errorMessage(cause)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [saveId, reload])

  async function revoke(preference: Preference) {
    if (!window.confirm('撤销这条已记住的偏好？')) return
    setBusy(preference.id)
    setError('')
    try {
      await api(`/preferences/${pathId(preference.id)}${query({ expected_version: preference.version })}`, 'DELETE')
      setReload((count) => count + 1)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy('') }
  }

  const visible = items.filter((item) => item.scope !== 'save' || item.save_profile_id === saveId)

  return <section className="inspector">
    <div className="page-title"><div><h1>长期偏好</h1><p>查看或撤销助手记住的对话偏好。</p></div></div>
    {loading && <p className="feedback">正在读取偏好…</p>}
    {error && <p className="error-box" role="alert">{error}</p>}
    {!loading && !error && visible.length === 0 && <div className="empty-panel panel"><BookHeart size={32} /><h3>还没有保存偏好</h3><p>可以在聊天里说「以后回答简单一点」。</p></div>}
    {visible.map((item) => <article className="plan panel" key={item.id}>
      <div className="plan-icon"><BookHeart size={20} /></div>
      <div className="plan-content"><h3>{displayValue(item.value) || item.key}</h3>
        {typeof item.evidence === 'string' && item.evidence !== item.value && <p>{item.evidence}</p>}
        {item.original_text && item.original_text !== item.value && <p>{item.original_text}</p>}
        <div className="tags"><span>{item.scope === 'save' ? '当前存档' : '通用'}</span></div>
      </div>
      <button className="icon-button danger" title="撤销偏好" aria-label="撤销偏好" disabled={busy === item.id} onClick={() => void revoke(item)}><Trash2 size={17} /></button>
    </article>)}
  </section>
}

export function Settings({ items, state, change, quiet, saving, error }: {
  items: Setting[]; state: AssistantState; change: (setting: Setting, value: unknown) => Promise<void>;
  quiet: (op: 'quiet' | 'unquiet', duration?: number) => Promise<void>; saving: boolean; error: string;
}) {
  const persistent = items.find((item) => item.key === 'companion_enabled')
  const timezone = items.find((item) => item.key === 'timezone' || item.key === 'reminder_timezone')
  const [zoneDraft, setZoneDraft] = useState(displayValue(timezone?.value))
  useEffect(() => { setZoneDraft(displayValue(timezone?.value)) }, [timezone?.value])

  return <section className="inspector">
    <div className="page-title"><div><h1>设置</h1><p>调整本机陪玩和现实时间提醒。</p></div></div>
    {error && <p className="error-box" role="alert">{error}</p>}
    <div className="settings-panel panel">
      <div className="setting-row">
        <div className="plan-icon"><Settings2 size={20} /></div><div><h3>主动陪玩</h3><p>开启后，助手会在有合适机会时主动发消息。</p></div>
        <button className="switch" type="button" role="switch" aria-label="主动陪玩" aria-checked={Boolean(persistent?.value)} disabled={!persistent || saving} onClick={() => { if (persistent) void change(persistent, !persistent.value) }}><span /></button>
      </div>
      <div className="setting-row">
        <div className="plan-icon"><BellOff size={20} /></div><div><h3>临时静音</h3><p>{state.quiet ? '主动消息当前已静音。' : '仍可以主动发消息问助手。'}</p></div>
        <button className="secondary" type="button" disabled={saving} onClick={() => void quiet(state.quiet ? 'unquiet' : 'quiet', state.quiet ? undefined : 30)}>{state.quiet ? '解除静音' : '静音 30 分钟'}</button>
      </div>
      <div className="setting-row">
        <div className="plan-icon"><Clock3 size={20} /></div><div><h3>现实时区</h3><p>现实日期和时间提醒使用此时区。</p></div>
        <form className="zone-form" onSubmit={(event) => { event.preventDefault(); if (timezone && zoneDraft.trim()) void change(timezone, zoneDraft.trim()) }}>
          <input required aria-label="现实时区" placeholder="Asia/Shanghai" value={zoneDraft} onChange={(event) => setZoneDraft(event.target.value)} />
          <button className="secondary" type="submit" disabled={saving || !timezone || !zoneDraft.trim() || zoneDraft.trim() === timezone.value}>保存</button>
        </form>
      </div>
    </div>
    <div className="model-settings panel"><h3>模型连接</h3>
      <p><span className={'state-dot ' + (state.model_configured ? 'connected' : '')} />主会话模型{state.model_configured ? '已配置' : '未配置'}</p>
      <p><span className={'state-dot ' + (state.judge_configured ? 'connected' : '')} />主动判断模型{state.judge_configured ? '已配置' : '未配置'}</p>
    </div>
  </section>
}
