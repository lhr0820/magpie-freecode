// freecode.sh — magpie provider plugin
//
// freecode 是一个「无 API key」的免费编码代理：所有模型调用都走它自己的
// workspace 后端（auth.freecode.sh），鉴权是浏览器登录后的 httpOnly 会话
// cookie。本插件把它接进 magpie：
//
//   登录：粘贴从浏览器复制的 Cookie 请求头（__Secure-freecode.session_token），
//         通过 `magpie plugin login freecode` 完成。
//   模型：free（DeepSeek 4.1 Flash 12-14）、muse-ember（Muse Ember 1.1）。
//   请求：OpenAI Chat Completions 请求 → 本地压缩上下文 →
//         每个账号复用一个基础项目，每个 Magpie 会话映射项目内独立 chat →
//         POST .../chats/{chat}/prompt → 轮询 chat 详情 → 回写 OpenAI 格式结果。
//
// 实测接口（2026-12-26）：
//   GET  /api/auth/get-session              → { session:{id,expiresAt}, user:{id,name,email} }
//   GET  /api/workspace/funded-models       → { models:[{id,label}], defaultModel }
//   GET  /api/workspace/projects            → 项目列表
//   POST /api/workspace/projects            → { readablePreviewHost:true, id, name }
//   POST /api/workspace/projects/{id}/chats → 在基础项目内创建独立 chat
//   POST /api/workspace/projects/{id}/chats/{chat}/prompt
//        body { text, operationId, fundedModel, plugins? } → 202 Accepted
//   GET  /api/workspace/projects/{id}/chats/{chat} → 会话详情（messages、busy）
//   POST /api/workspace/projects/{id}/chats/{chat}/cancel → 停止本插件发起的 turn
//   GET  /api/workspace/usage?view=today    → 额度
//
// 注意：freecode 的 prompt 只确认入队，回复要从项目 messages 轮询取得；
// 本插件把完整回复包装成 OpenAI 的 chat.completion 或 chat.completion.chunk。

import { createHash } from "node:crypto"
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { contentText, promptOf } from "./src/prompt.mjs"

const PROVIDER = "freecode"
const AUTH_HOST = "https://auth.freecode.sh"
const SITE = "https://freecode.sh"
const SESSION_COOKIE = "__Secure-freecode.session_token"
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
const PROMPT_TIMEOUT_MS = 10 * 60 * 1000
const POLL_INTERVAL_MS = Math.max(20, Number(process.env.MAGPIE_FREECODE_POLL_MS) || 1500)
const BUSY_RETRY_INITIAL_MS = Math.max(20, Number(process.env.MAGPIE_FREECODE_BUSY_RETRY_MS) || 1000)
const BUSY_RETRY_MAX_MS = 5000
const PROJECT_NAME = "magpie-freecode chat"
const STATE_FILE_NAME = "plugin-store-freecode.json"
const STATE_LOCK_TIMEOUT_MS = 30_000
const turnQueues = new Map()
const validatedBaseProjects = new Set()

class FreecodeHttpError extends Error {
  constructor(message, status = 0, code = "") {
    super(message)
    this.name = "FreecodeHttpError"
    this.status = status
    this.code = code
  }
}

const MODELS = {
  free: {
    name: "DeepSeek 4.1 Flash 12-14",
    limit: { context: 4096, output: 4096 },
    reasoning: false,
    tool_call: false,
    attachment: false,
    free: true,
  },
  "muse-ember": {
    name: "Muse Ember 1.1",
    limit: { context: 4096, output: 4096 },
    reasoning: true,
    tool_call: false,
    attachment: true,
    free: true,
  },
}

// ── 会话 cookie ───────────────────────────────────────────────────────────────

// magpie 把登录态保存在 auth.access（oauth）或 auth.key（api）；
// 这里两种都视作「整串 Cookie 请求头」。裸值会自动补上当前 Cookie 名。
function normalizeCookie(raw) {
  let text = String(raw ?? "").trim()
  if (!text) return ""
  if (/^cookie\s*:/i.test(text)) text = text.replace(/^cookie\s*:\s*/i, "")
  if (/^[\[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text)
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.cookies)
          ? parsed.cookies
          : null
      if (items) {
        return items
          .filter((item) => item && typeof item.name === "string" && typeof item.value === "string")
          .map((item) => `${item.name}=${item.value}`)
          .join("; ")
      }
    } catch {}
  }
  if (/[;\n]/.test(text) || /=/.test(text)) {
    return text
      .split(/[;\n]/)
      .map((p) => p.trim())
      .filter((p) => p.includes("="))
      .join("; ")
  }
  return `${SESSION_COOKIE}=${text}`
}

