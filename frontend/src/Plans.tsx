import { useEffect, useLayoutEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Bell, CalendarClock, Check, ClipboardList, Coins, Flag, Pause, Pencil, Play, Plus, X } from 'lucide-react'
import { api, displayDate, errorMessage, pathId, query } from './api'
import type { AssistantState, Detail, PageResult, Plan, PlanKind, PlanState, SaveProfile, TriggerKind } from './api'

const tags: Record<string, string> = {
  money: '金钱', crops: '作物', livestock: '畜牧', processing: '加工', construction: '建造',
  fishing: '钓鱼', mining: '采矿', foraging: '采集', social: '社交', collection: '收集与捐赠', other: '其他',
}
const states: Record<PlanState, string> = {
  active: '进行中', paused: '已暂停', completed: '已完成', cancelled: '已取消', pending: '待提醒', delivered: '已送达', expired: '已失效',
}
const seasons: Record<string, string> = { spring: '春季', summer: '夏季', fall: '秋季', winter: '冬季' }
const triggerLabels: Record<TriggerKind, string> = { wall_at: '现实日期与时间', game_day: '游戏日期', game_at: '游戏日期与时间', money_ge: '金币达到指定数额' }

type Operation = 'pause' | 'resume' | 'complete' | 'cancel'

function codes(plan?: Plan): string[] {
  return plan?.tag_codes ?? plan?.tags?.flatMap((item) => typeof item === 'string' ? [item] : item.tag_code ?? item.code ?? []) ?? []
}

function describeTrigger(trigger: Detail | null | undefined) {
  if (!trigger) return ''
  if (trigger.kind === 'wall_at') return displayDate(typeof trigger.due_at_utc === 'string' ? trigger.due_at_utc : null)
  if (trigger.kind === 'money_ge') return `余额达到 ${Number(trigger.min_gold).toLocaleString('zh-CN')} 金`
  if (trigger.kind === 'game_day' || trigger.kind === 'game_at') {
    const time = typeof trigger.time_hhmm === 'number' ? String(trigger.time_hhmm).padStart(4, '0').replace(/(..)(..)$/, '$1:$2') : ''
    return `第 ${trigger.year} 年${seasons[String(trigger.season)] ?? ''}第 ${trigger.day} 天${time ? ` · ${time}` : ''}`
  }
  return ''
}

function localDateParts(value?: string, timeZone?: string): [string, string] {
  if (!value) return ['', '']
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ['', '']
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(({ type, value: text }) => [type, text]))
  return [`${parts.year}-${parts.month}-${parts.day}`, `${parts.hour}:${parts.minute}`]
}

