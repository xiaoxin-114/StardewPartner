export class ApiError extends Error {
  status: number

  constructor(status: number, detail: unknown) {
    super(status === 409
      ? '内容或游戏状态已变化，请刷新后重试。'
      : errorMessage(detail, status === 503 ? '助手暂时不可用，请稍后重试。' : '操作没有完成，请重试。'))
    this.status = status
  }
}

export function errorMessage(error: unknown, fallback = '无法连接本机助手，请确认服务正在运行。'): string {
  if (error instanceof Error) return error.message === 'Failed to fetch' ? fallback : error.message
  if (typeof error === 'string') return error || fallback
  if (error && typeof error === 'object') {
    const { message, detail } = error as { message?: unknown; detail?: unknown }
    return errorMessage(message ?? detail, fallback)
  }
  return fallback
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    throw new Error(errorMessage(error))
  }
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new ApiError(response.status, data?.detail ?? data?.error ?? data)
  return data as T
}

export function query(values: Record<string, string | number | undefined>) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') params.set(key, String(value))
  }
  return params.size ? `?${params}` : ''
}

export function pathId(id: string) {
  return encodeURIComponent(id)
}

export interface SaveProfile {
  id: string
  display_name?: string | null
  directory_name?: string
}

export interface AssistantState {
  game_status?: 'loaded' | 'title' | 'unknown'
  game_ready?: boolean
  save_profile?: SaveProfile | null
  companion_enabled?: boolean
  quiet?: boolean
  quiet_until?: string | null
  model_configured?: boolean
  judge_configured?: boolean
}

export interface PageResult<T> {
  items: T[]
  next_cursor?: string | number | null
  before_seq?: number | null
  next_before_seq?: number | null
}

export interface Conversation {
  id: string
  title?: string | null
  updated_at?: string
  created_at?: string
}

export type Detail = Record<string, unknown>

export interface ToolIssue {
  tool: string
  round?: number | null
  step?: string
  code: string
  message: string
  fields?: string[]
}

export interface TurnDetails {
  stage?: string | null
  round?: number | null
  tool?: string | null
  tool_errors?: ToolIssue[] | null
  receipts?: Detail[] | null
  error?: { code?: string; message?: string; retryable?: boolean } | null
}

export interface Message extends TurnDetails {
  id: string
  turn_id?: string | null
  message_seq?: number
  role: 'assistant' | 'user'
  text: string
  notice_id?: string | null
  reply_to_notice_id?: string | null
  request_id?: string | null
  scope?: string
  save_profile_id?: string | null
  status?: string
  created_at?: string
  sources?: Detail[]
}

export type TurnStatus = 'pending' | 'running' | 'completed' | 'failed' | 'superseded'

export interface Turn extends TurnDetails {
  turn_id?: string
  status: TurnStatus
  reply?: string | { text?: string; content?: string } | null
  sources?: Detail[] | null
}

export interface Notice {
  id: string
  attempt_version: number
  change_seq: number
  conversation_id?: string | null
  scope?: string
  save_profile_id?: string | null
  kind: string
  state: string
  text?: string | null
  evidence?: { trigger?: { kind?: string } } | null
}

export interface Setting {
  key: string
  value: unknown
  version: number
}

export interface Preference {
  id: string
  key: string
  value: unknown
  version: number
  scope?: string
  save_profile_id?: string | null
  evidence?: string | Detail
  original_text?: string
}

export type PlanKind = 'goal' | 'reminder'
export type PlanState = 'active' | 'paused' | 'completed' | 'cancelled' | 'pending' | 'delivered' | 'expired'
export type TriggerKind = 'wall_at' | 'game_day' | 'game_at' | 'money_ge'

export interface Plan {
  id: string
  kind: PlanKind
  title: string
  original_text: string
  scope: 'save' | 'global'
  save_profile_id?: string | null
  state: PlanState
  version: number
  tag_codes?: string[]
  tags?: (string | { tag_code?: string; code?: string })[]
  trigger?: Detail | null
  constraints?: { reserve_gold?: number | null } | null
}

export function displayValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  return String(value)
}

export function displayDate(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
}