// ── 简单 HTTP 助手（fetch，带 cookie，跟随重定向） ───────────────────────────

async function httpRequest(url, { method = "GET", headers = {}, body, signal, redirect = 3 } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      accept: "application/json",
      "user-agent": UA,
      origin: SITE,
      referer: `${SITE}/app`,
      ...headers,
    },
    body,
    signal,
    redirect: redirect > 0 ? "follow" : "manual",
  })
  return res
}

async function jsonOf(res) {
  const text = await res.text()
  try {
    return { ok: res.ok, status: res.status, json: JSON.parse(text), text }
  } catch {
    return { ok: res.ok, status: res.status, json: null, text }
  }
}

function cookieHeaders(cookie, extra = {}) {
  return {
    cookie: normalizeCookie(cookie),
    ...extra,
  }
}

// magpie 存登录态有两种形态：oauth {access} 与 api {key}；统一取 Cookie 串
function cookieOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  if (typeof auth.access === "string" && auth.access) return auth.access
  if (typeof auth.key === "string" && auth.key) return auth.key
  return ""
}

// ── 认证 ──────────────────────────────────────────────────────────────────────

async function sessionOf(cookie, signal) {
  const res = await httpRequest(`${AUTH_HOST}/api/auth/get-session`, {
    headers: cookieHeaders(cookie),
    signal,
  })
  const { json } = await jsonOf(res)
  if (!res.ok || !json) throw new Error(`freecode 会话无效（HTTP ${res.status}）`)
  if (!json.session || !json.user) throw new Error("freecode Cookie 已失效，请重新从浏览器复制")
  return json
}

async function modelsOf(cookie, signal) {
  const res = await httpRequest(`${AUTH_HOST}/api/workspace/funded-models?launches=1`, {
    headers: cookieHeaders(cookie),
    signal,
  })
  const { json } = await jsonOf(res)
  if (!res.ok || !json || !Array.isArray(json.models)) throw new Error(`获取 freecode 模型列表失败（HTTP ${res.status}）`)
  return json
}

async function usageOf(cookie, signal) {
  const res = await httpRequest(`${AUTH_HOST}/api/workspace/usage?view=today`, {
    headers: cookieHeaders(cookie),
    signal,
  })
  const { json } = await jsonOf(res)
  if (!res.ok || !json) return null
  return json
}

// ── 项目与对话 ────────────────────────────────────────────────────────────────

function hashText(value) {
  return createHash("sha256").update(String(value)).digest("hex")
}

function accountStorageKey(auth, cookie) {
  const seed =
    auth?.uid ||
    auth?.metadata?.uid ||
    auth?.accountId ||
    auth?.metadata?.email ||
    auth?.metadata?.name ||
    normalizeCookie(cookie)
  return hashText(`freecode:${seed}`).slice(0, 24)
}

function stateDir() {
  return process.env.MAGPIE_FREECODE_STATE_DIR || join(homedir(), ".cache", "magpie")
}

function stateFilePath() {
  return join(stateDir(), STATE_FILE_NAME)
}

function emptyState() {
  return { version: 1, accounts: {} }
}

async function readState() {
  try {
    const raw = JSON.parse(await readFile(stateFilePath(), "utf8"))
    if (raw?.version === 1 && raw.accounts && typeof raw.accounts === "object") return raw
  } catch (error) {
    if (error?.code !== "ENOENT") {
      if (error instanceof SyntaxError) return emptyState()
      throw error
    }
  }
  return emptyState()
}

async function writeState(state) {
  await mkdir(stateDir(), { recursive: true })
  const file = stateFilePath()
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    await chmod(temp, 0o600)
  } catch {}
  try {
    await rename(temp, file)
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "EPERM") {
      await unlink(file).catch(() => {})
      await rename(temp, file)
    } else {
      await unlink(temp).catch(() => {})
      throw error
    }
  }
}

