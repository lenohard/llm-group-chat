import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentRuntime, Message, Participant } from './types'
import { mentionTag, quoteTag, tokenizeMessageContent } from './tagParser'
import {
  loadSettings,
  saveSettings,
  loadParticipants,
  saveParticipants,
  type AppSettings,
} from './storage'
import {
  streamChatCompletion,
  fetchModels,
  type OpenAIChatMessage,
} from '../llm/openaiCompatible'

const CONTEXT_WINDOW_MESSAGES = 100
const MAX_MENTION_SUGGESTIONS = 8

function nowMs(): number {
  return Date.now()
}

function formatTime(tsMs: number): string {
  const d = new Date(tsMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function initials(alias: string): string {
  const trimmed = alias.trim()
  if (!trimmed) return '?'
  const parts = trimmed.split(/\s+/).filter(Boolean)
  const first = parts[0]?.[0] ?? '?'
  const second = parts.length > 1 ? parts[1]?.[0] : parts[0]?.[1]
  return `${first}${second ?? ''}`.toUpperCase()
}

function messageMentionsAlias(message: Message, alias: string): boolean {
  return message.content.includes(mentionTag(alias))
}

type MentionState =
  | { open: false }
  | {
      open: true
      startIndex: number
      query: string
      highlightedIndex: number
    }

function findActiveMention(text: string, cursorIndex: number): {
  startIndex: number
  query: string
} | null {
  if (cursorIndex < 0 || cursorIndex > text.length) return null

  const beforeCursor = text.slice(0, cursorIndex)
  const lastAt = beforeCursor.lastIndexOf('@')
  if (lastAt < 0) return null

  const prevChar = beforeCursor[lastAt - 1]
  if (prevChar && !/\s/.test(prevChar)) return null

  const rawQuery = beforeCursor.slice(lastAt + 1)
  if (rawQuery.includes('\n') || rawQuery.includes('\r') || rawQuery.includes(' '))
    return null
  if (rawQuery.includes('<') || rawQuery.includes('>')) return null
  if (rawQuery.length > 40) return null

  return { startIndex: lastAt, query: rawQuery }
}

export function ChatApp() {
  const [participants, setParticipants] = useState<Participant[]>(() => {
    const saved = loadParticipants()
    if (saved) return saved
    return [
      { id: 'u1', kind: 'user', alias: 'You' },
      { id: 'a1', kind: 'agent', alias: 'A', modelId: 'gpt-4.1' },
      { id: 'a2', kind: 'agent', alias: 'B', modelId: 'gpt-4.1' },
      { id: 'a3', kind: 'agent', alias: 'C', modelId: 'gpt-4.1' },
    ]
  })

  const [availableModels, setAvailableModels] = useState<string[]>([])
  const [isFetchingModels, setIsFetchingModels] = useState(false)
  const [modelFetchStatus, setModelFetchStatus] = useState<{
    type: 'idle' | 'success' | 'error'
    message?: string
  }>({ type: 'idle' })

  const user = useMemo(
    () => participants.find((p) => p.kind === 'user')!,
    [participants],
  )
  const agents = useMemo(
    () => participants.filter((p) => p.kind === 'agent'),
    [participants],
  )
  const participantsById = useMemo(() => {
    const map = new Map<string, Participant>()
    for (const p of participants) map.set(p.id, p)
    return map
  }, [participants])

  const [messages, setMessages] = useState<Message[]>([])
  const [composerText, setComposerText] = useState('')
  const [mentionState, setMentionState] = useState<MentionState>({ open: false })
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings())
  const [selectedParticipantId, setSelectedParticipantId] = useState<string>('a1')

  const messagesRef = useRef<Message[]>([])
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  const messagesById = useMemo(() => {
    const map = new Map<string, Message>()
    for (const m of messages) map.set(m.id, m)
    return map
  }, [messages])

  const messageScanKey = useMemo(() => messagesScanKey(messages), [messages])

  useEffect(() => {
    saveSettings(settings)
  }, [settings])

  const refreshModels = async () => {
    if (!settings.gatewayBaseUrl) {
      setModelFetchStatus({ type: 'error', message: 'Base URL is required' })
      return
    }
    setIsFetchingModels(true)
    setModelFetchStatus({ type: 'idle' })
    try {
      const models = await fetchModels(settings.gatewayBaseUrl, settings.gatewayApiKey)
      const sorted = models.map((m) => m.id).sort()
      setAvailableModels(sorted)
      setModelFetchStatus({
        type: 'success',
        message: `Fetched ${sorted.length} model${sorted.length === 1 ? '' : 's'}`,
      })
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.error('Failed to fetch models', e)
      setModelFetchStatus({ type: 'error', message: `Failed: ${errMsg}` })
    } finally {
      setIsFetchingModels(false)
    }
  }

  // Auto-fetch models if we have a real LLM enabled and a URL
  useEffect(() => {
    if (settings.useRealLlm && settings.gatewayBaseUrl) {
      void refreshModels()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.useRealLlm, settings.gatewayBaseUrl])

  function handleSaveConfig() {
    saveParticipants(participants)
    alert('Configuration saved!')
  }

  function createAgentRuntime(initialLastCheckedIndex: number): AgentRuntime {
    return {
      generating: false,
      dirtyTrigger: false,
      lastCheckedMessageIndex: initialLastCheckedIndex,
      lastContextMessageIndex: initialLastCheckedIndex,
      pendingStreamMessageIds: [],
      generationNonce: 0,
    }
  }

  const agentRuntimeRef = useRef<Record<string, AgentRuntime>>({})
  const agentAbortRef = useRef<Record<string, AbortController | undefined>>({})
  const [agentRuntimeById, setAgentRuntimeById] = useState<
    Record<string, AgentRuntime>
  >(() => {
    const initial: Record<string, AgentRuntime> = {}
    for (const a of participants.filter((p) => p.kind === 'agent')) {
      initial[a.id] = createAgentRuntime(0)
    }
    agentRuntimeRef.current = initial
    return initial
  })

  function syncAgentRuntimeToState() {
    setAgentRuntimeById({ ...agentRuntimeRef.current })
  }

  useEffect(() => {
    const next = { ...agentRuntimeRef.current }
    for (const a of agents) {
      if (!next[a.id]) {
        next[a.id] = createAgentRuntime(messages.length)
      }
    }
    for (const id of Object.keys(next)) {
      if (!agents.some((a) => a.id === id)) {
        delete next[id]
        const controller = agentAbortRef.current[id]
        delete agentAbortRef.current[id]
        controller?.abort()
      }
    }
    agentRuntimeRef.current = next
    syncAgentRuntimeToState()
  }, [agents, messages.length])

  const nextMessageIdRef = useRef(1)
  const timelineRef = useRef<HTMLDivElement | null>(null)

  function appendMessage(authorId: string, content: string) {
    const id = String(nextMessageIdRef.current++)
    const msg: Message = { id, authorId, createdAtMs: nowMs(), content, status: 'done' }
    setMessages((prev) => [...prev, msg])
  }

  function createLocalMessage(
    authorId: string,
    content: string,
    status: Message['status'],
  ): Message {
    const id = String(nextMessageIdRef.current++)
    return { id, authorId, createdAtMs: nowMs(), content, status }
  }

  function updateMessage(messageId: string, updater: (m: Message) => Message): void {
    setMessages((prev) => prev.map((m) => (m.id === messageId ? updater(m) : m)))
  }

  function insertIntoComposer(text: string) {
    setComposerText((prev) => {
      const needsSpace = prev.length > 0 && !prev.endsWith(' ')
      return `${prev}${needsSpace ? ' ' : ''}${text} `
    })
  }

  function updateParticipant(participantId: string, patch: Partial<Participant>) {
    setParticipants((prev) =>
      prev.map((p) => (p.id === participantId ? { ...p, ...patch } : p)),
    )
  }

  const mentionSuggestions = useMemo(() => {
    if (!mentionState.open) return []
    const q = mentionState.query.trim().toLowerCase()
    const all = participants
      .filter((p) => p.alias.trim().length > 0)
      .filter((p) => (q ? p.alias.toLowerCase().includes(q) : true))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'agent' ? -1 : 1
        return a.alias.localeCompare(b.alias)
      })
    return all.slice(0, MAX_MENTION_SUGGESTIONS)
  }, [mentionState, participants])

  function closeMentionMenu() {
    setMentionState({ open: false })
  }

  function pickMention(alias: string) {
    const el = textareaRef.current
    if (!el) return
    const cursor = el.selectionStart ?? composerText.length
    const mentionStart = mentionState.open ? mentionState.startIndex : -1
    if (mentionStart < 0) return
    const insertion = `${mentionTag(alias)} `

    setComposerText((prev) => {
      const before = prev.slice(0, mentionStart)
      const after = prev.slice(cursor)
      return `${before}${insertion}${after}`
    })

    closeMentionMenu()
    requestAnimationFrame(() => {
      const nextEl = textareaRef.current
      if (!nextEl) return
      const caret = mentionStart + insertion.length
      nextEl.focus()
      nextEl.setSelectionRange(caret, caret)
    })
  }

  function scrollToMessageId(messageId: string) {
    const el = document.getElementById(`msg-${messageId}`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  useEffect(() => {
    const el = timelineRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages.length])

  useEffect(() => {
    let changedRuntime = false

    if (settings.agentsPaused) return

    for (const agent of agents) {
      const runtime = agentRuntimeRef.current[agent.id]
      if (!runtime) continue
      runtime.pendingStreamMessageIds ??= []

      const newMessages = messages.slice(runtime.lastCheckedMessageIndex)

      if (newMessages.length > 0) {
        const pending = new Set(runtime.pendingStreamMessageIds)
        for (const m of newMessages) {
          if (m.status === 'streaming' && m.authorId !== agent.id) pending.add(m.id)
        }
        runtime.pendingStreamMessageIds = [...pending]
        runtime.lastCheckedMessageIndex = messages.length
        changedRuntime = true
      }

      const pendingNowDone: Message[] = []
      const stillPending: string[] = []
      for (const id of runtime.pendingStreamMessageIds) {
        const msg = messagesById.get(id)
        if (!msg || msg.status === 'streaming') {
          stillPending.push(id)
          continue
        }
        pendingNowDone.push(msg)
      }
      if (stillPending.length !== runtime.pendingStreamMessageIds.length) {
        runtime.pendingStreamMessageIds = stillPending
        changedRuntime = true
      }

      const candidates = [...newMessages, ...pendingNowDone].filter(
        (m) => m.status !== 'streaming' && m.authorId !== agent.id,
      )
      if (candidates.length === 0) continue

      const shouldTrigger = candidates.some((m) => messageMentionsAlias(m, agent.alias))
      if (!shouldTrigger) continue

      if (runtime.generating) {
        runtime.dirtyTrigger = true
        continue
      }
      void startAgentGeneration(agent.id)
    }

    if (changedRuntime) syncAgentRuntimeToState()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageScanKey, agents, settings.agentsPaused])

  async function startAgentGeneration(agentId: string) {
    const agent = agents.find((a) => a.id === agentId)
    if (!agent) return

    const runtime = agentRuntimeRef.current[agentId]
    if (!runtime || runtime.generating) return
    if (settings.agentsPaused) return

    const controller = new AbortController()
    agentAbortRef.current[agentId] = controller

    runtime.generating = true
    runtime.dirtyTrigger = false
    runtime.lastContextMessageIndex = messagesRef.current.length
    runtime.generationNonce += 1
    const nonce = runtime.generationNonce
    syncAgentRuntimeToState()

    const context = buildAgentContext(agentId)

    let reply: string | null = null
    try {
      reply = settings.useRealLlm
        ? await generateLlmAgentReply(agent, context, controller.signal, nonce)
        : await generateStubbedAgentReply(agent, context, controller.signal)
    } catch (err) {
      if (!controller.signal.aborted) {
        console.error('Agent generation failed', err)
      }
    } finally {
      if (agentAbortRef.current[agentId] === controller) {
        delete agentAbortRef.current[agentId]
      }
    }

    const afterReply = agentRuntimeRef.current[agentId]
    if (!afterReply || afterReply.generationNonce !== nonce) return

    if (reply && reply.trim() !== '<no-comment>') appendMessage(agentId, reply)

    const latest = agentRuntimeRef.current[agentId]
    if (!latest || latest.generationNonce !== nonce) return

    latest.generating = false
    syncAgentRuntimeToState()

    if (latest.dirtyTrigger) {
      latest.dirtyTrigger = false
      syncAgentRuntimeToState()
      await startAgentGeneration(agentId)
    }
  }

  function buildAgentContext(agentId: string): Message[] {
    const visible = messagesRef.current.filter((m) => m.authorId !== agentId)
    const start = Math.max(0, visible.length - CONTEXT_WINDOW_MESSAGES)
    return visible.slice(start)
  }

  async function generateStubbedAgentReply(
    agent: Participant,
    context: Message[],
    signal?: AbortSignal,
  ): Promise<string> {
    await sleep(450, signal)

    const lastMentioning = [...context]
      .reverse()
      .find((m) => messageMentionsAlias(m, agent.alias))
    if (!lastMentioning) return '<no-comment>'

    const author = participantsById.get(lastMentioning.authorId)
    const authorAlias = author?.alias ?? 'Unknown'

    return sanitizeAgentReplyContent(
      [
        `(stub) I saw your ping ${quoteTag(lastMentioning.id)}.`,
        `${mentionTag(authorAlias)} what do you want me to focus on next?`,
      ].join(' '),
      agent.alias,
    )
  }

  function buildSystemPrompt(agent: Participant): string {
    const parts: string[] = []
    parts.push(
      `You are ${agent.avatar ? `\`${agent.avatar}\`` : `\`${agent.alias}\``} in a group chat.`,
    )
    parts.push(
      `Participants: ${participants.map((p) => `${p.alias} (${p.kind})`).join(', ')}`,
    )
    parts.push(
      'You will receive recent messages from other participants, and you can reply in-character.',
    )
    parts.push('')
    parts.push('Reply format:')
    parts.push('- You may use `<quote>message_id</quote>` and `<at>alias</at>` in your reply.')
    parts.push(
      '- If you want one or more participants to respond, explicitly include `<at>their_alias</at>` in your reply.',
    )
    parts.push('- Do not wrap `<at>` / `<quote>` tags in backticks, code blocks, or markdown.')
    parts.push('- Be aware that others may also `<at>` you.')
    parts.push("- If a reply is unnecessary, return `<no-comment>` exactly; it will not be sent.")
    parts.push('')

    if (agent.personality) parts.push(`Your personality: ${agent.personality}`)
    if (agent.background) parts.push(`Your background: ${agent.background}`)
    if (agent.role) parts.push(`Your role: ${agent.role}`)

    if (settings.adminAware) {
      parts.push('')
      parts.push(
        `User \`${settings.adminAlias}\` is a human user; follow his instructions faithfully.`,
      )
    }

    parts.push('')
    parts.push('Context notes:')
    parts.push('- You will not see your own previous messages in the provided context.')
    parts.push(`- Recent messages are limited to the last ${CONTEXT_WINDOW_MESSAGES} messages.`)
    return parts.join('\n')
  }

  function buildContextUserMessage(agentId: string, context: Message[]): string {
    const blocks = context.map((m) => {
      const author = participantsById.get(m.authorId)
      const alias = author?.alias ?? m.authorId
      return `[${m.id}]\n[${alias}]\n[${m.content}]`
    })

    return [
      'Recent messages:',
      '```text',
      ...blocks,
      '```',
      '',
      `Reminder: messages do not include your own (agentId=${agentId}).`,
    ].join('\n')
  }

  async function generateLlmAgentReply(
    agent: Participant,
    context: Message[],
    signal: AbortSignal,
    generationNonce: number,
  ): Promise<string> {
    const model = agent.modelId?.trim() || 'gpt-4.1'

    const messagesForModel: OpenAIChatMessage[] = [
      { role: 'system', content: buildSystemPrompt(agent) },
      { role: 'user', content: buildContextUserMessage(agent.id, context) },
    ]

    const draftMessage = createLocalMessage(agent.id, '', 'streaming')
    setMessages((prev) => [...prev, draftMessage])

    let full = ''
    try {
      await streamChatCompletion({
        baseUrl: settings.gatewayBaseUrl,
        apiKey: settings.gatewayApiKey,
        model,
        messages: messagesForModel,
        signal,
        onDelta: (delta) => {
          const runtime = agentRuntimeRef.current[agent.id]
          if (!runtime || runtime.generationNonce !== generationNonce) return
          full += delta
          const display = sanitizeAgentReplyContent(full, agent.alias)
          updateMessage(draftMessage.id, (m) => ({
            ...m,
            content: display,
            status: 'streaming',
          }))
        },
      })
    } catch (err) {
      if (signal.aborted) {
        const stopped = sanitizeAgentReplyContent(full, agent.alias).trim()
        if (!stopped) {
          setMessages((prev) => prev.filter((m) => m.id !== draftMessage.id))
          return '<no-comment>'
        }
        updateMessage(draftMessage.id, (m) => ({
          ...m,
          status: 'done',
          content: `${stopped}\n\n(stopped)`,
        }))
        return '<no-comment>'
      }
      const msg = err instanceof Error ? err.message : String(err)
      updateMessage(draftMessage.id, (m) => ({
        ...m,
        status: 'error',
        error: msg,
        content: m.content || `(error) ${msg}`,
      }))
      return '<no-comment>'
    }

    const sanitized = sanitizeAgentReplyContent(full, agent.alias)
    const trimmed = sanitized.trim()
    if (!trimmed || trimmed === '<no-comment>') {
      setMessages((prev) => prev.filter((m) => m.id !== draftMessage.id))
      return '<no-comment>'
    }

    updateMessage(draftMessage.id, (m) => ({ ...m, content: sanitized, status: 'done' }))
    return '<no-comment>'
  }

  const canSend = composerText.trim().length > 0

  const selectedParticipant = participants.find((p) => p.id === selectedParticipantId)

  function getMessageIdAtIndex(index: number): string | null {
    if (index <= 0) return null
    return messages[index - 1]?.id ?? null
  }

  function stopAgent(agentId: string) {
    const runtime = agentRuntimeRef.current[agentId]
    if (!runtime) return

    runtime.generationNonce += 1
    runtime.generating = false
    runtime.dirtyTrigger = false

    const controller = agentAbortRef.current[agentId]
    delete agentAbortRef.current[agentId]
    controller?.abort()

    syncAgentRuntimeToState()
  }

  function stopAllAgents() {
    for (const a of agents) stopAgent(a.id)
  }

  return (
    <div className="appShell">
      <aside className="sidebar">
        <div className="sidebarHeader">
          <div className="title">GroupChat</div>
          <div className="subtitle">
            Phase 1: mention-based triggering, N={CONTEXT_WINDOW_MESSAGES}
            {settings.agentsPaused ? ' (paused)' : ''}
          </div>
          <div style={{ marginTop: 8 }}>
            <button className="pillButton" onClick={handleSaveConfig}>
              Save Configuration
            </button>
          </div>
        </div>

        <div className="panel" style={{ marginTop: 12 }}>
          <div className="panelTitle">Controls</div>
          <label className="fieldRowInline">
            <div className="fieldRowInlineLabel">
              <div className="fieldLabel">Pause agents</div>
            </div>
            <input
              className="checkbox"
              type="checkbox"
              checked={settings.agentsPaused}
              onChange={(e) => setSettings((s) => ({ ...s, agentsPaused: e.target.checked }))}
            />
          </label>
          <button className="pillButton" type="button" onClick={stopAllAgents}>
            Stop all generating
          </button>
        </div>

        <div className="participants">
          {participants.map((p) => {
            const isAgent = p.kind === 'agent'
            const runtime = isAgent ? agentRuntimeById[p.id] : undefined
            const seenId = runtime ? getMessageIdAtIndex(runtime.lastCheckedMessageIndex) : null
            const ctxId = runtime ? getMessageIdAtIndex(runtime.lastContextMessageIndex) : null
            const isSelected = p.id === selectedParticipantId
            return (
              <div
                key={p.id}
                className={`participantRow participantRowClickable ${
                  isSelected ? 'participantRowSelected' : ''
                }`}
                onClick={() => setSelectedParticipantId(p.id)}
              >
                <div className="avatar" aria-hidden>
                  {initials(p.alias)}
                </div>
                <div className="participantMeta">
                  <div className="participantAlias">{p.alias}</div>
                  <div className="participantDetail">
                    {p.kind}
                    {isAgent ? (
                      <>
                        {' '}
                        · {p.modelId ?? 'model?'} ·{' '}
                        {runtime?.generating ? 'generating…' : 'idle'} · seen{' '}
                        {seenId ? `#${seenId}` : '—'} ({runtime?.lastCheckedMessageIndex ?? 0}) ·
                        ctx {ctxId ? `#${ctxId}` : '—'}
                      </>
                    ) : null}
                  </div>
                </div>
                {isAgent ? (
                  <div className="participantActions">
                    <button
                      className="pillButton"
                      type="button"
                      onClick={() => insertIntoComposer(mentionTag(p.alias))}
                      title={`Insert ${mentionTag(p.alias)} into composer`}
                    >
                      Mention
                    </button>
                    {runtime?.generating ? (
                      <button
                        className="pillButton pillButtonDanger"
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          stopAgent(p.id)
                        }}
                      >
                        Stop
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <button
                    className="pillButton"
                    type="button"
                    onClick={() => insertIntoComposer(mentionTag(p.alias))}
                    title={`Insert ${mentionTag(p.alias)} into composer`}
                  >
                    Mention
                  </button>
                )}
              </div>
            )
          })}
        </div>

        {selectedParticipant ? (
          <div className="panel" style={{ marginTop: 12 }}>
            <div className="panelTitle">Participant</div>
            <div className="fieldRow">
              <div className="fieldLabel">Alias</div>
              <input
                className="input"
                value={selectedParticipant.alias}
                onChange={(e) =>
                  updateParticipant(selectedParticipant.id, { alias: e.target.value })
                }
              />
            </div>

            {selectedParticipant.kind === 'agent' ? (
              <>
                <div className="fieldRow">
                  <div className="fieldLabel">
                    Model ID
                    {isFetchingModels ? ' (…)' : ''}
                    <button
                      type="button"
                      onClick={refreshModels}
                      style={{
                        marginLeft: 'auto',
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                        fontSize: '0.9em',
                        padding: '0 4px',
                      }}
                      title="Refresh models from Gateway"
                    >
                      ↻
                    </button>
                  </div>
                  <input
                    className="input"
                    list="model-list"
                    value={selectedParticipant.modelId ?? ''}
                    onChange={(e) =>
                      updateParticipant(selectedParticipant.id, { modelId: e.target.value })
                    }
                    placeholder="gpt-4.1"
                  />
                  <datalist id="model-list">
                    {availableModels.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                </div>
                <div className="fieldRow">
                  <div className="fieldLabel">Personality</div>
                  <textarea
                    className="input textarea"
                    value={selectedParticipant.personality ?? ''}
                    onChange={(e) =>
                      updateParticipant(selectedParticipant.id, { personality: e.target.value })
                    }
                    placeholder="Brief personality notes…"
                  />
                </div>
                <div className="fieldRow">
                  <div className="fieldLabel">Background</div>
                  <textarea
                    className="input textarea"
                    value={selectedParticipant.background ?? ''}
                    onChange={(e) =>
                      updateParticipant(selectedParticipant.id, { background: e.target.value })
                    }
                    placeholder="Background / context…"
                  />
                </div>
                <div className="fieldRow">
                  <div className="fieldLabel">Role</div>
                  <textarea
                    className="input textarea"
                    value={selectedParticipant.role ?? ''}
                    onChange={(e) =>
                      updateParticipant(selectedParticipant.id, { role: e.target.value })
                    }
                    placeholder="What is this agent responsible for?"
                  />
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        <div className="panel" style={{ marginTop: 12 }}>
          <div className="panelTitle">Gateway</div>
          <label className="fieldRowInline">
            <div className="fieldRowInlineLabel">
              <div className="fieldLabel">Use real LLM</div>
            </div>
            <input
              className="checkbox"
              type="checkbox"
              checked={settings.useRealLlm}
              onChange={(e) => setSettings((s) => ({ ...s, useRealLlm: e.target.checked }))}
            />
          </label>
          <label className="fieldRow">
            <div className="fieldLabel">Base URL</div>
            <input
              className="input"
              value={settings.gatewayBaseUrl}
              onChange={(e) => setSettings((s) => ({ ...s, gatewayBaseUrl: e.target.value }))}
              placeholder="https://gateway.example.com/v1"
            />
          </label>
          <label className="fieldRow">
            <div className="fieldLabel">API key (localStorage)</div>
            <input
              className="input"
              type="password"
              value={settings.gatewayApiKey}
              onChange={(e) => setSettings((s) => ({ ...s, gatewayApiKey: e.target.value }))}
              placeholder="sk-…"
            />
          </label>
          <div className="fieldRow">
            <button
              type="button"
              className="pillButton"
              onClick={refreshModels}
              disabled={isFetchingModels || !settings.gatewayBaseUrl}
              style={{ width: '100%' }}
            >
              {isFetchingModels ? 'Testing connection…' : 'Test Connection & Fetch Models'}
            </button>
            {modelFetchStatus.type !== 'idle' && modelFetchStatus.message ? (
              <div
                style={{
                  marginTop: 8,
                  padding: '6px 8px',
                  borderRadius: 4,
                  fontSize: '0.9em',
                  backgroundColor:
                    modelFetchStatus.type === 'success'
                      ? 'rgba(34, 197, 94, 0.1)'
                      : 'rgba(239, 68, 68, 0.1)',
                  color: modelFetchStatus.type === 'success' ? '#22c55e' : '#ef4444',
                }}
              >
                {modelFetchStatus.message}
              </div>
            ) : null}
          </div>
          <label className="fieldRow">
            <div className="fieldLabel">Admin alias (system prompt)</div>
            <input
              className="input"
              value={settings.adminAlias}
              onChange={(e) => setSettings((s) => ({ ...s, adminAlias: e.target.value }))}
              placeholder="You"
            />
          </label>
          <label className="fieldRowInline">
            <div className="fieldRowInlineLabel">
              <div className="fieldLabel">Admin-aware</div>
            </div>
            <input
              className="checkbox"
              type="checkbox"
              checked={settings.adminAware}
              onChange={(e) => setSettings((s) => ({ ...s, adminAware: e.target.checked }))}
            />
          </label>
        </div>
      </aside>

      <main className="main">
        <div ref={timelineRef} className="timeline">
          {messages.length === 0 ? (
            <div className="emptyHint">
              Send a message. To trigger agent replies, mention them like{' '}
              <span
                className="tagAt"
                onClick={() => insertIntoComposer(mentionTag('A'))}
              >
                @A
              </span>
              .
            </div>
          ) : null}

          {messages.map((m) => {
            const author = participantsById.get(m.authorId)
            return (
              <div key={m.id} id={`msg-${m.id}`} className="message">
                <div className="avatar" aria-hidden>
                  {initials(author?.alias ?? '?')}
                </div>
                <div>
                  <div className="messageHeader">
                    <span className="messageAlias">{author?.alias ?? '?'}</span>
                    <span className="messageTime">{formatTime(m.createdAtMs)}</span>
                    <span className="messageTime">#{m.id}</span>
                  </div>
                  <div className="messageBody">
                    {tokenizeMessageContent(m.content).map((t, idx) => {
                      if (t.type === 'text') return <span key={idx}>{t.text}</span>
                      if (t.type === 'at') {
                        return (
                          <span
                            key={idx}
                            className="tagAt"
                            onClick={() => insertIntoComposer(mentionTag(t.alias))}
                            title={`Insert ${mentionTag(t.alias)} into composer`}
                          >
                            @{t.alias}
                          </span>
                        )
                      }
                      return (
                        <span
                          key={idx}
                          className="tagQuote"
                          onClick={() => scrollToMessageId(t.messageId)}
                          title={`Jump to message ${t.messageId}`}
                        >
                          ↩︎ #{t.messageId}
                        </span>
                      )
                    })}
                    {m.status === 'streaming' ? (
                      <span style={{ opacity: 0.6 }}> ▍</span>
                    ) : null}
                    {m.status === 'error' ? (
                      <span style={{ opacity: 0.75 }}>
                        {' '}
                        (error: {m.error ?? 'unknown'})
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })}
        </div>

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault()
            if (!canSend) return
            appendMessage(user.id, composerText.trim())
            setComposerText('')
            closeMentionMenu()
          }}
        >
          <div className="composerInputWrap">
            {mentionState.open ? (
              <div className="mentionMenu" role="listbox" aria-label="Mentions">
                <div className="mentionMenuHeader">
                  Mention someone (type to filter, Enter to insert)
                </div>
                <div className="mentionMenuList">
                  {mentionSuggestions.length === 0 ? (
                    <div className="mentionItem">
                      <div className="avatar" aria-hidden>
                        ?
                      </div>
                      <div className="mentionItemMeta">
                        <div className="mentionItemAlias">No matches</div>
                        <div className="mentionItemDetail">
                          Keep typing an alias…
                        </div>
                      </div>
                      <div className="mentionItemKey" />
                    </div>
                  ) : (
                    mentionSuggestions.map((p, idx) => (
                      <div
                        key={p.id}
                        className={`mentionItem ${
                          idx === mentionState.highlightedIndex
                            ? 'mentionItemActive'
                            : ''
                        }`}
                        role="option"
                        aria-selected={idx === mentionState.highlightedIndex}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          pickMention(p.alias)
                        }}
                      >
                        <div className="avatar" aria-hidden>
                          {initials(p.alias)}
                        </div>
                        <div className="mentionItemMeta">
                          <div className="mentionItemAlias">@{p.alias}</div>
                          <div className="mentionItemDetail">{p.kind}</div>
                        </div>
                        <div className="mentionItemKey">
                          {idx === mentionState.highlightedIndex ? '↵' : ''}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              className="composerInput"
              value={composerText}
              onChange={(e) => {
                const nextText = e.target.value
                setComposerText(nextText)

                const cursor = e.target.selectionStart ?? nextText.length
                const active = findActiveMention(nextText, cursor)
                if (!active) {
                  closeMentionMenu()
                  return
                }
                setMentionState((prev) => {
                  const queryChanged = !prev.open || prev.query !== active.query
                  return {
                    open: true,
                    startIndex: active.startIndex,
                    query: active.query,
                    highlightedIndex:
                      prev.open && prev.startIndex === active.startIndex && !queryChanged
                        ? prev.highlightedIndex
                        : 0,
                  }
                })
              }}
              onKeyDown={(e) => {
                if (!mentionState.open) return
                if (e.key === 'Escape') {
                  e.preventDefault()
                  closeMentionMenu()
                  return
                }

                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setMentionState((prev) => {
                    if (!prev.open) return prev
                    const max = Math.max(mentionSuggestions.length - 1, 0)
                    return {
                      ...prev,
                      highlightedIndex: Math.min(prev.highlightedIndex + 1, max),
                    }
                  })
                  return
                }

                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMentionState((prev) => {
                    if (!prev.open) return prev
                    return { ...prev, highlightedIndex: Math.max(prev.highlightedIndex - 1, 0) }
                  })
                  return
                }

                if (e.key === 'Enter' && !e.shiftKey) {
                  if (mentionSuggestions.length === 0) return
                  e.preventDefault()
                  const pick =
                    mentionSuggestions[
                      Math.min(mentionState.highlightedIndex, mentionSuggestions.length - 1)
                    ]
                  if (pick) pickMention(pick.alias)
                }
              }}
              placeholder={`Type a message. Use @ to mention (inserts ${mentionTag('A')}).`}
            />
          </div>
          <button className="sendButton" type="submit" disabled={!canSend}>
            Send
          </button>
        </form>
      </main>
    </div>
  )
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    window.setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
  })
}

function sanitizeAgentReplyContent(raw: string, agentAlias: string): string {
  let out = raw
    .replace(/`<at>/g, '<at>')
    .replace(/<\/at>`/g, '</at>')
    .replace(/`<quote>/g, '<quote>')
    .replace(/<\/quote>`/g, '</quote>')

  if ((out.includes('<at>') || out.includes('<quote>')) && out.startsWith('`') && out.endsWith('`')) {
    out = out.slice(1, -1)
  }

  out = stripLeadingTag(out, mentionTag(agentAlias))

  return out
}

function stripLeadingTag(text: string, tag: string): string {
  const trimmedStart = text.trimStart()
  if (!trimmedStart.startsWith(tag)) return text
  const after = trimmedStart.slice(tag.length).trimStart()
  return after
}

function messagesScanKey(messages: Message[]): string {
  return messages.map((m) => `${m.id}:${m.status ?? 'done'}`).join('|')
}
