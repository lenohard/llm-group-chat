export type OpenAIChatMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type StreamChatOptions = {
  baseUrl: string
  apiKey?: string
  model: string
  messages: OpenAIChatMessage[]
  signal?: AbortSignal
  onDelta: (delta: string) => void
}

type ChatCompletionResponse = {
  choices?: Array<{
    message?: { content?: string }
  }>
}

type ChatCompletionStreamChunk = {
  choices?: Array<{
    delta?: { content?: string }
  }>
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url
}

function normalizeOpenAIBaseUrl(baseUrl: string): { base: string; hasV1: boolean } {
  const base = stripTrailingSlash(baseUrl.trim())
  if (!base) return { base: '', hasV1: false }
  const hasV1 = base.endsWith('/v1')
  return { base, hasV1 }
}

export async function streamChatCompletion(opts: StreamChatOptions): Promise<string> {
  const { base, hasV1 } = normalizeOpenAIBaseUrl(opts.baseUrl)
  if (!base) throw new Error('Missing baseUrl')
  const endpoint = hasV1 ? `${base}/chat/completions` : `${base}/v1/chat/completions`

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.apiKey && opts.apiKey.trim()) {
    headers.authorization = `Bearer ${opts.apiKey.trim()}`
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      stream: true,
    }),
    signal: opts.signal,
  })

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    throw new Error(`LLM request failed (${res.status}): ${bodyText || res.statusText}`)
  }

  const contentType = res.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    const json = (await res.json()) as ChatCompletionResponse
    const content: string | undefined = json.choices?.[0]?.message?.content
    if (!content) return ''
    opts.onDelta(content)
    return content
  }

  const reader = res.body?.getReader()
  if (!reader) throw new Error('Missing response body')

  const decoder = new TextDecoder()
  let buffer = ''
  let full = ''

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    for (;;) {
      const lineEnd = buffer.indexOf('\n')
      if (lineEnd < 0) break
      const rawLine = buffer.slice(0, lineEnd).trimEnd()
      buffer = buffer.slice(lineEnd + 1)
      const line = rawLine.trim()
      if (!line) continue
      if (!line.startsWith('data:')) continue

      const data = line.slice('data:'.length).trim()
      if (data === '[DONE]') return full

      let parsed: unknown
      try {
        parsed = JSON.parse(data)
      } catch {
        continue
      }

      const chunk = parsed as ChatCompletionStreamChunk
      const delta: string | undefined = chunk.choices?.[0]?.delta?.content
      if (typeof delta === 'string' && delta.length > 0) {
        full += delta
        opts.onDelta(delta)
      }
    }
  }

  return full
}

export type Model = {
  id: string
  object: 'model'
  created: number
  owned_by: string
}

type ModelListResponse = {
  object: 'list'
  data: Model[]
}

export async function fetchModels(baseUrl: string, apiKey?: string): Promise<Model[]> {
  const { base, hasV1 } = normalizeOpenAIBaseUrl(baseUrl)
  if (!base) throw new Error('Missing baseUrl')
  const endpoint = hasV1 ? `${base}/models` : `${base}/v1/models`

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (apiKey && apiKey.trim()) {
    headers.authorization = `Bearer ${apiKey.trim()}`
  }

  const res = await fetch(endpoint, {
    method: 'GET',
    headers,
  })

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    throw new Error(`Failed to fetch models (${res.status}): ${bodyText || res.statusText}`)
  }

  const json = (await res.json()) as ModelListResponse
  return json.data || []
}