async function withStateFileLock(task) {
  await mkdir(stateDir(), { recursive: true })
  const lockPath = `${stateFilePath()}.lock`
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS
  let handle
  while (!handle) {
    try {
      handle = await open(lockPath, "wx", 0o600)
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > STATE_LOCK_TIMEOUT_MS * 2) await unlink(lockPath).catch(() => {})
      } catch {}
      if (Date.now() >= deadline) {
        throw new FreecodeHttpError("freecode 本地会话状态锁等待超时", 503, "state_lock_timeout")
      }
      await sleep(100)
      continue
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }))
    } catch (error) {
      await handle.close().catch(() => {})
      handle = null
      await unlink(lockPath).catch(() => {})
      throw error
    }
  }
  try {
    return await task()
  } finally {
    try {
      await handle.close()
    } catch {}
    await unlink(lockPath).catch(() => {})
  }
}

async function createProject(cookie, title, signal) {
  const id = crypto.randomUUID()
  const name = String(title ?? "").trim().slice(0, 60) || PROJECT_NAME
  const res = await httpRequest(`${AUTH_HOST}/api/workspace/projects`, {
    method: "POST",
    headers: cookieHeaders(cookie, { "content-type": "application/json" }),
    body: JSON.stringify({ readablePreviewHost: true, id, name }),
    signal,
  })
  const { json, text } = await jsonOf(res)
  if (!res.ok) {
    throw new FreecodeHttpError(
      `freecode 新建项目失败（HTTP ${res.status}）：${errorDetail(text, json)}`,
      res.status,
      json?.code || "",
    )
  }
  const project = json?.project || json?.data || json
  const projectId = (project && typeof project === "object" && project.id) || json?.id || id
  return {
    ...(project && typeof project === "object" ? project : {}),
    id: projectId,
  }
}

async function createChat(cookie, projectId, signal) {
  const clientId = crypto.randomUUID()
  const res = await httpRequest(
    `${AUTH_HOST}/api/workspace/projects/${encodeURIComponent(projectId)}/chats`,
    {
      method: "POST",
      headers: cookieHeaders(cookie, { "content-type": "application/json" }),
      body: JSON.stringify({ id: clientId }),
      signal,
    },
  )
  const { json, text } = await jsonOf(res)
  if (!res.ok || !json?.id) {
    throw new FreecodeHttpError(
      `freecode 新建会话失败（HTTP ${res.status}）：${errorDetail(text, json) || "响应缺少会话 ID"}`,
      res.status,
      json?.code || "",
    )
  }
  return json
}

async function verifyBaseProject(cookie, accountKey, projectId, signal) {
  const cacheKey = `${accountKey}:${projectId}`
  if (validatedBaseProjects.has(cacheKey)) return true
  try {
    const detail = await projectMessages(cookie, projectId, signal)
    if (detail?.archived === true) return false
    validatedBaseProjects.add(cacheKey)
    return true
  } catch (error) {
    if ([403, 404, 410].includes(error?.status)) return false
    throw error
  }
}

async function resolveBaseProject(cookie, accountKey, signal) {
  return withStateFileLock(async () => {
    const state = await readState()
    const account = (state.accounts[accountKey] ||= { chats: {} })
    account.chats ||= {}
    const existing = account.baseProjectId ? String(account.baseProjectId) : ""
    if (existing && (await verifyBaseProject(cookie, accountKey, existing, signal))) return existing

    if (existing) {
      delete account.baseProjectId
      account.updatedAt = Date.now()
      state.updatedAt = Date.now()
      await writeState(state)
    }

    const project = await createProject(cookie, PROJECT_NAME, signal)
    account.baseProjectId = String(project.id)
    account.updatedAt = Date.now()
    state.updatedAt = Date.now()
    await writeState(state)
    validatedBaseProjects.add(`${accountKey}:${project.id}`)
    return account.baseProjectId
  })
}

function sessionKeyOf(sessionId) {
  return hashText(`session:${sessionId}`).slice(0, 32)
}

