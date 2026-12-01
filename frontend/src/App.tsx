import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import {
  ArrowDown, ArrowDownLeft, ArrowUpRight, Bell, BellOff, BookOpen, Brain, ChevronDown, CircleCheck, Clock3,
  Coins, Flag, LoaderCircle, MessageCircle, Plus, Power, RotateCcw, Send, Settings2, Sparkles, Sprout, X,
} from 'lucide-react'
import { api, displayDate, displayValue, errorMessage } from './api'
import type { AssistantState, Detail, Notice, PageResult, Setting, TurnDetails } from './api'
import { useChat, useNotices } from './chat'
import type { TurnRequest } from './chat'
import { Plans } from './Plans'
import { Preferences, Settings } from './Settings'

type Screen = 'chat' | 'plans' | 'preferences' | 'settings'
const screens = [
  { key: 'chat', name: '聊天', icon: MessageCircle },
  { key: 'plans', name: '目标与提醒', icon: Flag },
  { key: 'preferences', name: '长期偏好', icon: Brain },
  { key: 'settings', name: '设置', icon: Settings2 },
] as const

const prompts = [
  { icon: Coins, title: '看看余额', text: '我现在有多少金币？' },
  { icon: BookOpen, title: '查官方 Wiki', text: '皮埃尔店里的土豆种子多少钱？' },
  { icon: Bell, title: '设个提醒', text: '余额达到 2,000 金时提醒我一次。' },
] as const

const stages: Record<string, string> = {
  queued: '等待处理', context: '准备对话上下文', model: '等待模型响应', tool: '执行工具', save_reply: '保存回答',
}
const toolNames: Record<string, string> = {
  plans_create_goal: '保存目标', plans_create_reminder: '保存提醒', plans_edit: '修改计划', plans_change_state: '更新计划状态',
  plans_change: '保存目标或提醒', preferences_change: '保存偏好', companion_control: '调整陪玩状态',
  game_observe: '读取游戏状态', wiki_search: '搜索 Wiki', wiki_read_page: '读取 Wiki',
  plans_search: '查找计划', plans_get: '读取计划', history_search: '搜索聊天记录',
}
const toolSteps: Record<string, string> = {
  schema: '参数格式', validation: '业务校验', storage: '本地存储', source: '读取数据源',
}

function stageLabel(details?: TurnDetails | null) {
  if (!details?.stage) return ''
  const stage = details.stage === 'tool' && details.tool ? toolNames[details.tool] || details.tool : stages[details.stage] || details.stage
  return details.round ? `${stage}（第 ${details.round} 轮）` : stage
}

function TurnDiagnostics({ id, details }: { id?: string | null; details: TurnDetails }) {
  return <>
    {details.tool_errors?.map((issue, index) => <p className="tool-issue" key={index}>
      {issue.round ? `第 ${issue.round} 轮 · ` : ''}{toolNames[issue.tool] || issue.tool}失败 · {issue.message}
      {issue.fields?.length ? `（字段 ${issue.fields.join('、')}）` : ''}
      <small className="issue-code">{[issue.step && (toolSteps[issue.step] || issue.step), issue.code].filter(Boolean).join(' · ')}</small>
    </p>)}
    {id && <small className="turn-id">轮次 {id}</small>}
  </>
}

function safeLink(url: unknown) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : undefined
}

function Evidence({ sources, receipts }: { sources?: Detail[] | null; receipts?: Detail[] | null }) {
  if (!sources?.length && !receipts?.length) return null
  return <div className="evidence">
    {sources?.map((source, index) => {
      if (!source || typeof source !== 'object') return null
      const link = safeLink(source.url)
      const type = displayValue(source.kind ?? source.type ?? source.source)
      const labels: Record<string, string> = { game: 'StarDojo 观察', stardew: '游戏状态', wiki: '官方 Wiki', history: '聊天历史', plan: '计划', preference: '偏好' }
      const label = displayValue(source.title ?? source.label) || labels[type] || (link ? '查看来源' : type)
      return label ? link
        ? <a className="evidence-pill" key={`${link}-${index}`} href={link} rel="noopener noreferrer" target="_blank"><BookOpen size={13} />{label}<ArrowUpRight size={12} /></a>
        : <span className="evidence-pill" key={`${label}-${index}`}><BookOpen size={13} />{label}</span> : null
    })}
    {receipts?.map((receipt, index) => {
      const label = displayValue(receipt?.title ?? receipt?.key ?? receipt?.label ?? receipt?.message)
      return <span className="evidence-pill receipt" key={`${label}-${index}`}><CircleCheck size={13} />{label ? `已保存 · ${label}` : '已保存变更'}</span>
    })}
  </div>
}