function PlanForm({ kind, plan, state, scopeId, timezone, onClose, onSave }: {
  kind: PlanKind; plan?: Plan; state: AssistantState; scopeId: string; timezone?: string;
  onClose: () => void; onSave: () => void;
}) {
  const [title, setTitle] = useState(plan?.title ?? '')
  const [notes, setNotes] = useState(plan?.original_text ?? '')
  const [selected, setSelected] = useState(codes(plan))
  const [scope, setScope] = useState<'save' | 'global'>(plan?.scope ?? (kind === 'goal' && (scopeId || state.save_profile) ? 'save' : 'global'))
  const [type, setType] = useState<TriggerKind>((plan?.trigger?.kind as TriggerKind | undefined) ?? 'wall_at')
  const planTimeZone = typeof plan?.trigger?.timezone === 'string' ? plan.trigger.timezone : timezone
  const [initialDate, initialClock] = localDateParts(typeof plan?.trigger?.due_at_utc === 'string' ? plan.trigger.due_at_utc : undefined, planTimeZone)
  const [date, setDate] = useState(initialDate)
  const [clock, setClock] = useState(initialClock)
  const [year, setYear] = useState(String(plan?.trigger?.year ?? 1))
  const [season, setSeason] = useState(String(plan?.trigger?.season ?? 'spring'))
  const [day, setDay] = useState(String(plan?.trigger?.day ?? 1))
  const [gameClock, setGameClock] = useState(typeof plan?.trigger?.time_hhmm === 'number' ? String(plan.trigger.time_hhmm).padStart(4, '0').replace(/(..)(..)$/, '$1:$2') : '09:00')
  const [gold, setGold] = useState(typeof plan?.trigger?.min_gold === 'number' ? String(plan.trigger.min_gold) : '')
  const [reserve, setReserve] = useState(plan?.constraints?.reserve_gold == null ? '' : String(plan.constraints.reserve_gold))
  const [triggerChanged, setTriggerChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const canPickSave = Boolean(state.save_profile?.id || scopeId)
  const requiresSave = kind === 'reminder' && type !== 'wall_at'

  function toggle(code: string) {
    setSelected((items) => items.includes(code)
      ? items.filter((item) => item !== code)
      : code === 'other' ? ['other'] : [...items.filter((item) => item !== 'other'), code])
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    if (!title.trim()) { setError('请填写标题。'); return }
    const request: Detail = {
      request_id: crypto.randomUUID(),
      title: title.trim(),
      original_text: notes.trim() || title.trim(),
      tag_codes: selected,
      ...(plan ? { op: 'edit', expected_version: plan.version } : { kind, scope: requiresSave ? 'save' : scope }),
      ...(scopeId ? { manage_save_id: scopeId } : {}),
    }
    if (kind === 'goal' && (reserve !== '' || plan?.constraints?.reserve_gold != null)) {
      request.constraints = reserve === '' ? null : { reserve_gold: Number(reserve) }
    }
    if (kind === 'reminder' && (!plan || triggerChanged)) {
      if (type === 'wall_at') {
        const [partsYear, month, partsDay] = date.split('-').map(Number)
        request.trigger = { kind: type, date_spec: { year: partsYear, month, day: partsDay }, local_hhmm: clock, ...(planTimeZone ? { timezone: planTimeZone } : {}) }
      } else if (type === 'money_ge') {
        request.trigger = { kind: type, min_gold: Number(gold) }
      } else {
        request.trigger = { kind: type, date_spec: { year: Number(year), season, day: Number(day) }, ...(type === 'game_at' ? { game_hhmm: gameClock } : {}) }
      }
    }
    if (requiresSave && !plan && !canPickSave) { setError('请先载入游戏存档，或在列表选择一个已知存档。'); return }
    setBusy(true)
    try {
      await api(plan ? `/plans/${pathId(plan.id)}` : '/plans', plan ? 'PATCH' : 'POST', request)
      onSave()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return <form className="editor panel" onSubmit={submit}>
    <div className="section-heading"><h3>{plan ? '编辑' : '新建'}{kind === 'goal' ? '目标' : '提醒'}</h3><button type="button" className="icon-button" onClick={onClose} aria-label="关闭编辑"><X size={19} /></button></div>
    <div className="form-grid">
      <label>标题<input required value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder={kind === 'goal' ? '例如，攒钱买牛' : '例如，明早给鸡喂食'} /></label>
      <label>适用范围<select value={requiresSave ? 'save' : scope} onChange={(e) => setScope(e.target.value as 'save' | 'global')} disabled={Boolean(plan) || requiresSave}>
        <option value="global">所有存档</option><option value="save" disabled={!canPickSave && !plan}>当前选择的存档</option>
      </select></label>
      <label className="wide">补充说明<textarea value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)} rows={2} placeholder="可选" /></label>
      {kind === 'goal' ? <label>预算保留金额（金币）<input type="number" min="0" value={reserve} onChange={(e) => setReserve(e.target.value)} placeholder="可选" /></label> : <>
        <label>触发条件<select value={type} onChange={(e) => { setType(e.target.value as TriggerKind); setTriggerChanged(true) }}>
          {Object.entries(triggerLabels).filter(([key]) => !plan || plan.scope === 'save' || key === 'wall_at').map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select></label>
        {type === 'wall_at' && <>
          <label>日期<input type="date" required={!plan || triggerChanged} value={date} onChange={(e) => { setDate(e.target.value); setTriggerChanged(true) }} /></label>
          <label>当地时间<input type="time" required={!plan || triggerChanged} value={clock} onChange={(e) => { setClock(e.target.value); setTriggerChanged(true) }} /></label>
        </>}
        {type === 'money_ge' && <label>金币阈值<input type="number" min="0" required value={gold} onChange={(e) => { setGold(e.target.value); setTriggerChanged(true) }} /></label>}
        {(type === 'game_day' || type === 'game_at') && <>
          <label>年份<input type="number" min="1" required value={year} onChange={(e) => { setYear(e.target.value); setTriggerChanged(true) }} /></label>
          <label>季节<select value={season} onChange={(e) => { setSeason(e.target.value); setTriggerChanged(true) }}>{Object.entries(seasons).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
          <label>天数<input type="number" min="1" max="28" required value={day} onChange={(e) => { setDay(e.target.value); setTriggerChanged(true) }} /></label>
          {type === 'game_at' && <label>游戏时间<input pattern="[0-9]{1,2}:[0-9]{2}" required value={gameClock} onChange={(e) => { setGameClock(e.target.value); setTriggerChanged(true) }} placeholder="09:00" /></label>}
        </>}
      </>}
    </div>
    <fieldset className="tag-picker"><legend>标签</legend>{Object.entries(tags).map(([code, label]) => <button type="button" key={code} aria-pressed={selected.includes(code)} onClick={() => toggle(code)} className="tag-choice">{label}</button>)}</fieldset>
    {error && <p className="error-box" role="alert">{error}</p>}
    <div className="form-actions"><button type="button" className="secondary" onClick={onClose}>取消</button><button type="submit" className="primary" disabled={busy}>{busy ? '正在保存…' : '保存'}</button></div>
  </form>
}

export function Plans({ state, timezone }: { state: AssistantState; timezone?: string }) {
  const [kind, setKind] = useState<PlanKind>('goal')
  const [items, setItems] = useState<Plan[]>([])
  const [saveProfiles, setSaveProfiles] = useState<SaveProfile[]>([])
  const [scopeId, setScopeId] = useState('')
  const [planState, setPlanState] = useState<PlanState>('active')
  const [cursor, setCursor] = useState<string | number | null>(null)
  const [selection, setSelection] = useState<Plan | 'new' | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [refresh, setRefresh] = useState(0)

  const defaultSaveId = scopeId ? undefined : state.save_profile?.id ?? null
  useLayoutEffect(() => {
    if (defaultSaveId !== undefined) setSelection(null)
  }, [defaultSaveId])

  useEffect(() => {
    let active = true
    void api<PageResult<SaveProfile> | SaveProfile[]>('/save-profiles').then((data) => {
      if (active) setSaveProfiles(Array.isArray(data) ? data : data.items)
    }).catch((cause) => { if (active) setError(errorMessage(cause)) })
    return () => { active = false }
  }, [state.save_profile?.id])

  useEffect(() => {
    let active = true
    setBusy('list')
    setError('')
    setItems([])
    void api<PageResult<Plan>>(`/plans${query({ kind, state: planState, manage_save_id: scopeId || undefined })}`).then((data) => {
      if (active) { setItems(data.items); setCursor(data.next_cursor ?? null) }
    }).catch((cause) => { if (active) setError(errorMessage(cause)) }).finally(() => { if (active) setBusy('') })
    return () => { active = false }
  }, [kind, planState, scopeId, state.save_profile?.id, refresh])

  async function change(plan: Plan, op: Operation) {
    if (op === 'cancel' && !window.confirm(`取消「${plan.title}」？`)) return
    setBusy(plan.id)
    setError('')
    try {
      await api(`/plans/${pathId(plan.id)}`, 'PATCH', { op, expected_version: plan.version, request_id: crypto.randomUUID(), ...(scopeId ? { manage_save_id: scopeId } : {}) })
      setRefresh((count) => count + 1)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy('')
    }
  }

  async function more() {
    if (cursor === null || busy) return
    setBusy('more')
    try {
      const page = await api<PageResult<Plan>>(`/plans${query({ kind, state: planState, manage_save_id: scopeId || undefined, cursor })}`)
      setItems((previous) => [...new Map([...previous, ...page.items].map((item) => [item.id, item])).values()])
      setCursor(page.next_cursor ?? null)
    } catch (cause) { setError(errorMessage(cause)) } finally { setBusy('') }
  }

  const visibleItems = items.filter((item) => item.scope === 'global' || item.save_profile_id === (scopeId || state.save_profile?.id))

  return <section className="inspector">
    <div className="page-title"><div><h1>目标与提醒</h1><p>按存档管理你的农场计划。</p></div><button className="primary" onClick={() => setSelection(selection === 'new' ? null : 'new')}><Plus size={18} /> 新建{kind === 'goal' ? '目标' : '提醒'}</button></div>
    <div className="filters">
      <div className="segments" aria-label="计划类型">
        <button aria-pressed={kind === 'goal'} onClick={() => { setKind('goal'); setPlanState('active'); setSelection(null) }}><Flag size={16} /> 目标</button>
        <button aria-pressed={kind === 'reminder'} onClick={() => { setKind('reminder'); setPlanState('pending'); setSelection(null) }}><Bell size={16} /> 提醒</button>
      </div>
      <select aria-label="管理存档" value={scopeId} onChange={(e) => { setScopeId(e.target.value); setSelection(null) }}>
        <option value="">{state.save_profile ? '当前存档和通用计划' : '通用计划'}</option>
        {saveProfiles.map((save) => <option key={save.id} value={save.id}>{save.display_name || save.directory_name || '存档'}</option>)}
      </select>
      <select aria-label="筛选状态" value={planState} onChange={(e) => setPlanState(e.target.value as PlanState)}>
        {(kind === 'goal' ? (['active', 'paused', 'completed', 'cancelled'] as const) : (['pending', 'paused', 'delivered', 'expired', 'cancelled'] as const)).map((item) => <option value={item} key={item}>{states[item]}</option>)}
      </select>
    </div>
    {selection && <PlanForm key={selection === 'new' ? 'new' : selection.id} kind={kind} plan={selection === 'new' ? undefined : selection} state={state} scopeId={scopeId} timezone={timezone} onClose={() => setSelection(null)} onSave={() => { setSelection(null); setRefresh((count) => count + 1) }} />}
    {error && <p className="error-box" role="alert">{error}</p>}
    {busy === 'list' && <p className="feedback">正在读取计划…</p>}
    {busy !== 'list' && visibleItems.length === 0 && !error && <div className="empty-panel panel"><ClipboardList size={30} /><h3>这个范围内还没有{kind === 'goal' ? '目标' : '提醒'}</h3><p>可以在这里新建，也可以请助手帮你记录。</p></div>}
    <div className="plan-list">
      {visibleItems.map((item) => {
        const stateLabel = states[item.state] ?? item.state
        const open = ['active', 'pending', 'paused'].includes(item.state)
        const disabled = busy === item.id
        const trigger = describeTrigger(item.trigger)
        return <article className="plan panel" key={item.id}>
          <div className="plan-icon">{item.kind === 'goal' ? <Flag size={20} /> : <Bell size={20} />}</div>
          <div className="plan-content"><div className="plan-title"><h3>{item.title}</h3><span className={'status-tag state-' + item.state}>{stateLabel}</span></div>
            {item.original_text && item.original_text !== item.title && <p>{item.original_text}</p>}
            {trigger && <p className="plan-condition"><CalendarClock size={15} /> {trigger}</p>}
            {item.constraints?.reserve_gold != null && <p className="plan-condition"><Coins size={15} /> 保留 {item.constraints.reserve_gold.toLocaleString('zh-CN')} 金</p>}
            <div className="tags"><span>{item.scope === 'global' ? '通用' : '存档'}</span>{codes(item).map((code) => <span key={code}>{tags[code] ?? code}</span>)}</div>
          </div>
          {open && <div className="plan-actions">
            <button type="button" className="icon-button" disabled={disabled} aria-label={`编辑${item.title}`} title="编辑" onClick={() => setSelection(item)}><Pencil size={16} /></button>
            {item.state === 'paused' ? <button type="button" className="icon-button" disabled={disabled} aria-label={`恢复${item.title}`} title="恢复" onClick={() => void change(item, 'resume')}><Play size={17} /></button>
              : <button type="button" className="icon-button" disabled={disabled} aria-label={`暂停${item.title}`} title="暂停" onClick={() => void change(item, 'pause')}><Pause size={17} /></button>}
            {item.kind === 'goal' && <button type="button" className="icon-button" disabled={disabled} aria-label={`完成${item.title}`} title="完成" onClick={() => void change(item, 'complete')}><Check size={17} /></button>}
            <button type="button" className="icon-button" disabled={disabled} aria-label={`取消${item.title}`} title="取消" onClick={() => void change(item, 'cancel')}><X size={17} /></button>
          </div>}
        </article>
      })}
    </div>
    {cursor !== null && <button className="secondary load-more" disabled={Boolean(busy)} onClick={() => void more()}>加载更多</button>}
  </section>
}