async function resolveSessionChat(cookie, accountKey, baseProjectId, sessionId, signal) {
  if (!sessionId) {
    const chat = await createChat(cookie, baseProjectId, signal)
    return { chatId: String(chat.id), sessionKey: null, saved: null }
  }

  const sessionKey = sessionKeyOf(sessionId)
  return withStateFileLock(async () => {
    const state = await readState()
    const account = (state.accounts[accountKey] ||= { chats: {} })
    account.chats ||= {}
    const existing = account.chats[sessionKey]
    if (existing?.chatId) {
      return { chatId: String(existing.chatId), sessionKey, saved: existing }
    }

    const chat = await createChat(cookie, baseProjectId, signal)
    const saved = {
      chatId: String(chat.id),
      messageCount: 0,
      transcriptDigest: "",
      lastReplyDigest: "",
      updatedAt: Date.now(),
    }
    account.chats[sessionKey] = saved
    account.updatedAt = Date.now()
    state.updatedAt = Date.now()
    await writeState(state)
    return { chatId: saved.chatId, sessionKey, saved }
  })
}

async function forgetSessionChat(accountKey, sessionKey, chatId) {
  if (!sessionKey) return
  await withStateFileLock(async () => {
    const state = await readState()
    const account = state.accounts[accountKey]
    const entry = account?.chats?.[sessionKey]
    if (!entry || String(entry.chatId) !== String(chatId)) return
    delete account.chats[sessionKey]
    account.updatedAt = Date.now()
    state.updatedAt = Date.now()
    await writeState(state)
  })
}

async function rememberChatProgress(accountKey, sessionKey, chatId, messages, result) {
  if (!sessionKey) return
  await withStateFileLock(async () => {
    const state = await readState()
    const account = state.accounts[accountKey]
    const entry = account?.chats?.[sessionKey]
    if (!entry || String(entry.chatId) !== String(chatId)) return
    entry.messageCount = messages.length
    entry.transcriptDigest = transcriptDigest(messages)
    entry.lastReplyDigest = hashText(result.reply)
    entry.updatedAt = Date.now()
    account.updatedAt = Date.now()
    state.updatedAt = Date.now()
    await writeState(state)
  })
}

function transcriptDigest(messages) {
  return hashText(JSON.stringify((messages || []).map((message) => [message?.role, message?.content])))
}

function selectMessagesForChat(messages, saved) {
  if (!saved || !saved.messageCount || !saved.transcriptDigest) return messages
  if (messages.length <= saved.messageCount) return messages
  if (transcriptDigest(messages.slice(0, saved.messageCount)) !== saved.transcriptDigest) return messages

  let tail = messages.slice(saved.messageCount)
  if (
    tail[0]?.role === "assistant" &&
    saved.lastReplyDigest &&
    hashText(contentText(tail[0].content)) === saved.lastReplyDigest
  ) {
    tail = tail.slice(1)
  }
  return tail.length ? tail : messages
}

async function releaseBaseProject(accountKey, projectId) {
  validatedBaseProjects.delete(`${accountKey}:${projectId}`)
  await withStateFileLock(async () => {
    const state = await readState()
    const account = state.accounts[accountKey]
    if (!account || String(account.baseProjectId) !== String(projectId)) return
    delete account.baseProjectId
    account.updatedAt = Date.now()
    state.updatedAt = Date.now()
    await writeState(state)
  })
}

function normalizeModel(raw) {
  const value = String(raw || "muse-ember").trim()
  const id = value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw new FreecodeHttpError(`无效的 freecode 模型 ID：${value}`, 400, "invalid_model")
  }
  return id
}

function defaultModels() {
  return Object.fromEntries(
    Object.entries(MODELS).map(([id, model]) => [
      id,
      {
        id,
        name: model.name,
        limit: model.limit,
        reasoning: model.reasoning,
        tool_call: model.tool_call,
        attachment: model.attachment,
        free: model.free,
      },
    ]),
  )
}

// freecode 的 prompt 接口只回 202 {accepted, submittedPrompt.id}，真正的回复要
// 轮询会话详情（GET /projects/{id}/chats/{chat}）的 messages：
// assistant 消息带 content:[{type:"text",text}]。
// 实测 2026-12-25：prompt → 202 acceptedAt，随后 busy=false，messages 末尾出现 assistant。

