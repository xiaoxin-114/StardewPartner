/**
 * Thin Cordis bridge plugin for DeepSeek Harness (`dsh`).
 * Mounts via `dsh/stardew.cordis.patch.yml` without modifying `dsh` source.
 */

import { randomUUID } from 'node:crypto'

export const name = 'stardew-bridge'
export const inject = ['agents', 'sessions']

const BRIDGE_BASE = (process.env.STARDEW_BRIDGE_URL ?? 'http://127.0.0.1:8766').replace(/\/$/, '')
const POLL_INTERVAL_MS = 2000
const USER_QUIET_MS = 4000

function makeUserMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
}

async function postJson(path, body, timeoutMs = 2500) {
  const res = await fetch(`${BRIDGE_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}`)
  return res.json()
}

async function getJson(path, timeoutMs = 2500) {
  const res = await fetch(`${BRIDGE_BASE}${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}`)
  return res.json()
}

export function apply(ctx) {
  let activeAgentId = null
  let cursor = 0
  let lastUserInputMs = 0
  let polling = false
  const briefedAgents = new Set()
  const bridgeMessageIds = new Set()

  async function reportStatus(agent) {
    if (!agent) return
    try {
      await postJson('/bridge/status', {
        busy: agent.status === 'running',
        session_id: String(agent.id),
      })
    } catch {
      // Python domain service may still be starting up; ignore transient errors.
    }
  }

  async function injectInitialBrief(agent) {
    const id = String(agent.id)
    if (briefedAgents.has(id)) return
    briefedAgents.add(id)
    try {
      const brief = await getJson('/bridge/brief')
      if (brief?.brief_text) {
        const msg = makeUserMessage(brief.brief_text)
        bridgeMessageIds.add(msg.id)
        agent.inject(msg)
      }
    } catch {
      briefedAgents.delete(id)
    }
  }

  ctx.on('agent/created', async ({ agent }) => {
    activeAgentId = agent.id
    await reportStatus(agent)
    await injectInitialBrief(agent)
  })

  ctx.on('agent/status', ({ agent }) => {
    activeAgentId = agent.id
    void reportStatus(agent)
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    activeAgentId = agent.id
    if (message?.id && !bridgeMessageIds.has(message.id) && message?.source?.kind === 'user') {
      lastUserInputMs = Date.now()
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (activeAgentId === agent.id) {
      activeAgentId = null
    }
    briefedAgents.delete(String(agent.id))
  })

  function resolveLiveAgent() {
    if (activeAgentId) {
      const live = ctx.agents.get(activeAgentId)
      if (live) return live
    }
    const all = ctx.agents.list()
    if (all.length > 0) {
      activeAgentId = all[all.length - 1].id
      return all[all.length - 1]
    }
    return null
  }

  async function pollEvents() {
    if (polling) return
    polling = true
    try {
      const agent = resolveLiveAgent()
      if (!agent) return
      const feed = await getJson(`/bridge/events?after=${cursor}`)
      const items = Array.isArray(feed?.items) ? feed.items : []
      for (const ev of items) {
        if (ev.mode === 'followup') {
          if (agent.status !== 'idle') break
          if (Date.now() - lastUserInputMs < USER_QUIET_MS) break
        }
        const check = await postJson('/bridge/ready', { seq: ev.seq })
        if (!check?.ready) {
          if (check?.reason === 'dsh_busy') break
          cursor = Math.max(cursor, ev.seq)
          continue
        }
        const msg = makeUserMessage(ev.text)
        bridgeMessageIds.add(msg.id)
        if (ev.mode === 'inject') {
          agent.inject(msg)
        } else {
          agent.followup(msg)
        }
        await postJson('/bridge/ack', { seq: ev.seq })
        cursor = Math.max(cursor, ev.seq)
      }
    } catch {
      // Transient polling errors are retried on the next tick.
    } finally {
      polling = false
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      void pollEvents()
    }, POLL_INTERVAL_MS)

    const bootTimer = setTimeout(() => {
      if (process.env.STARDEW_AUTO_CREATE_SESSION !== '0' && ctx.agents.list().length === 0) {
        void ctx.agents.create({
          meta: { agentPreset: 'stardew-partner' },
        }).catch(() => undefined)
      }
    }, 1500)

    return () => {
      clearInterval(timer)
      clearTimeout(bootTimer)
    }
  })
}