function AssistantText({ text }: { text: string }) {
  return <div className="message-markdown"><ReactMarkdown components={{
    a: ({ href, children }) => safeLink(href) ? <a href={href} rel="noopener noreferrer" target="_blank">{children}</a> : <span>{children}</span>,
    img: ({ alt }) => <span>{alt}</span>,
  }}>{text}</ReactMarkdown></div>
}

function VisibleNotice({ notice, acknowledge, onSeen, reminder = false }: {
  notice: Notice; acknowledge: (item: Notice) => Promise<boolean>;
  onSeen?: (item: Notice, ack: Promise<boolean>) => void; reminder?: boolean;
}) {
  const node = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = node.current
    if (!element) return
    let seen = false
    const observer = new IntersectionObserver((entries) => {
      if (seen || document.visibilityState !== 'visible' || !entries.some((entry) => entry.isIntersecting)) return
      seen = true
      // A painted, visible notification is the acknowledgement boundary.
      requestAnimationFrame(() => {
        if (!element.isConnected || document.visibilityState !== 'visible') return
        const promise = acknowledge(notice)
        onSeen?.(notice, promise)
      })
      observer.disconnect()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [notice, acknowledge, onSeen])
  if (reminder) return <div ref={node} className="notification-banner" role="status"><Bell size={17} /><p>{notice.text}</p></div>
  return <div ref={node} className="message-row assistant-row proactive">
    <span className="message-icon"><Sprout size={17} /></span><div className="bubble"><span className="message-caption">陪玩提示</span><AssistantText text={notice.text ?? ''} /></div>
  </div>
}

function Chat({ chat, state, notices, acknowledge, visible }: {
  chat: ReturnType<typeof useChat>; state: AssistantState; notices: Notice[];
  acknowledge: (item: Notice) => Promise<boolean>; visible: boolean;
}) {
  const [draft, setDraft] = useState('')
  const [replyTarget, setReplyTarget] = useState<Notice | null>(null)
  const [holding, setHolding] = useState(false)
  const [sendError, setSendError] = useState('')
  const [showBottom, setShowBottom] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const latest = useRef<{ notice: Notice; ack: Promise<boolean> } | null>(null)
  const submitLock = useRef(false)
  const forceScroll = useRef(false)
  const forceUnlink = useRef(false)
  const stick = useRef(true)
  const oldHeight = useRef<number | null>(null)

  useEffect(() => {
    latest.current = null
    setReplyTarget(null)
    setSendError('')
    stick.current = true
  }, [chat.conversation, state.save_profile?.id])

  const delivered = new Set(chat.messages.flatMap((message) => message.notice_id ? [message.notice_id] : []))
  const showNotices = notices.filter((notice) => notice.conversation_id === chat.conversation && !delivered.has(notice.id))
  const pending = chat.pending?.request.conversation_id === chat.conversation ? chat.pending : null
  const failure = chat.failure?.request.conversation_id === chat.conversation ? chat.failure : null
  const showOptimistic = pending && !chat.messages.some((message) => message.id === pending.turn_id || message.request_id === pending.request.request_id)
  const empty = !chat.messages.length && !showNotices.length && !pending && !failure

  function failedTurn(message: string, details: TurnDetails, id?: string, retry?: () => void) {
    return <div className="turn-failure" role="alert">
      <div><p>{details.receipts?.length ? '变更已保存，回答未完成。' : ''}{stageLabel(details) ? `${stageLabel(details)} · ` : ''}{message}</p>
        <Evidence receipts={details.receipts} /><TurnDiagnostics id={id} details={details} /></div>
      {retry && <button className="secondary" disabled={Boolean(chat.pending)} type="button" onClick={retry}><RotateCcw size={15} />{id ? '重试这一轮' : '重新提交'}</button>}
    </div>
  }

  function bottom(behavior: ScrollBehavior = 'auto') {
    if (!scroll.current) return
    scroll.current.scrollTo({ top: scroll.current.scrollHeight, behavior })
    stick.current = true
    setShowBottom(false)
  }

  useLayoutEffect(() => {
    if (!scroll.current) return
    if (oldHeight.current !== null) {
      scroll.current.scrollTop += scroll.current.scrollHeight - oldHeight.current
      oldHeight.current = null
    } else if (stick.current || forceScroll.current) {
      if (visible) bottom()
      forceScroll.current = false
    }
  }, [chat.messages, showNotices.length, pending, failure, visible])

  const onSeen = useCallback((notice: Notice, ack: Promise<boolean>) => {
    if (forceUnlink.current) return
    latest.current = { notice, ack }
  }, [])

  async function submit(event?: FormEvent) {
    event?.preventDefault()
    const text = draft.trim()
    const conversationId = chat.conversation
    if (!text || !conversationId || chat.pending || chat.switching || submitLock.current) return
    submitLock.current = true
    setSendError('')
    let replyId = replyTarget?.id
    const newNotice = latest.current
    if (!replyId && !forceUnlink.current && newNotice?.notice.conversation_id === conversationId) {
      setHolding(true)
      const saved = await newNotice.ack
      setHolding(false)
      if (!saved) {
        setSendError('刚才的陪玩提示已经失效。你的消息已保留，请补充你指的是哪一项。')
        latest.current = null
        forceUnlink.current = true
        submitLock.current = false
        input.current?.focus()
        return
      }
      replyId = newNotice.notice.id
    }
    forceUnlink.current = false
    latest.current = null
    forceScroll.current = true
    const previous = failure && !failure.turn ? failure.request : null
    const request: TurnRequest = previous?.text === text && previous.reply_to_notice_id === replyId ? previous
      : { conversation_id: conversationId, request_id: crypto.randomUUID(), text, ...(replyId ? { reply_to_notice_id: replyId } : {}) }
    if (await chat.send(request)) {
      setDraft('')
      setReplyTarget(null)
    }
    submitLock.current = false
    input.current?.focus()
  }

  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      void submit()
    }
  }

  return <section className="chat-page" hidden={!visible}>
    <div className={`timeline ${empty ? 'is-empty' : ''}`} ref={scroll} onScroll={(event) => {
      const target = event.currentTarget
      const near = target.scrollHeight - target.scrollTop - target.clientHeight < 115
      stick.current = near
      setShowBottom(!near)
    }} aria-label="对话消息">
      {chat.before !== null && <div className="older-row"><button className="secondary" disabled={chat.loadingOlder} onClick={() => { oldHeight.current = scroll.current?.scrollHeight ?? null; void chat.older() }}><Clock3 size={15} /> {chat.loadingOlder ? '正在加载…' : '加载更早的消息'}</button></div>}
      {empty && <div className="welcome">
        <div className="welcome-mark"><Sprout size={38} strokeWidth={1.65} /><span /><span /></div>
        <h1>今天想在农场做什么？</h1>
        <p>问问游戏状态、查 Wiki，或一起安排接下来的计划。</p>
        <div className="starter-grid">
          {prompts.map(({ icon: Icon, title, text }) => <button key={title} className="starter" type="button" onClick={() => { setDraft(text); input.current?.focus() }}>
            <span className="starter-icon"><Icon size={19} /></span><span>{title}</span><ArrowUpRight size={15} className="starter-arrow" />
          </button>)}
        </div>
      </div>}
      {!empty && <div className="message-stack" role="log" aria-live="polite">
        {chat.messages.map((message) => message.role === 'user'
          ? <div className="turn-entry" key={message.id}>
            <div className="message-row user-row"><div className="bubble"><p>{message.text}</p></div></div>
            {(message.status === 'failed' || message.status === 'superseded') && failure?.request.request_id !== message.request_id && pending?.turn_id !== message.id &&
              failedTurn(errorMessage(message.error, '这次回答没有完成。'), message, message.id,
                message.request_id && message.status === 'failed' && message.error?.retryable !== false ? () => {
                  void chat.send({ conversation_id: chat.conversation!, request_id: message.request_id!, text: message.text,
                    ...(message.reply_to_notice_id ? { reply_to_notice_id: message.reply_to_notice_id } : {}) }, true)
                } : undefined)}
          </div>
          : <div className={`message-row assistant-row ${message.notice_id ? 'proactive' : ''}`} key={message.id}>
            <span className="message-icon"><Sprout size={17} /></span><div className="bubble">
              {message.notice_id && <span className="message-caption">陪玩提示</span>}
              <AssistantText text={message.text} />
              <Evidence sources={message.sources} receipts={message.receipts} />
              <TurnDiagnostics id={message.turn_id} details={message} />
              {message.notice_id && <button type="button" className="inline-reply" onClick={() => {
                setReplyTarget({ id: message.notice_id!, attempt_version: 0, change_seq: 0, kind: 'proactive', state: 'delivered', text: message.text })
                input.current?.focus()
              }}><ArrowDownLeft size={13} /> 回复这条</button>}
            </div>
          </div>)}
        {showNotices.map((notice) => <VisibleNotice key={`${notice.id}-${notice.attempt_version}`} notice={notice} acknowledge={acknowledge} onSeen={onSeen} />)}
        {showOptimistic && <div className="message-row user-row"><div className="bubble"><p>{pending.request.text}</p></div></div>}
        {pending && <div className="message-row assistant-row"><span className="message-icon"><Sprout size={17} /></span><div className="bubble">
          <div className="waiting"><LoaderCircle size={17} className="spin" />{chat.pollError ? '轮次查询中断，正在重新连接…' : stageLabel(chat.progress) || (pending.turn_id ? '等待处理…' : '正在提交…')}</div>
          {chat.pollError && <><p>{chat.pollError}</p><button type="button" className="text-button" onClick={chat.resumePolling}>立即查询进度</button></>}
          <Evidence receipts={chat.progress?.receipts} /><TurnDiagnostics id={pending.turn_id} details={chat.progress ?? {}} />
        </div></div>}
        {failure && failedTurn(failure.message, failure.turn ?? {}, failure.turn?.turn_id, failure.turn?.status === 'superseded' || failure.turn?.error?.retryable === false ? undefined : async () => {
          setSendError('')
          if (await chat.send(failure.request, Boolean(failure.turn))) setDraft((value) => value.trim() === failure.request.text ? '' : value)
        })}
      </div>}
    </div>
    {showBottom && <button className="scroll-bottom" type="button" aria-label="跳到最新消息" onClick={() => bottom('smooth')}><ArrowDown size={17} /> 最新消息</button>}
    <div className="composer-area">
      {chat.error && <p className="error-box" role="alert">{chat.error} <button type="button" className="text-button" onClick={() => chat.conversation ? void chat.syncHistory(true).catch(() => undefined) : void chat.openConversation()}>重新读取</button></p>}
      {sendError && <p className="error-box" role="alert">{sendError}</p>}
      <form className="composer" onSubmit={(event) => void submit(event)}>
        {replyTarget && <div className="reply-target"><ArrowDownLeft size={14} /><span>{replyTarget.text}</span><button type="button" className="icon-button" aria-label="取消引用" onClick={() => { setReplyTarget(null); latest.current = null; forceUnlink.current = true }}><X size={15} /></button></div>}
        <div className="compose-row"><textarea ref={input} aria-label="消息" placeholder="问问农场里的事…" rows={2} maxLength={6000} value={draft}
          onChange={(event) => setDraft(event.target.value)} onKeyDown={onKey} />
          <button className="send" type="submit" aria-label="发送消息" disabled={!draft.trim() || Boolean(pending) || !chat.conversation || holding || chat.switching}>
            {holding ? <LoaderCircle size={18} className="spin" /> : <Send size={18} />}
          </button>
        </div>
      </form>
      <div className="composer-hint"><span>{state.model_configured === false ? '主会话模型尚未配置' : 'Enter 发送 · Shift + Enter 换行'}</span></div>
    </div>
  </section>
}