// 从一条消息里取 assistant 文本（content 可能是数组或字符串）
function textOfMessage(m) {
  if (!m || typeof m !== "object") return ""
  const c = m.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) {
    return c
      .map((part) => {
        if (typeof part === "string") return part
        if (!part || (part.type && part.type !== "text")) return ""
        return typeof part.text === "string" ? part.text : ""
      })
      .join("")
  }
  if (typeof m.text === "string") return m.text
  return ""
}

async function projectMessages(cookie, projectId, signal) {
  const res = await httpRequest(`${AUTH_HOST}/api/workspace/projects/${encodeURIComponent(projectId)}`, {
    headers: cookieHeaders(cookie),
    signal,
  })
  const { json, text } = await jsonOf(res)
  if (!res.ok || !json) {
    throw new FreecodeHttpError(
      `读取 freecode 项目失败（HTTP ${res.status}）：${errorDetail(text, json) || "响应不可解析"}`,
      res.status,
      json?.code || "",
    )
  }
  return json
}

async function chatMessages(cookie, projectId, chatId, signal) {
  const res = await httpRequest(
    `${AUTH_HOST}/api/workspace/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}`,
    {
      headers: cookieHeaders(cookie),
      signal,
    },
  )
  const { json, text } = await jsonOf(res)
  if (!res.ok || !json) {
    throw new FreecodeHttpError(
      `读取 freecode 会话失败（HTTP ${res.status}）：${errorDetail(text, json) || "响应不可解析"}`,
      res.status,
      json?.code || "",
    )
  }
  return json
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(t)
      reject(new DOMException("aborted", "AbortError"))
    }, { once: true })
  })
}

