export type TagToken =
  | { type: 'text'; text: string }
  | { type: 'at'; alias: string }
  | { type: 'quote'; messageId: string }

const TAG_REGEX = /<at>(.*?)<\/at>|<quote>(.*?)<\/quote>/g

export function tokenizeMessageContent(content: string): TagToken[] {
  const tokens: TagToken[] = []
  let cursor = 0

  for (;;) {
    const match = TAG_REGEX.exec(content)
    if (!match) break

    const matchIndex = match.index
    if (matchIndex > cursor) {
      tokens.push({ type: 'text', text: content.slice(cursor, matchIndex) })
    }

    const atAlias = match[1]
    const quoteId = match[2]
    if (typeof atAlias === 'string' && atAlias.length > 0) {
      tokens.push({ type: 'at', alias: atAlias })
    } else if (typeof quoteId === 'string' && quoteId.length > 0) {
      tokens.push({ type: 'quote', messageId: quoteId })
    } else {
      tokens.push({ type: 'text', text: match[0] ?? '' })
    }

    cursor = matchIndex + match[0].length
  }

  if (cursor < content.length) {
    tokens.push({ type: 'text', text: content.slice(cursor) })
  }

  if (tokens.length === 0) return [{ type: 'text', text: content }]
  return tokens
}

export function mentionTag(alias: string): string {
  return `<at>${alias}</at>`
}

export function quoteTag(messageId: string): string {
  return `<quote>${messageId}</quote>`
}