export function App() {
  const [screen, setScreen] = useState<Screen>('chat')
  const [state, setState] = useState<AssistantState>({})
  const [settings, setSettings] = useState<Setting[]>([])
  const [online, setOnline] = useState<boolean | null>(null)
  const [settingsError, setSettingsError] = useState('')
  const [saving, setSaving] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(true)
  const saveId = state.save_profile?.id ?? null
  const chat = useChat(saveId)
  const updateHistory = useCallback(() => chat.syncHistory(), [chat.syncHistory])
  const { notices, deliveredReminders, acknowledge, dismissReminder } = useNotices(saveId, chat.conversation, screen === 'chat', updateHistory)

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    async function poll() {
      try {
        const current = await api<AssistantState>('/state')
        if (alive) { setState(current); setOnline(true) }
      } catch {
        if (alive) setOnline(false)
      }
      if (alive) timer = window.setTimeout(poll, 2700)
    }
    void poll()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [])

  const reloadSettings = useCallback(async () => {
    const value = await api<PageResult<Setting>>('/settings')
    setSettings(value.items)
  }, [])
  useEffect(() => { if (online) void reloadSettings().catch((cause) => setSettingsError(errorMessage(cause))) }, [online, reloadSettings])

  async function companion(op: 'start' | 'stop' | 'quiet' | 'unquiet', duration?: number) {
    setSettingsError('')
    setSaving(true)
    try {
      const current = await api<AssistantState>('/companion', 'POST', { op, ...(duration ? { duration_minutes: duration } : {}) })
      setState((previous) => ({ ...previous, ...current }))
    } catch (cause) { setSettingsError(errorMessage(cause)) } finally { setSaving(false) }
  }

  async function changeSetting(setting: Setting, value: unknown) {
    setSaving(true)
    setSettingsError('')
    try {
      await api('/settings', 'PATCH', { key: setting.key, value, expected_version: setting.version })
      await reloadSettings()
      setState(await api<AssistantState>('/state'))
    } catch (cause) {
      setSettingsError(errorMessage(cause))
      await reloadSettings().catch(() => undefined)
    } finally { setSaving(false) }
  }

  async function openChat(id?: string) {
    setScreen('chat')
    await chat.openConversation(id)
  }

  const saveName = state.save_profile?.display_name || state.save_profile?.directory_name || ''
  const gameLabel = state.game_status === 'title' ? '游戏标题页' : state.game_ready || state.game_status === 'loaded' ? saveName || '已载入存档' : '未连接游戏'
  const zone = settings.find((item) => item.key === 'timezone' || item.key === 'reminder_timezone')?.value
  const timeZone = typeof zone === 'string' ? zone : undefined
  const inScope = (item: Notice) => item.scope !== 'save' || item.save_profile_id === saveId
    || (saveId === null && item.kind === 'reminder' && item.evidence?.trigger?.kind === 'wall_at')
  const visibleNotices = notices.filter(inScope)
  const visibleDelivered = deliveredReminders.filter(inScope)
  const reminderIds = new Set(visibleDelivered.map((item) => item.id))
  const visibleReminders = visibleNotices.filter((notice) => !notice.conversation_id && !reminderIds.has(notice.id))
  const persistentCompanion = settings.find((item) => item.key === 'companion_enabled')?.value === true

  return <div className="app-shell">
    <aside className="navigation" aria-label="应用导航">
      <button className="brand" type="button" onClick={() => setScreen('chat')} aria-label="星露谷陪玩助手，返回聊天">
        <span className="brand-mark"><Sprout size={23} strokeWidth={1.85} /></span><span>星露谷陪玩助手</span>
      </button>
      <nav className="nav-links">
        {screens.map(({ key, name, icon: Icon }) => <button key={key} type="button" className={screen === key ? 'nav-item selected' : 'nav-item'} aria-current={screen === key ? 'page' : undefined} onClick={() => setScreen(key)}><Icon size={19} strokeWidth={1.85} /><span>{name}</span></button>)}
      </nav>
      <section className="sidebar-history" aria-label="会话历史">
        <div className="history-heading"><button type="button" onClick={() => setHistoryOpen(!historyOpen)} aria-expanded={historyOpen}>会话<ChevronDown size={14} className={historyOpen ? '' : 'collapsed'} /></button><button className="icon-button" type="button" disabled={chat.switching || Boolean(chat.pending)} onClick={() => void openChat()} title="新会话" aria-label="新会话"><Plus size={18} /></button></div>
        {historyOpen && <div className="history-list">
          {chat.conversationList.map((item) => <button type="button" className={item.id === chat.conversation ? 'conversation selected' : 'conversation'} disabled={chat.switching || Boolean(chat.pending)} key={item.id} onClick={() => void openChat(item.id)} title={item.title || displayDate(item.updated_at ?? item.created_at) || '新会话'}><MessageCircle size={14} /><span>{item.title || displayDate(item.updated_at ?? item.created_at) || '新会话'}</span></button>)}
          {chat.conversationCursor !== null && <button type="button" className="text-button" disabled={chat.loadingConversations} onClick={() => void chat.loadConversations(chat.conversationCursor!)}>更多会话</button>}
        </div>}
      </section>
      <div className="sidebar-status"><span className={'state-dot ' + (online ? 'connected' : '')} /><span>{online ? '本机服务已连接' : online === false ? '本机服务未连接' : '正在连接本机服务'}</span></div>
    </aside>
    <main className="workspace">
      <header className="topbar">
        <div className="topbar-start"><div className="topbar-mark"><Sprout size={20} /></div><span className="topbar-title">{screens.find((item) => item.key === screen)?.name}</span></div>
        <div className="topbar-actions">
          <span className="game-state" title={gameLabel}><span className={'state-dot ' + (state.game_ready ? 'connected' : '')} />{gameLabel}</span>
          <button type="button" className={`top-control ${state.companion_enabled ? 'active' : ''}`} aria-pressed={Boolean(state.companion_enabled)} disabled={saving || !online} onClick={() => { if (persistentCompanion) void companion(state.companion_enabled ? 'stop' : 'start'); else setScreen('settings') }} title={state.companion_enabled ? '结束本次陪玩' : persistentCompanion ? '开始本次陪玩' : '打开陪玩设置'}><Power size={16} /> <span>{state.companion_enabled ? '陪玩中' : persistentCompanion ? '开始陪玩' : '启用陪玩'}</span></button>
          <button type="button" className={`icon-button mute ${state.quiet ? 'is-quiet' : ''}`} aria-label={state.quiet ? '解除静音' : '静音 30 分钟'} title={state.quiet ? '解除静音' : '静音 30 分钟'} disabled={saving || !online} onClick={() => void companion(state.quiet ? 'unquiet' : 'quiet', state.quiet ? undefined : 30)}>{state.quiet ? <BellOff size={19} /> : <Bell size={19} />}</button>
          <button className="icon-button mobile-new" type="button" disabled={chat.switching || Boolean(chat.pending)} onClick={() => void openChat()} aria-label="新会话"><Plus size={21} /></button>
        </div>
      </header>
      {screen !== 'settings' && settingsError && <div className="top-message error-box" role="alert"><span>{settingsError}</span><button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setSettingsError('')}><X size={16} /></button></div>}
      {(visibleReminders.length > 0 || visibleDelivered.length > 0) && <div className="reminder-stack" aria-label="已到期的提醒">
        {visibleReminders.map((notice) => <VisibleNotice reminder key={`${notice.id}-${notice.attempt_version}`} notice={notice} acknowledge={acknowledge} />)}
        {visibleDelivered.map((notice) => <div role="status" className="notification-banner" key={notice.id}><Sparkles size={17} /><p>{notice.text}</p><button className="icon-button" onClick={() => dismissReminder(notice.id)} type="button" aria-label="收起提醒"><X size={17} /></button></div>)}
      </div>}
      <Chat chat={chat} state={state} notices={visibleNotices} acknowledge={acknowledge} visible={screen === 'chat'} />
      {screen === 'plans' && <Plans state={state} timezone={timeZone} />}
      {screen === 'preferences' && <Preferences saveId={state.save_profile?.id} />}
      {screen === 'settings' && <Settings items={settings} state={state} change={changeSetting} quiet={companion} saving={saving} error={settingsError} />}
    </main>
  </div>
}
