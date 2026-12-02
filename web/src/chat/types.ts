export type ParticipantKind = 'user' | 'agent'

export type Participant = {
  id: string
  kind: ParticipantKind
  alias: string
  avatar?: string
  modelId?: string
  personality?: string
  background?: string
  role?: string
}

export type Message = {
  id: string
  authorId: string
  createdAtMs: number
  content: string
  status?: 'streaming' | 'done' | 'error'
  error?: string
}

export type AgentRuntime = {
  generating: boolean
  dirtyTrigger: boolean
  lastCheckedMessageIndex: number
  lastContextMessageIndex: number
  pendingStreamMessageIds: string[]
  generationNonce: number
}
