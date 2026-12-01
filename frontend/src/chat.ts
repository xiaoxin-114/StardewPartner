import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ApiError, api, errorMessage, pathId, query } from './api'
import type { Conversation, Message, Notice, PageResult, Turn } from './api'

export interface TurnRequest {
  conversation_id: string
  request_id: string
  text: string
  reply_to_notice_id?: string
}

interface PendingTurn {
  turn_id?: string
  request: TurnRequest
}

export interface TurnFailure {
  request: TurnRequest
  message: string
  turn?: Turn
}

function mergeMessages(first: Message[], second: Message[]): Message[] {
  const items = new Map(first.concat(second).map((message) => [message.id, message]))
  return [...items.values()].sort((a, b) => (a.message_seq ?? 0) - (b.message_seq ?? 0))
}

export function useChat(saveId: string | null) {
  const currentSave = useRef(saveId)
  const scopeVersion = useRef(0)
  const current = useRef<string | null>(null)
  const opening = useRef<number | null>(null)
  const posting = useRef(false)
  const [conversation, setConversation] = useState<string | null>(null)
  const [conversationList, setConversationList] = useState<Conversation[]>([])
  const [messages, setMessages] = useState<Message[]>([])
  const [before, setBefore] = useState<number | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [loadingConversations, setLoadingConversations] = useState(false)
  const [conversationCursor, setConversationCursor] = useState<string | number | null>(null)
  const [pending, setPending] = useState<PendingTurn | null>(null)
  const [progress, setProgress] = useState<Turn | null>(null)
  const [pollError, setPollError] = useState('')
  const [pollAttempt, setPollAttempt] = useState(0)
  const [failure, setFailure] = useState<TurnFailure | null>(null)
  const [error, setError] = useState('')

  const loadConversations = useCallback(async (cursor?: string | number) => {
    const version = scopeVersion.current
    setLoadingConversations(true)
    try {
      const result = await api<PageResult<Conversation>>(`/conversations${query({ cursor, limit: 20 })}`)
      if (scopeVersion.current !== version) return
      setConversationList((previous) => cursor ? [...new Map([...previous, ...result.items].map((item) => [item.id, item])).values()] : result.items)
      setConversationCursor(result.next_cursor ?? null)
    } catch (cause) {
      if (scopeVersion.current === version) setError(errorMessage(cause))
    } finally {
      if (scopeVersion.current === version) setLoadingConversations(false)
    }
  }, [])

  const syncHistory = useCallback(async (reset = false) => {
    const version = scopeVersion.current
    const id = current.current
    if (!id) return
    const result = await api<PageResult<Message>>(`/conversations/${pathId(id)}/messages?limit=30`)
    if (current.current !== id || scopeVersion.current !== version) return
    setError('')
    if (reset) {
      setMessages(result.items)
      setBefore(result.next_before_seq ?? result.before_seq ?? null)
      const running = [...result.items].reverse().find((item) =>
        item.role === 'user' && item.request_id && (item.status === 'running' || item.status === 'pending'))
      if (running?.request_id && !posting.current) {
        posting.current = true
        setProgress(null)
        setPollError('')
        setFailure(null)
        setPending({ turn_id: running.id, request: {
          conversation_id: id, request_id: running.request_id, text: running.text,
          ...(running.reply_to_notice_id ? { reply_to_notice_id: running.reply_to_notice_id } : {}),
        } })
      }
    } else {
      setMessages((existing) => mergeMessages(existing, result.items))
    }
  }, [])

  const openConversation = useCallback(async (id?: string) => {
    const version = scopeVersion.current
    if (opening.current === version) return
    opening.current = version
    setSwitching(true)
    setError('')
    try {
      const result = await api<{ id?: string; conversation_id?: string }>('/conversations', 'POST', id ? { resume_id: id } : {})
      if (scopeVersion.current !== version) return
      const opened = result.id ?? result.conversation_id
      if (!opened) throw new Error('服务没有返回会话编号。')
      current.current = opened
      setConversation(opened)
      setMessages([])
      setBefore(null)
      await syncHistory(true)
      if (scopeVersion.current === version) await loadConversations()
    } catch (cause) {
      if (scopeVersion.current === version) setError(errorMessage(cause))
    } finally {
      if (opening.current === version) opening.current = null
      if (scopeVersion.current === version) setSwitching(false)
    }
  }, [syncHistory, loadConversations])

  useEffect(() => { void openConversation() }, [openConversation])

  useLayoutEffect(() => {
    if (currentSave.current === saveId) return
    currentSave.current = saveId
    const version = ++scopeVersion.current
    posting.current = false
    setPending(null)
    setProgress(null)
    setPollError('')
    setFailure(null)
    setError('')
    setConversationList([])
    setConversationCursor(null)
    setLoadingOlder(false)
    setMessages([])
    setBefore(null)
    if (!current.current) { void openConversation(); return }
    setSwitching(true)
    void syncHistory(true).then(() => {
      if (scopeVersion.current !== version) return
      setSwitching(false)
      return loadConversations()
    }).catch(() => { if (scopeVersion.current === version) void openConversation() })
  }, [saveId, openConversation, syncHistory, loadConversations])

  async function older() {
    const version = scopeVersion.current
    const id = current.current
    if (!id || before === null || loadingOlder) return
    setLoadingOlder(true)
    try {
      const result = await api<PageResult<Message>>(`/conversations/${pathId(id)}/messages${query({ before_seq: before, limit: 30 })}`)
      if (current.current !== id || scopeVersion.current !== version) return
      setMessages((existing) => mergeMessages(result.items, existing))
      setBefore(result.next_before_seq ?? result.before_seq ?? null)
    } catch (cause) {
      if (scopeVersion.current === version) setError(errorMessage(cause))
    } finally {
      if (scopeVersion.current === version) setLoadingOlder(false)
    }
  }

  const send = useCallback(async (request: TurnRequest, retry = false) => {
    const version = scopeVersion.current
    if (posting.current) return false
    posting.current = true
    setFailure(null)
    setError('')
    setProgress(null)
    setPollError('')
    setPending({ request })
    try {
      const info = await api<Turn>('/turns', 'POST', retry ? { ...request, retry: true } : request)
      if (scopeVersion.current !== version) return false
      if (!info.turn_id) throw new Error('服务没有返回轮次编号。')
      setProgress(info)
      setPending({ request, turn_id: info.turn_id })
      void syncHistory().catch(() => undefined)
      return true
    } catch (cause) {
      if (scopeVersion.current !== version) return false
      setFailure({ request, message: errorMessage(cause) })
      setPending(null)
      posting.current = false
      return false
    }
  }, [syncHistory])

  useEffect(() => {
    if (!pending?.turn_id) return
    const turnId = pending.turn_id
    const request = pending.request
    const version = scopeVersion.current
    const active = () => alive && scopeVersion.current === version
    let alive = true
    let timer: number | undefined
    let failures = 0
    const schedule = (delay: number) => { timer = window.setTimeout(poll, delay) }
    async function poll() {
      let result: Turn
      try {
        result = await api<Turn>(`/turns/${pathId(turnId)}`)
      } catch (cause) {
        if (!active()) return
        if (cause instanceof ApiError && cause.status < 500 && cause.status !== 408 && cause.status !== 429) {
          setError(`轮次 ${turnId} 查询已结束（HTTP ${cause.status}）。${cause.message}`)
          posting.current = false
          setPending(null)
          return
        }
        if (++failures >= 4) setPollError(errorMessage(cause))
        schedule(failures >= 4 ? 6000 : 1600)
        return
      }
      if (!active()) return
      if (!result || !['pending', 'running', 'completed', 'failed', 'superseded'].includes(result.status)) {
        setError(`轮次 ${turnId} 查询已结束。服务返回了无法识别的轮次状态。`)
        posting.current = false
        setPending(null)
        return
      }
      failures = 0
      setProgress(result)
      setPollError('')
      if (result.status === 'pending' || result.status === 'running') {
        schedule(650)
        return
      }
      try {
        const id = request.conversation_id
        const page = await api<PageResult<Message>>(`/conversations/${pathId(id)}/messages?limit=30`)
        if (active() && current.current === id) {
          setMessages((existing) => mergeMessages(existing, page.items))
        }
      } catch {
        if (active()) setError('回答已返回，刷新会话后可以重新读取。')
      }
      if (!active()) return
      if (result.status === 'failed' || result.status === 'superseded') {
        setFailure({ request, message: errorMessage(result.error, '这次回答没有完成。'), turn: result })
      }
      posting.current = false
      setPending(null)
      void loadConversations()
    }
    schedule(300)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [pending, pollAttempt, loadConversations])

  return {
    conversation, conversationList, conversationCursor, messages, before, switching, loadingOlder, loadingConversations,
    pending, progress, pollError, resumePolling: () => setPollAttempt((value) => value + 1),
    failure, error, openConversation, loadConversations, older, send, syncHistory,
  }
}

const noticePayload = (notice: Notice) => ({
  attempt_version: notice.attempt_version,
  ...(notice.conversation_id ? { conversation_id: notice.conversation_id } : {}),
})

export function useNotices(saveId: string | null, conversationId: string | null, chatVisible: boolean, onDelivered: () => Promise<void>) {
  const visibleSave = useRef(saveId)
  const cursor = useRef(0)
  const stored = useRef(new Map<string, Notice>())
  const acknowledged = useRef(new Map<string, number>())
  const attempts = useRef(new Map<string, Promise<boolean>>())
  const readyChecks = useRef(new Map<string, { version: number; ready: boolean }>())
  const view = useRef({ conversationId, chatVisible })
  const [notices, setNotices] = useState<Notice[]>([])
  const [deliveredReminders, setDeliveredReminders] = useState<Notice[]>([])
  const update = useCallback(() => setNotices([...stored.current.values()].filter((item) => {
    const check = readyChecks.current.get(item.id)
    return item.state === 'queued' && check?.version === item.attempt_version && check.ready
  })), [])

  const checkReady = useCallback(() => {
    if (document.visibilityState !== 'visible') return
    for (const notice of stored.current.values()) {
      if (notice.state !== 'queued' || readyChecks.current.get(notice.id)?.version === notice.attempt_version) continue
      if (notice.conversation_id && (!view.current.chatVisible || view.current.conversationId !== notice.conversation_id)) continue
      const check = { version: notice.attempt_version, ready: false }
      readyChecks.current.set(notice.id, check)
      void api<{ ready: boolean }>(`/notices/${pathId(notice.id)}/ready`, 'POST', noticePayload(notice)).then(({ ready }) => {
        const item = stored.current.get(notice.id)
        if (!ready || readyChecks.current.get(notice.id) !== check || item?.state !== 'queued' || item.attempt_version !== check.version) return
        check.ready = true
        update()
      }).catch((error: unknown) => {
        const retryable = !(error instanceof ApiError) || error.status >= 500 || error.status === 429
        if (retryable && readyChecks.current.get(notice.id) === check) readyChecks.current.delete(notice.id)
      })
    }
  }, [update])

  useLayoutEffect(() => {
    visibleSave.current = saveId
    cursor.current = 0
    stored.current.clear()
    readyChecks.current.clear()
    setNotices([])
    setDeliveredReminders([])
  }, [saveId])

  useLayoutEffect(() => {
    const previous = view.current
    view.current = { conversationId, chatVisible }
    if (previous.chatVisible && (!chatVisible || previous.conversationId !== conversationId)) {
      for (const item of stored.current.values()) {
        if (item.conversation_id && item.conversation_id === previous.conversationId) readyChecks.current.delete(item.id)
      }
      update()
    }
    checkReady()
  }, [conversationId, chatVisible, checkReady, update])

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    async function poll() {
      if (document.visibilityState !== 'visible') {
        timer = window.setTimeout(poll, 1200)
        return
      }
      try {
        const result = await api<PageResult<Notice>>(`/events?after=${cursor.current}`)
        if (!alive || visibleSave.current !== saveId) return
        for (const item of result.items) {
          const previous = stored.current.get(item.id)
          if (!previous || item.change_seq >= previous.change_seq) {
            if (item.state !== 'queued') {
              readyChecks.current.delete(item.id)
              stored.current.delete(item.id)
            } else {
              stored.current.set(item.id, item)
            }
          }
        }
        const next = Number(result.next_cursor ?? result.items.at(-1)?.change_seq ?? cursor.current)
        if (Number.isFinite(next)) cursor.current = Math.max(cursor.current, next)
        if (result.items.length) update()
        checkReady()
      } catch {
        // Connection state is surfaced by the app. This read retries from the same cursor.
      }
      if (alive) timer = window.setTimeout(poll, 1150)
    }
    void poll()
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [saveId, checkReady, update])

  const acknowledge = useCallback((notice: Notice): Promise<boolean> => {
    if (acknowledged.current.get(notice.id) === notice.attempt_version) return Promise.resolve(true)
    const key = `${notice.id}/${notice.attempt_version}`
    const pending = attempts.current.get(key)
    if (pending) return pending
    const attempt = (async () => {
      try {
        await api(`/notices/${pathId(notice.id)}/ack`, 'POST', noticePayload(notice))
        acknowledged.current.set(notice.id, notice.attempt_version)
        if (notice.conversation_id) await onDelivered().catch(() => undefined)
        else setDeliveredReminders((items) => [...items.filter((item) => item.id !== notice.id), notice])
        return true
      } catch {
        const record = stored.current.get(notice.id)
        if (record?.attempt_version === notice.attempt_version) {
          stored.current.delete(notice.id)
          update()
        }
        return false
      } finally {
        attempts.current.delete(key)
      }
    })()
    attempts.current.set(key, attempt)
    return attempt
  }, [onDelivered, update])

  const dismissReminder = useCallback((id: string) => setDeliveredReminders((items) => items.filter((item) => item.id !== id)), [])
  return { notices, deliveredReminders, acknowledge, dismissReminder }
}
