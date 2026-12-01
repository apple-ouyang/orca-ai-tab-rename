export const DEFAULT_API_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_MODEL = 'gpt-4o-mini'
export const DEFAULT_MAX_CJK_WIDTH = 14
export const DEFAULT_TIMEOUT_SECONDS = 25
export const MAX_PROMPT_BUDGET_CHARS = 24_000
export const HEAD_PROMPT_CHARS = 8_000
export const TAIL_PROMPT_CHARS = 16_000
const SHORT_USER_CONTEXT_THRESHOLD = 120
const MAX_ASSISTANT_EXCERPT_CHARS = 500

const PLACEHOLDER_TITLES = new Set([
  'new chat',
  'untitled',
  'chat',
  'terminal',
  'antigravity',
  'claude',
  'claude code',
  'codex',
  'pi',
  'grok',
  'droid',
  'devin',
  'dsh',
  'cursor',
  'kimi',
  'opencode',
  'mimo-code'
])

/**
 * Determine whether an API base URL targets loopback (local Ollama, LM Studio,
 * LiteLLM, or a local gateway) where an API key is typically optional.
 */
export function isLoopbackApiUrl(apiBaseUrl) {
  try {
    const parsed = new URL(String(apiBaseUrl || ''))
    const host = parsed.hostname.toLowerCase()
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    )
  } catch {
    return false
  }
}

/**
 * Compute visual width measured in CJK character units:
 * full-width / CJK / emoji = 1, ASCII / half-width = 0.5.
 */
export function cjkWidth(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return 0
  }
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x7f) {
      width += 0.5
    } else if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x1f300
    ) {
      width += 1
    } else {
      width += 0.5
    }
  }
  return width
}

/**
 * Strip leading attachment markers like `[Image #1]` and collapse whitespace.
 */