function waitForPromise(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"))
    const onAbort = () => reject(new DOMException("aborted", "AbortError"))
    signal?.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal?.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal?.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

async function withTurnLock(key, signal, task) {
  const previous = turnQueues.get(key) || Promise.resolve()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const tail = previous.then(
    () => gate,
    () => gate,
  )
  turnQueues.set(key, tail)
  try {
    await waitForPromise(previous, signal)
    return await task()
  } finally {
    release()
    tail.then(() => {
      if (turnQueues.get(key) === tail) turnQueues.delete(key)
    })
  }
}

function errorDetail(text, json) {
  return String(json?.message || json?.error || text || "").trim().slice(0, 300)
}

function isWorkspaceBusy(status, text, json) {
  if (status !== 409) return false
  return json?.code === "workspace_turn_busy" || /workspace_turn_busy|still running/i.test(text)
}

function isRetryablePollError(error) {
  if (!error || error.name === "AbortError") return false
  const status = Number(error.status) || 0
  return status === 0 || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

async function cancelChat(cookie, projectId, chatId) {
  try {
    await httpRequest(
      `${AUTH_HOST}/api/workspace/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}/cancel`,
      {
        method: "POST",
        headers: cookieHeaders(cookie, { "content-type": "application/json" }),
        body: "{}",
        signal: AbortSignal.timeout(5000),
      },
    )
  } catch {}
}

// 发一条 prompt，然后轮询项目直到 assistant 回复出现。
// freecode 对整个 workspace 一次只允许一个 turn；并发调用必须等待，不能停止或
// 干扰其他项目里正在运行的任务。返回 { reply, message, usage }。
async function promptAndWait(cookie, projectId, chatId, model, text, signal, onDelta) {
  const deadline = Date.now() + PROMPT_TIMEOUT_MS
  let before = await chatMessages(cookie, projectId, chatId, signal)
  while (before?.busy === true) {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError")
    if (Date.now() > deadline) {
      throw new FreecodeHttpError("freecode 会话持续忙碌，等待 10 分钟后超时", 504, "chat_busy_timeout")
    }
    await sleep(POLL_INTERVAL_MS, signal)
    before = await chatMessages(cookie, projectId, chatId, signal)
  }
  if (before?.archived === true) {
    throw new FreecodeHttpError("freecode 会话已归档", 410, "chat_archived")
  }
  const beforeIds = new Set((before.messages || []).map((m) => m && m.id))
  const operationId = crypto.randomUUID()
  const body = JSON.stringify({
    text,
    operationId,
    fundedModel: model === "free" ? "free" : model,
    plugins: JSON.stringify({ enabled: ["chrome", "debugging", "react"], custom: [] }),
  })
  let res
  let busyRetryMs = BUSY_RETRY_INITIAL_MS
  for (;;) {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError")
    res = await httpRequest(
      `${AUTH_HOST}/api/workspace/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}/prompt`,
      {
        method: "POST",
        headers: cookieHeaders(cookie, { "content-type": "application/json" }),
        body,
        signal,
      },
    )
    if (res.ok) break

    const failureText = await res.text().catch(() => "")
    let failureJson = null
    try {
      failureJson = JSON.parse(failureText)
    } catch {}
    if (!isWorkspaceBusy(res.status, failureText, failureJson)) {
      throw new FreecodeHttpError(
        `freecode prompt 失败（HTTP ${res.status}）：${errorDetail(failureText, failureJson)}`,
        res.status,
        failureJson?.code || "",
      )
    }
    if (Date.now() + busyRetryMs >= deadline) {
      throw new FreecodeHttpError(
        "freecode workspace 一直在执行其他任务，等待 10 分钟后超时",
        504,
        "workspace_busy_timeout",
      )
    }
    await sleep(busyRetryMs, signal)
    busyRetryMs = Math.min(BUSY_RETRY_MAX_MS, Math.ceil(busyRetryMs * 1.5))
  }

  // 202 { accepted, submittedPrompt }；再读一次响应体确认错误
  const acceptedPayload = await jsonOf(res)
  if (acceptedPayload.json && acceptedPayload.json.error) {
    throw new Error(`freecode 拒绝请求：${acceptedPayload.json.message || acceptedPayload.json.error}`)
  }

  // 轮询：最长 10 分钟（freecode 一轮构建可能很久）
  let last = null
  let lastText = ""
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException("aborted", "AbortError")
      if (Date.now() > deadline) {
        throw new FreecodeHttpError(
          `freecode 等待回复超时（10 分钟）${last?.message ? `：${last.message}` : ""}`,
          504,
          "reply_timeout",
        )
      }
      await sleep(POLL_INTERVAL_MS, signal)
      let p
      try {
        p = await chatMessages(cookie, projectId, chatId, signal)
      } catch (e) {
        if (!isRetryablePollError(e)) throw e
        last = e
        continue
      }
      last = null
      const msgs = p.messages || []
      const fresh = msgs.filter((m) => m && !beforeIds.has(m.id))
      const assists = fresh.filter((m) => m.type === "assistant")
      if (assists.length) {
        const lastA = assists[assists.length - 1]
        const t = textOfMessage(lastA)
        if (t) {
          // 消息里的文本完整后可增量推（这里按文本变化推）
          if (t !== lastText || !lastA.time?.completed) {
            const delta = t.startsWith(lastText) ? t.slice(lastText.length) : t
            lastText = t
            if (delta && onDelta) onDelta(delta)
          }
        }
        // 有 assistant 且 busy=false、带 completed → 完事
        if (!p.busy && lastA.time?.completed) {
          return { reply: t || lastText, message: lastA, usage: lastA.usage || null }
        }
      }
      // 有错误消息
      const errMsg = fresh.find((m) => m.type === "error")
      if (errMsg) {
        throw new Error(`freecode 返回错误：${textOfMessage(errMsg) || errMsg.error || JSON.stringify(errMsg).slice(0, 200)}`)
      }
    }
  } catch (error) {
    if (error?.name === "AbortError" || error?.code === "reply_timeout") {
      await cancelChat(cookie, projectId, chatId)
    }
    throw error
  }
}

// ── 插件 ──────────────────────────────────────────────────────────────────────

