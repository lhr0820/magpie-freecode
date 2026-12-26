export const UPSTREAM_PROMPT_LIMIT = 16_000
export const MAX_PROMPT_CHARS = 15_900

const TRUNCATION_MARK = "\n\n[... context truncated by magpie-freecode ...]\n\n"
const OMITTED_HISTORY_MARK = "[... earlier conversation omitted by magpie-freecode ...]"

export function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (!part || (part.type && part.type !== "text")) return ""
      return typeof part.text === "string" ? part.text : ""
    })
    .join("")
}

function safeHeadEnd(text, end) {
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) return end - 1
  return end
}

function safeTailStart(text, start) {
  if (start > 0 && start < text.length && /[\uDC00-\uDFFF]/.test(text[start])) return start + 1
  return start
}

export function clipMiddle(text, maxChars) {
  const source = String(text ?? "")
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0))
  if (limit <= 0) return ""
  if (source.length <= limit) return source
  if (limit <= TRUNCATION_MARK.length) {
    return source.slice(0, safeHeadEnd(source, Math.min(limit, source.length)))
  }
  const room = limit - TRUNCATION_MARK.length
  const rawHead = Math.ceil(room * 0.65)
  const head = safeHeadEnd(source, rawHead)
  const tail = room - rawHead
  const tailStart = safeTailStart(source, source.length - tail)
  return `${source.slice(0, head)}${TRUNCATION_MARK}${source.slice(tailStart)}`
}

function formatPromptMessage(message) {
  const text = contentText(message?.content)
  if (!text) return null
  if (message.role === "system") return `[system]\n${text}`
  if (message.role === "user") return text
  if (message.role === "assistant") return `[assistant]\n${text}`
  return `[${message.role}]\n${text}`
}

function promptTooLong(message) {
  const error = new Error(message)
  error.name = "FreecodePromptError"
  error.status = 400
  error.code = "prompt_too_long"
  return error
}

export function promptOf(messages) {
  const entries = (messages || [])
    .map((message) => ({ role: message?.role || "user", text: formatPromptMessage(message) }))
    .filter((entry) => entry.text)
  if (!entries.length) return ""

  const whole = entries.map((entry) => entry.text).join("\n\n")
  if (whole.length <= MAX_PROMPT_CHARS) return whole

  let lastUser = -1
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].role === "user") {
      lastUser = index
      break
    }
  }

  if (lastUser === -1) {
    if (entries.length === 1) return clipMiddle(entries[0].text, MAX_PROMPT_CHARS)
    lastUser = entries.length - 1
  }

  const tailText = entries
    .slice(lastUser)
    .map((entry) => entry.text)
    .join("\n\n")
  if (tailText.length > MAX_PROMPT_CHARS) {
    throw promptTooLong(
      `freecode 单次请求必须少于 ${UPSTREAM_PROMPT_LIMIT.toLocaleString("en-US")} 字符；` +
        `最新对话已有 ${tailText.length} 字符，请精简后重试`,
    )
  }

  const prior = entries.slice(0, lastUser)
  const systemText = prior
    .filter((entry) => entry.role === "system")
    .map((entry) => entry.text)
    .join("\n\n")
  const history = prior.filter((entry) => entry.role !== "system")
  const historyBudget = history.length ? OMITTED_HISTORY_MARK.length + 2 : 0
  const fittedLimit = MAX_PROMPT_CHARS - historyBudget
  if (tailText.length > fittedLimit) return tailText

  const before = []
  if (systemText) {
    const room = Math.max(0, fittedLimit - tailText.length - 2)
    const systemLimit = history.length ? Math.min(8000, room) : room
    const fittedSystem = clipMiddle(systemText, systemLimit)
    if (fittedSystem) before.push(fittedSystem)
  }

  let omitted = false
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const candidate = history[index].text
    const rendered = [...before, candidate, tailText].filter(Boolean).join("\n\n")
    if (rendered.length <= fittedLimit) {
      before.unshift(candidate)
      continue
    }
    omitted = true
    const usedElsewhere = [...before, tailText].filter(Boolean).join("\n\n").length
    const available = fittedLimit - usedElsewhere - 2
    if (available >= 400) before.unshift(clipMiddle(candidate, available))
    break
  }

  if (omitted) before.unshift(OMITTED_HISTORY_MARK)
  const result = [...before, tailText].filter(Boolean).join("\n\n")
  return result.length <= MAX_PROMPT_CHARS ? result : tailText
}