export function normalizePromptForComparison(text) {
  if (typeof text !== 'string') {
    return ''
  }
  return text
    .replace(/^(?:\s*\[(?:Image|File|Attachment)\s*#\d+\]\s*)+/giu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Remove inline `<think>...</think>` blocks, markdown wrappers, quotes,
 * leading `Title:` / `标题：` labels, and clamp cleanly to `maxCjkWidth`.
 */
export function sanitizeAndClampTitle(raw, maxCjkWidth = DEFAULT_MAX_CJK_WIDTH) {
  if (typeof raw !== 'string') {
    return null
  }
  const withoutThink = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/◁think▷[\s\S]*?◁\/think▷/giu, '')
    .trim()
  if (!withoutThink || /^<think>|^◁think▷/iu.test(withoutThink)) {
    return null
  }
  const firstLine = withoutThink
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) {
    return null
  }

  let title = firstLine.replace(/^#{1,6}\s*/u, '').trim()
  for (let i = 0; i < 6; i += 1) {
    const next = title
      .replace(/^(\*\*|__)(.*?)\1$/u, '$2')
      .replace(/^("|'|`)(.*?)\1$/u, '$2')
      .replace(/^\u201C(.*)\u201D$/u, '$1')
      .replace(/^\u2018(.*)\u2019$/u, '$1')
      .replace(/^「(.*)」$/u, '$1')
      .replace(/^《(.*)》$/u, '$1')
      .replace(/^(?:title|标题|標題|タイトル|제목)\s*[:：]\s*/iu, '')
      .trim()
    if (next === title) {
      break
    }
    title = next
  }

  title = title
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/[。，、；：.,;:!?！？]+$/u, '')
    .trim()

  if (!title) {
    return null
  }

  const limit = Number.isFinite(maxCjkWidth) && maxCjkWidth >= 4 ? maxCjkWidth : DEFAULT_MAX_CJK_WIDTH
  if (cjkWidth(title) <= limit) {
    return title
  }

  let acc = ''
  let width = 0
  for (const ch of title) {
    const nextWidth = width + cjkWidth(ch)
    if (nextWidth > limit) {
      break
    }
    acc += ch
    width = nextWidth
  }

  const nextChar = title.slice(acc.length)[0] ?? ''
  if (/[A-Za-z0-9]/.test(acc.slice(-1)) && /[A-Za-z0-9]/.test(nextChar)) {
    const lastSpace = acc.lastIndexOf(' ')
    if (lastSpace >= Math.floor(acc.length * 0.55)) {
      acc = acc.slice(0, lastSpace)
    }
  }

  const finalTitle = acc
    .replace(/[。，、；：.,;:!?！？\-\s]+$/u, '')
    .replace(/[与和及的了在把给为对并或等之與及的了把給為對並或等之のとにをはが]+$/u, '')
    .replace(/[。，、；：.,;:!?！？\-\s]+$/u, '')
    .trim()
  return finalTitle || null
}

/**
 * Join all non-empty user messages (preserving head 8K + tail 16K over 24K chars).
 * When `limited` is true (tool calls pushed early messages out of the read window) or
 * user messages are brief follow-ups, include condensed assistant replies and earlier
 * title context so the topic stays accurate.
 */
export function collectConversationPrompts(entries, options = {}) {
  const maxBudget = options.maxBudgetChars ?? MAX_PROMPT_BUDGET_CHARS
  const headChars = options.headChars ?? HEAD_PROMPT_CHARS
  const tailChars = options.tailChars ?? TAIL_PROMPT_CHARS
  const limited = Boolean(options.limited)
  const currentTitle = normalizePromptForComparison(options.currentTitle ?? '')
  const list = Array.isArray(entries) ? entries : []

  const userMessages = []
  const assistantMessages = []
  for (const entry of list) {
    if (!entry || entry.kind !== 'message' || typeof entry.text !== 'string') {
      continue
    }
    const cleaned = normalizePromptForComparison(entry.text)
    if (!cleaned) {
      continue
    }
    if (entry.role === 'user') {
      userMessages.push(cleaned)
    } else if (entry.role === 'assistant') {
      assistantMessages.push(cleaned)
    }
  }

  const sections = []
  const userTotalChars = userMessages.reduce((sum, msg) => sum + msg.length, 0)
  const needsExtraContext =
    userMessages.length === 0 ||
    limited ||
    userTotalChars < SHORT_USER_CONTEXT_THRESHOLD

  if (limited && currentTitle && !PLACEHOLDER_TITLES.has(currentTitle.toLowerCase())) {
    sections.push(`Earlier title context: ${currentTitle}`)
  }

  if (userMessages.length > 0) {
    sections.push(userMessages.join('\n\n'))
  }

  if (needsExtraContext && assistantMessages.length > 0) {
    const excerpts = assistantMessages
      .slice(-4)
      .map((msg) =>
        msg.length > MAX_ASSISTANT_EXCERPT_CHARS
          ? `${msg.slice(0, MAX_ASSISTANT_EXCERPT_CHARS).trimEnd()}…`
          : msg
      )
    sections.push(`Assistant summary context:\n${excerpts.join('\n\n')}`)
  }

  if (sections.length === 0) {
    return { text: '', firstUserPrompt: '', userMessageCount: 0 }
  }

  let joined = sections.join('\n\n')
  if (joined.length > maxBudget) {
    const marker = '\n\n[...]\n\n'
    const available = Math.max(0, maxBudget - marker.length)
    const headLen = Math.min(headChars, Math.floor(available / 3))
    const tailLen = Math.max(0, available - headLen)
    const head = joined.slice(0, headLen).trimEnd()
    const tail = joined.slice(joined.length - tailLen).trimStart()
    joined = `${head}${marker}${tail}`
  }

  return {
    text: joined,
    firstUserPrompt: userMessages[0] ?? '',
    userMessageCount: userMessages.length
  }
}

/**
 * Determine whether `currentTitle` is still an automatic placeholder or raw first-prompt
 * truncation, so first-message auto-title never overwrites a customized title.
 */
export function looksLikeRawPromptTitle(currentTitle, firstUserPrompt) {
  const normalizedTitle = normalizePromptForComparison(currentTitle ?? '')
  if (!normalizedTitle) {
    return true
  }
  if (PLACEHOLDER_TITLES.has(normalizedTitle.toLowerCase())) {
    return true
  }

  const normalizedPrompt = normalizePromptForComparison(firstUserPrompt ?? '')
  if (!normalizedPrompt) {
    return false
  }
  if (normalizedTitle === normalizedPrompt) {
    return true
  }

  const strippedEllipsis = normalizedTitle.replace(/(?:\u2026|\.{3})$/u, '').trim()
  if (strippedEllipsis.length >= 6 && normalizedPrompt.startsWith(strippedEllipsis)) {
    return true
  }
  if (normalizedTitle.length >= 10 && normalizedPrompt.startsWith(normalizedTitle)) {
    return true
  }

  return false
}

export function buildTitleGenerationMessages(promptsText, maxCjkWidth = DEFAULT_MAX_CJK_WIDTH) {
  const asciiLimit = Math.round(maxCjkWidth * 2)
  const system = [
    'You generate concise tab titles for coding agent conversations.',
    'Write an actionable task label: requested operation + concrete target + strongest distinguishing anchor (sentence case for Latin scripts).',
    'Write the title in the same language the user messages are written in. Do not translate the title into another language.',
    `Keep the title short: at most ${maxCjkWidth} CJK characters (aim for 8-10), or an English/Latin title of similar width (about ${asciiLimit} characters); it appears in a narrow tab strip.`,
    'Preserve explicit identifiers such as PR/issue numbers, filenames, commands, or product names when they distinguish the task.',
    'When the conversation has multiple user turns and evolved to a newer concrete task, reflect the main or current focus accurately.',
    'Output ONLY the title text on a single line, with no quotes, markdown, numbering, or explanation.'
  ].join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: `Conversation context:\n${promptsText}` }
  ]
}

export function normalizeModelsEndpoint(apiBaseUrl = DEFAULT_API_BASE_URL) {
  const base = String(apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/u, '')
  if (base.endsWith('/chat/completions')) {
    return `${base.slice(0, -'/chat/completions'.length)}/models`
  }
  if (base.endsWith('/models')) {
    return base
  }
  return `${base}/models`
}

export async function fetchAvailableModels(options = {}) {
  const {
    apiBaseUrl = DEFAULT_API_BASE_URL,
    apiKey = '',
    timeoutMs = 5_000,
    fetchImpl = globalThis.fetch
  } = options

  if (typeof fetchImpl !== 'function') {
    return []
  }

  const url = normalizeModelsEndpoint(apiBaseUrl)
  const headers = {}
  if (apiKey && typeof apiKey === 'string' && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
    if (!response.ok) {
      return []
    }
    const payload = await response.json()
    const rawList = Array.isArray(payload?.data) ? payload.data : []
    const seen = new Set()
    const models = []
    for (const item of rawList) {
      const id = typeof item?.id === 'string' ? item.id.trim() : ''
      if (!id || seen.has(id)) {
        continue
      }
      seen.add(id)
      const displayName =
        typeof item?.display_name === 'string' && item.display_name.trim()
          ? item.display_name.trim()
          : typeof item?.name === 'string' && item.name.trim()
            ? item.name.trim()
            : ''
      models.push({
        id,
        label: displayName && displayName !== id ? `${displayName} (${id})` : id,
        priority: id.startsWith('auto/') ? 0 : id.startsWith('group/') ? 1 : 2
      })
    }
    models.sort((a, b) => a.priority - b.priority)
    return models.map(({ id, label }) => ({ id, label }))
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

export async function generateTitleWithOpenAI(options) {
  const {
    apiBaseUrl = DEFAULT_API_BASE_URL,
    model = DEFAULT_MODEL,
    promptsText,
    maxCjkWidth = DEFAULT_MAX_CJK_WIDTH,
    timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000,
    apiKey = '',
    fetchImpl = globalThis.fetch
  } = options

  if (typeof promptsText !== 'string' || promptsText.trim().length === 0) {
    throw new Error('No conversation messages available to summarize.')
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable in this Node runtime.')
  }

  const base = String(apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/u, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey && typeof apiKey === 'string' && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: buildTitleGenerationMessages(promptsText, maxCjkWidth),
        temperature: 0.2,
        max_tokens: 1024
      })
    })
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`Title generation timed out after ${Math.round(timeoutMs / 1000)}s`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '')
    const snippet = bodyText.trim().slice(0, 180)
    throw new Error(`Title API returned HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`)
  }

  const payload = await response.json()
  const choice = payload?.choices?.[0]
  const rawContent = choice?.message?.content
  const title = sanitizeAndClampTitle(rawContent, maxCjkWidth)
  if (!title) {
    if (choice?.finish_reason === 'length') {
      throw new Error('Title model exhausted max_tokens before emitting a title.')
    }
    throw new Error('Title model returned an empty or unusable title.')
  }
  return title
}