export const FreecodePlugin = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: "freecode",
      npm: "@ai-sdk/openai-compatible",
      api: `${AUTH_HOST}/api/workspace`,
      options: { apiKey: "cookie" },
      models: defaultModels(),
    }
  },

  auth: {
    provider: PROVIDER,
    // oauth 登录保存 {type:"oauth", access, refresh:"", expires, metadata}；
    // 宿主要求 single 是布尔值，表示同一账号只保留一条登录态。
    single: true,
    methods: [
      {
        type: "oauth",
        label: "粘贴浏览器 Cookie（已登录 freecode.sh）",
        prompts: [
          {
            type: "text",
            key: "cookie",
            message: "粘贴 freecode 的 Cookie 请求头：浏览器 F12 → Network（网络）→ auth.freecode.sh 任一请求 → Request Headers → Cookie 整行复制",
          },
        ],
        authorize: async (inputs = {}, opts = {}) => {
          const cookie = normalizeCookie(inputs.cookie)
          if (!cookie) return { type: "failed", error: "Cookie 不能为空" }
          let s
          try {
            s = await sessionOf(cookie, opts?.signal)
          } catch (e) {
            return { type: "failed", error: String(e?.message ?? e) }
          }
          const expires = s.session?.expiresAt ? Date.parse(s.session.expiresAt) : 0
          return {
            url: "",
            instructions: `已识别 freecode 账号 ${s.user?.name || s.user?.email || ""}，确认即完成登录。`,
            method: "auto",
            callback: async () => ({
              type: "success",
              refresh: "",
              access: cookie,
              expires,
              accountId: s.user?.email || s.user?.name || s.user?.id || "freecode",
              ...(s.user?.id ? { uid: s.user.id } : {}),
              metadata: {
                name: s.user?.name || s.user?.email || "freecode",
                email: s.user?.email || "",
                expiresAt: s.session?.expiresAt || "",
                source: "cookie",
              },
            }),
          }
        },
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth()
      const cookie = cookieOf(auth)
      const accountKey = accountStorageKey(auth, cookie)
      return {
        baseURL: `${AUTH_HOST}/api/workspace`,
        apiKey: "cookie-session",
        headers: { "user-agent": UA },
        async fetch(input, init) {
          const req = input instanceof Request ? input : null
          const url = typeof input === "string" ? input : req ? req.url : String(input)
          // 只接管 chat/completions；其余请求原样转发
          if (!/chat\/completions|completions|\/chat/i.test(url)) {
            const headers = new Headers(req?.headers || init?.headers || {})
            headers.delete("authorization")
            headers.set("cookie", normalizeCookie(cookie))
            return fetch(input, {
              ...init,
              headers,
            })
          }
          try {
            return await chatFetch(cookie, input, init, accountKey)
          } catch (error) {
            return chatErrorResponse(error)
          }
        },
      }
    },
    async usage(getAuth) {
      const auth = await getAuth()
      const cookie = cookieOf(auth)
      const u = await usageOf(cookie).catch(() => null)
      if (!u) return { user: auth?.metadata?.name || "freecode", error: "读取额度失败" }
      const today = u.usage?.today || {}
      const totals = u.totals || {}
      return {
        user: auth?.metadata?.name || "freecode",
        windows: [
          {
            name: "今日",
            used: typeof today.usedRatio === "number" ? Math.round(today.usedRatio * 100) : null,
            display: `今日 ${totals.messages ?? 0} 条 · ${totals.tokens ?? 0} tokens`,
          },
        ],
      }
    },
  },

  provider: {
    id: PROVIDER,
    async models(provider, ctx) {
      try {
        const cookie = cookieOf(ctx?.auth)
        const list = await modelsOf(cookie, ctx?.signal)
        const out = {}
        for (const m of list.models) {
          const known = MODELS[m.id] || {}
          out[m.id] = {
            name: m.label || known.name || m.id,
            id: m.id,
            limit: known.limit || { context: 4096, output: 4096 },
            reasoning: known.reasoning ?? false,
            tool_call: known.tool_call ?? false,
            attachment: known.attachment ?? false,
            free: known.free ?? true,
          }
        }
        return out
      } catch {
        return defaultModels()
      }
    },
  },

})

// ── chat completions 桥 ───────────────────────────────────────────────────────

function chatErrorResponse(error) {
  if (error?.name === "AbortError") throw error
  const upstreamStatus = Number(error?.status) || 0
  const status =
    upstreamStatus === 0
      ? 502
      : upstreamStatus >= 500
        ? upstreamStatus === 504
          ? 504
          : 503
        : upstreamStatus
  const message = String(error?.message || error || "freecode 请求失败")
  const code = error?.code || (upstreamStatus ? `freecode_http_${upstreamStatus}` : "freecode_error")
  const type =
    status === 401
      ? "authentication_error"
      : status === 429
        ? "rate_limit_error"
        : status >= 400 && status < 500
          ? "invalid_request_error"
          : "upstream_error"
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  })
  if (status === 401) headers.set("x-magpie-sign-in", "expired")
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code,
      },
    }),
    { status, headers },
  )
}

async function requestSessionId(req, init) {
  const headers = new Headers(req?.headers || {})
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value))
  }
  return String(headers.get("x-magpie-session") || "").trim()
}

async function chatFetch(cookie, input, init, accountKey) {
  const req = input instanceof Request ? input : null
  const bodyText = typeof init?.body === "string"
    ? init.body
    : init?.body instanceof Uint8Array
      ? new TextDecoder().decode(init.body)
      : req
        ? await req.clone().text()
        : ""
  let body
  try {
    body = JSON.parse(bodyText || "{}")
  } catch {
    throw new FreecodeHttpError("freecode 插件只支持 JSON 请求体", 400, "invalid_json")
  }
  const model = normalizeModel(body.model)
  const messages = Array.isArray(body.messages) ? body.messages : []
  const fullPrompt = promptOf(messages)
  if (!fullPrompt) throw new FreecodeHttpError("没有可发送的文本", 400, "empty_prompt")
  const stream = body.stream === true

  const signal = init?.signal || req?.signal
  const sessionId = await requestSessionId(req, init)

  const sendOnce = () =>
    withTurnLock(accountKey, signal, async () => {
      let projectId = ""
      for (let attempt = 0; attempt < 2; attempt += 1) {
        projectId ||= await resolveBaseProject(cookie, accountKey, signal)
        const chat = await resolveSessionChat(cookie, accountKey, projectId, sessionId, signal)
        const selectedMessages = selectMessagesForChat(messages, chat.saved)
        const selectedPrompt =
          selectedMessages === messages ? fullPrompt : promptOf(selectedMessages) || fullPrompt
        try {
          const result = await promptAndWait(
            cookie,
            projectId,
            chat.chatId,
            model,
            selectedPrompt,
            signal,
            null,
          )
          await rememberChatProgress(accountKey, chat.sessionKey, chat.chatId, messages, result)
          return result
        } catch (error) {
          if (attempt === 0 && [404, 410].includes(error?.status)) {
            if (chat.sessionKey) await forgetSessionChat(accountKey, chat.sessionKey, chat.chatId)
            if (/新建会话失败/.test(String(error?.message || ""))) {
              await releaseBaseProject(accountKey, projectId)
              projectId = ""
            }
            continue
          }
          throw error
        }
      }
      throw new FreecodeHttpError("freecode 会话重建失败", 502, "chat_recreate_failed")
    })

  if (!stream) {
    const result = await sendOnce()
    return completionResponse(result.reply, model, result.usage)
  }

  // 流式：先把文本在后台收齐再按 OpenAI chunk 吐出（freecode 的 SSE 语义不是
  // token 级，逐条转发会错乱；这里整段完成时再推 chunk，对客户端最稳）。
  const result = await sendOnce()
  const textOut = result.reply
  const enc = new TextEncoder()
  const id = `chatcmpl-${crypto.randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const chunks = []
  const piece = Math.max(1, Math.ceil(textOut.length / 12))
  for (let i = 0; i < textOut.length; i += piece) {
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { content: textOut.slice(i, i + piece) }, finish_reason: null }],
    })
  }
  chunks.push({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: openAiUsage(result.usage),
  })
  const streamBody = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`))
      controller.enqueue(enc.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  return new Response(streamBody, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

function openAiUsage(usage) {
  const promptTokens = Number.isFinite(usage?.input) ? usage.input : 0
  const completionTokens = Number.isFinite(usage?.output) ? usage.output : 0
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}

function completionResponse(text, model, usage) {
  return new Response(
    JSON.stringify({
      id: `chatcmpl-${crypto.randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: openAiUsage(usage),
    }),
    {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  )
}
