import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const stateDir = await mkdtemp(join(tmpdir(), "magpie-freecode-test-"))
process.env.MAGPIE_FREECODE_STATE_DIR = stateDir
process.env.MAGPIE_FREECODE_POLL_MS = "25"
process.env.MAGPIE_FREECODE_BUSY_RETRY_MS = "20"

const { FreecodePlugin } = await import("../index.mjs")
const { clipMiddle, promptOf } = await import("../src/prompt.mjs")

const AUTH = "https://auth.freecode.sh"
const originalFetch = globalThis.fetch
let accountSequence = 0

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

function abortError() {
  return new DOMException("aborted", "AbortError")
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(abortError())
      },
      { once: true },
    )
  })
}

async function waitFor(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function assistantResponse(chatId, reply, usage = { input: 12, output: 3 }) {
  return jsonResponse({
    archived: false,
    busy: false,
    messages: [
      {
        id: `msg-${chatId}`,
        type: "assistant",
        time: { completed: Date.now() },
        content: [{ type: "text", text: reply }],
        usage,
      },
    ],
  })
}

function makeBackend(options = {}) {
  const calls = {
    projectCreates: [],
    projectReads: [],
    chatCreates: [],
    promptCalls: [],
    snapshotCalls: [],
    cancelCalls: [],
    otherCalls: [],
    accepted: new Map(),
  }
  let chatSequence = 0
  let projectSequence = 0

  const fetchMock = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url
    const method = init.method || "GET"
    const path = new URL(url).pathname
    const body = init.body ? JSON.parse(String(init.body)) : null

    if (path === "/api/workspace/projects" && method === "POST") {
      calls.projectCreates.push(body)
      if (options.onCreateProject) return options.onCreateProject({ body, calls, init })
      projectSequence += 1
      return jsonResponse({ id: options.projectId || `project-${projectSequence}`, name: body.name }, 201)
    }

    let match = path.match(/^\/api\/workspace\/projects\/([^/]+)$/)
    if (match && method === "GET") {
      const projectId = decodeURIComponent(match[1])
      calls.projectReads.push(projectId)
      if (options.onProjectRead) return options.onProjectRead({ projectId, calls, init })
      return jsonResponse({ id: projectId, archived: false, busy: false, messages: [] })
    }

    match = path.match(/^\/api\/workspace\/projects\/([^/]+)\/chats$/)
    if (match && method === "POST") {
      const projectId = decodeURIComponent(match[1])
      chatSequence += 1
      const chatId = `ses_chat_${chatSequence}`
      const entry = { projectId, body, chatId }
      calls.chatCreates.push(entry)
      if (options.onCreateChat) return options.onCreateChat({ ...entry, calls, init })
      return jsonResponse({ id: chatId, projectId, name: "New chat", archived: false, main: false }, 201)
    }

    match = path.match(/^\/api\/workspace\/projects\/([^/]+)\/chats\/([^/]+)\/prompt$/)
    if (match && method === "POST") {
      const projectId = decodeURIComponent(match[1])
      const chatId = decodeURIComponent(match[2])
      const call = { projectId, chatId, body, calls, init }
      calls.promptCalls.push(call)
      if (options.onPrompt) return options.onPrompt(call)
      const turns = calls.accepted.get(chatId) || []
      turns.push({ body })
      calls.accepted.set(chatId, turns)
      return jsonResponse({ accepted: true }, 202)
    }

    match = path.match(/^\/api\/workspace\/projects\/([^/]+)\/chats\/([^/]+)\/cancel$/)
    if (match && method === "POST") {
      const projectId = decodeURIComponent(match[1])
      const chatId = decodeURIComponent(match[2])
      calls.cancelCalls.push({ projectId, chatId, body, calls, init })
      if (options.onCancel) return options.onCancel({ projectId, chatId, body, calls, init })
      return jsonResponse({ stopped: true })
    }

    match = path.match(/^\/api\/workspace\/projects\/([^/]+)\/chats\/([^/]+)$/)
    if (match && method === "GET") {
      const projectId = decodeURIComponent(match[1])
      const chatId = decodeURIComponent(match[2])
      const accepted = calls.accepted.get(chatId)
      const call = { projectId, chatId, accepted, calls, init }
      calls.snapshotCalls.push(call)
      if (options.onSnapshot) return options.onSnapshot(call)
      if (!accepted || (Array.isArray(accepted) && accepted.length === 0)) {
        if (options.busyBeforePrompt && calls.snapshotCalls.length <= options.busyBeforePrompt) {
          return jsonResponse({ busy: true, archived: false, messages: [] })
        }
        return jsonResponse({ busy: false, archived: false, messages: [] })
      }
      const turns = Array.isArray(accepted) ? accepted : [accepted]
      return jsonResponse({
        archived: false,
        busy: false,
        messages: turns.map((turn, index) => {
          const turnReply =
            typeof options.reply === "function"
              ? options.reply({ chatId, promptBody: turn.body })
              : options.reply || "PONG"
          return {
            id: `msg-${chatId}-${index + 1}`,
            type: "assistant",
            time: { completed: Date.now() },
            content: [{ type: "text", text: turnReply }],
            usage: options.usage || { input: 12, output: 3 },
          }
        }),
      })
    }

    if (options.onOther) return options.onOther({ url, method, body, calls, init })
    throw new Error(`unexpected fetch: ${method} ${url}`)
  }

  return { calls, fetch: fetchMock }
}

async function makeLoader(label, pluginFactory = FreecodePlugin) {
  accountSequence += 1
  const cookie = `__Secure-freecode.session_token=${label}.${accountSequence}`
  const auth = {
    type: "oauth",
    access: cookie,
    accountId: `${label}@example.test`,
    uid: `uid-${label}`,
    metadata: { email: `${label}@example.test`, name: label },
  }
  const plugin = await pluginFactory({})
  const loader = await plugin.auth.loader(async () => auth)
  return { plugin, loader, auth, cookie }
}

function chatRequest(loader, messages, options = {}) {
  const headers = {}
  if (options.session) headers["x-magpie-session"] = options.session
  return loader.fetch(`${AUTH}/api/workspace/chat/completions`, {
    method: "POST",
    headers,
    signal: options.signal,
    body: JSON.stringify({
      model: options.model || "freecode/free",
      messages,
      stream: options.stream === true,
    }),
  })
}

function hasLoneSurrogate(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

async function runHappyPath() {
  const plugin = await FreecodePlugin({})
  assert.equal(plugin.auth.single, true)
  const config = {}
  await plugin.config(config)
  assert.deepEqual(Object.keys(config.provider.freecode.models).sort(), ["free", "muse-ember"])
  assert.equal(config.provider.freecode.models.free.limit.context, 4096)

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    if (url === `${AUTH}/api/auth/get-session`) {
      assert.equal(new Headers(init.headers).get("cookie"), "__Secure-freecode.session_token=abc.def")
      return jsonResponse({
        session: { id: "s1", expiresAt: "2027-01-24T00:00:00.000Z" },
        user: { id: "u1", email: "tester@example.com", name: "Tester" },
      })
    }
    throw new Error(`unexpected auth fetch: ${url}`)
  }
  const flow = await plugin.auth.methods[0].authorize({ cookie: "abc.def" })
  assert.match(flow.instructions, /Tester/)
  const auth = await flow.callback()
  assert.equal(auth.type, "success")
  assert.equal(auth.access, "__Secure-freecode.session_token=abc.def")

  let forwardedHeaders = null
  const backend = makeBackend({
    projectId: "project-happy",
    busyBeforePrompt: 1,
    usage: { input: 12, output: 3 },
    async onOther({ init }) {
      forwardedHeaders = new Headers(init.headers)
      return new Response("OK", { status: 200 })
    },
  })
  globalThis.fetch = backend.fetch
  const loader = await plugin.auth.loader(async () => auth)

  const response = await chatRequest(loader, [{ role: "user", content: "ping" }])
  const completion = await response.json()
  assert.equal(completion.choices[0].message.content, "PONG")
  assert.deepEqual(completion.usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })
  assert.equal(backend.calls.projectCreates.length, 1)
  assert.equal(backend.calls.projectCreates[0].name, "magpie-freecode chat")
  assert.equal(backend.calls.projectCreates[0].readablePreviewHost, true)
  assert.match(
    backend.calls.projectCreates[0].id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  )
  assert.equal(backend.calls.chatCreates.length, 1)
  assert.equal(backend.calls.promptCalls[0].chatId, "ses_chat_1")
  assert.equal(backend.calls.promptCalls[0].body.text, "ping")
  assert.equal(backend.calls.promptCalls[0].body.fundedModel, "free")

  await loader.fetch(`${AUTH}/api/workspace/models`, {
    headers: { authorization: "Bearer must-not-leak" },
  })
  assert.equal(forwardedHeaders.get("authorization"), null)
  assert.equal(forwardedHeaders.get("cookie"), "__Secure-freecode.session_token=abc.def")
}

async function runOfflineModels() {
  globalThis.fetch = async () => {
    throw new Error("offline")
  }
  const plugin = await FreecodePlugin({})
  const models = await plugin.provider.models({ models: {} }, { auth: { access: "x" } })
  assert.deepEqual(Object.keys(models).sort(), ["free", "muse-ember"])
  assert.equal(models.free.free, true)
  assert.equal(models["muse-ember"].free, true)
  assert.equal(models.free.limit.context, 4096)
}

async function runBusyRetry() {
  let attempts = 0
  const backend = makeBackend({
    projectId: "project-busy",
    onPrompt({ body, chatId, calls }) {
      attempts += 1
      if (attempts === 1) {
        return jsonResponse(
          {
            code: "workspace_turn_busy",
            message: "A change is still running. Wait for it to finish, or stop it before sending this message again.",
          },
          409,
        )
      }
      calls.accepted.set(chatId, { body })
      return jsonResponse({ accepted: true }, 202)
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("busy")
  const response = await chatRequest(loader, [{ role: "user", content: "retry me" }], {
    model: "freecode/muse-ember",
  })
  assert.equal((await response.json()).choices[0].message.content, "PONG")
  assert.equal(backend.calls.promptCalls.length, 2)
  assert.equal(backend.calls.promptCalls[0].body.operationId, backend.calls.promptCalls[1].body.operationId)
  assert.equal(backend.calls.projectCreates.length, 1)
  assert.equal(backend.calls.chatCreates.length, 1)
}

async function runConcurrentRequests() {
  let active = 0
  let maxActive = 0
  const order = []
  const backend = makeBackend({
    projectId: "project-concurrent",
    async onPrompt({ body, chatId, calls }) {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push(chatId)
      calls.accepted.set(chatId, { body })
      await wait(10)
      return jsonResponse({ accepted: true }, 202)
    },
    async onSnapshot({ chatId, accepted }) {
      if (!accepted) return jsonResponse({ busy: false, messages: [] })
      await wait(40)
      active -= 1
      return assistantResponse(chatId, `reply-${chatId}`)
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("concurrent")
  const responses = await Promise.all([
    chatRequest(loader, [{ role: "user", content: "one" }]),
    chatRequest(loader, [{ role: "user", content: "two" }]),
  ])
  const replies = await Promise.all(responses.map((response) => response.json()))
  assert.equal(maxActive, 1)
  assert.equal(backend.calls.projectCreates.length, 1)
  assert.equal(backend.calls.chatCreates.length, 2)
  assert.deepEqual(order, ["ses_chat_1", "ses_chat_2"])
  assert.deepEqual(
    replies.map((reply) => reply.choices[0].message.content),
    ["reply-ses_chat_1", "reply-ses_chat_2"],
  )
}

async function runAbortedQueueDoesNotBreakSerialization() {
  let active = 0
  let maxActive = 0
  const events = []
  const backend = makeBackend({
    projectId: "project-queue",
    async onPrompt({ body, chatId, calls }) {
      active += 1
      maxActive = Math.max(maxActive, active)
      events.push(`prompt:${chatId}`)
      calls.accepted.set(chatId, { body })
      return jsonResponse({ accepted: true }, 202)
    },
    async onSnapshot({ chatId, accepted, init }) {
      if (!accepted) return jsonResponse({ busy: false, messages: [] })
      await wait(150, init.signal)
      active -= 1
      events.push(`done:${chatId}`)
      return assistantResponse(chatId, `reply-${chatId}`)
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("queue")

  const first = chatRequest(loader, [{ role: "user", content: "first" }])
  await waitFor(() => backend.calls.promptCalls.length === 1)

  const controller = new AbortController()
  const second = chatRequest(loader, [{ role: "user", content: "second" }], { signal: controller.signal })
  await wait(10)
  controller.abort()
  await assert.rejects(second, (error) => error?.name === "AbortError")

  const third = chatRequest(loader, [{ role: "user", content: "third" }])
  const results = await Promise.all([first, third])
  assert.equal((await results[0].json()).choices[0].message.content, "reply-ses_chat_1")
  assert.equal((await results[1].json()).choices[0].message.content, "reply-ses_chat_2")
  assert.equal(maxActive, 1)
  assert.equal(backend.calls.chatCreates.length, 2)
  assert.deepEqual(events, ["prompt:ses_chat_1", "done:ses_chat_1", "prompt:ses_chat_2", "done:ses_chat_2"])
}

async function runCancelOnAbort() {
  const backend = makeBackend({
    projectId: "project-cancel",
    async onSnapshot({ accepted, init }) {
      if (!accepted) return jsonResponse({ busy: false, messages: [] })
      await new Promise((resolve, reject) => {
        if (init.signal?.aborted) return reject(abortError())
        init.signal?.addEventListener("abort", () => reject(abortError()), { once: true })
      })
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("cancel")
  const controller = new AbortController()
  const pending = chatRequest(loader, [{ role: "user", content: "cancel me" }], { signal: controller.signal })
  await waitFor(() => backend.calls.promptCalls.length === 1)
  controller.abort()
  await assert.rejects(pending, (error) => error?.name === "AbortError")
  await waitFor(() => backend.calls.cancelCalls.length === 1)
  const cancel = backend.calls.cancelCalls[0]
  assert.equal(cancel.projectId, "project-cancel")
  assert.equal(cancel.chatId, "ses_chat_1")
  assert.deepEqual(cancel.body, {})
  assert.equal(cancel.init.signal?.aborted, false)
}

async function runPromptBoundaries() {
  const reviewCase = promptOf([
    { role: "assistant", content: "old" },
    { role: "user", content: "u".repeat(15_884) },
  ])
  assert.ok(reviewCase.length <= 15_900)
  assert.match(reviewCase, /u{20}$/)

  const emoji = "😀中a😀x中😀".repeat(500)
  for (let limit = 0; limit <= 80; limit += 1) {
    const clipped = clipMiddle(emoji, limit)
    assert.ok(clipped.length <= limit)
    assert.equal(hasLoneSurrogate(clipped), false)
  }

  let seed = 123456789
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const roles = ["system", "user", "assistant", "tool"]
  const alphabet = ["a", "中", "😀", "\n"]
  for (let sample = 0; sample < 500; sample += 1) {
    const count = 1 + Math.floor(random() * 6)
    const messages = []
    for (let index = 0; index < count; index += 1) {
      const length = Math.floor(random() * 6000)
      let content = ""
      while (content.length < length) content += alphabet[Math.floor(random() * alphabet.length)]
      messages.push({ role: roles[Math.floor(random() * roles.length)], content })
    }
    try {
      const output = promptOf(messages)
      assert.ok(output.length <= 15_900)
      assert.equal(hasLoneSurrogate(output), false)
    } catch (error) {
      assert.match(String(error?.message || ""), /16,000 字符/)
    }
  }

  const backend = makeBackend({ projectId: "project-compact" })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("compact")
  const compacted = await chatRequest(loader, [
    { role: "system", content: `SYS-START-${"s".repeat(20_000)}-SYS-END` },
    { role: "user", content: `OLD-USER-${"u".repeat(10_000)}` },
    { role: "assistant", content: `OLD-ASSISTANT-${"a".repeat(20_000)}` },
    { role: "user", content: "LATEST-QUESTION" },
  ])
  assert.equal((await compacted.json()).choices[0].message.content, "PONG")
  const sent = backend.calls.promptCalls[0].body.text
  assert.ok(sent.length <= 15_900)
  assert.match(sent, /SYS-START-/)
  assert.match(sent, /-SYS-END/)
  assert.match(sent, /context truncated by magpie-freecode/)
  assert.match(sent, /LATEST-QUESTION$/)

  const tooLong = await chatRequest(loader, [{ role: "user", content: "x".repeat(16_000) }])
  assert.equal(tooLong.status, 400)
  const error = (await tooLong.json()).error
  assert.equal(error.code, "prompt_too_long")
  assert.match(error.message, /必须少于 16,000 字符/)
  assert.equal(backend.calls.projectCreates.length, 1)
  assert.equal(backend.calls.chatCreates.length, 1)
}

async function runPollingRetryClassification() {
  const afterPrompt = new Map()
  const backend = makeBackend({
    projectId: "project-poll",
    onSnapshot({ chatId, accepted }) {
      if (!accepted) return jsonResponse({ busy: false, messages: [] })
      const count = (afterPrompt.get(chatId) || 0) + 1
      afterPrompt.set(chatId, count)
      if (chatId === "ses_chat_1" && count === 1) {
        return jsonResponse({ error: "temporary" }, 503)
      }
      if (chatId === "ses_chat_2") {
        return jsonResponse({ code: "chat_invalid", error: "permanent" }, 422)
      }
      return assistantResponse(chatId, "AFTER_RETRY")
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("poll")

  const retried = await chatRequest(loader, [{ role: "user", content: "retry 503" }])
  assert.equal(retried.status, 200)
  assert.equal((await retried.json()).choices[0].message.content, "AFTER_RETRY")
  assert.equal(afterPrompt.get("ses_chat_1"), 2)

  const started = Date.now()
  const permanent = await chatRequest(loader, [{ role: "user", content: "fail 422" }])
  assert.equal(permanent.status, 422)
  assert.equal((await permanent.json()).error.code, "chat_invalid")
  assert.equal(afterPrompt.get("ses_chat_2"), 1)
  assert.ok(Date.now() - started < 3000)
}

async function runSessionMappingDeltaAndRestart() {
  const backend = makeBackend({
    projectId: "project-session",
    reply({ promptBody }) {
      return promptBody.text.toUpperCase()
    },
  })
  globalThis.fetch = backend.fetch
  const firstLoader = await makeLoader("session")

  const first = await chatRequest(firstLoader.loader, [{ role: "user", content: "first" }], {
    session: "thread-a",
  })
  assert.equal((await first.json()).choices[0].message.content, "FIRST")
  const second = await chatRequest(
    firstLoader.loader,
    [
      { role: "user", content: "first" },
      { role: "assistant", content: "FIRST" },
      { role: "user", content: "second" },
    ],
    { session: "thread-a" },
  )
  assert.equal((await second.json()).choices[0].message.content, "SECOND")
  assert.equal(backend.calls.promptCalls[1].body.text, "second")
  assert.equal(backend.calls.projectCreates.length, 1)
  assert.equal(backend.calls.chatCreates.length, 1)

  const other = await chatRequest(firstLoader.loader, [{ role: "user", content: "other" }], {
    session: "thread-b",
  })
  assert.equal((await other.json()).choices[0].message.content, "OTHER")
  assert.equal(backend.calls.chatCreates.length, 2)

  const stateText = await readFile(join(stateDir, "plugin-store-freecode.json"), "utf8")
  assert.equal(stateText.includes(firstLoader.cookie), false)
  assert.equal(stateText.includes("thread-a"), false)
  assert.equal(stateText.includes("thread-b"), false)
  const state = JSON.parse(stateText)
  assert.equal(Object.values(state.accounts).some((account) => account.baseProjectId === "project-session"), true)

  const { FreecodePlugin: FreshFreecodePlugin } = await import(`../index.mjs?restart=${Date.now()}`)
  const fresh = await makeLoader("session", FreshFreecodePlugin)
  const third = await chatRequest(
    fresh.loader,
    [
      { role: "user", content: "first" },
      { role: "assistant", content: "FIRST" },
      { role: "user", content: "second" },
      { role: "assistant", content: "SECOND" },
      { role: "user", content: "third" },
    ],
    { session: "thread-a" },
  )
  assert.equal((await third.json()).choices[0].message.content, "THIRD")
  assert.equal(backend.calls.promptCalls[3].body.text, "third")
  assert.equal(backend.calls.projectCreates.length, 1)
  assert.equal(backend.calls.chatCreates.length, 2)
  assert.equal(backend.calls.projectReads.length, 1)
}

async function runArchivedChatRecreation() {
  let archived = false
  const backend = makeBackend({
    projectId: "project-archive",
    onSnapshot({ chatId, accepted }) {
      if (chatId === "ses_chat_1" && archived) {
        return jsonResponse({ archived: true, busy: false, messages: [] })
      }
      if (!accepted) return jsonResponse({ archived: false, busy: false, messages: [] })
      return assistantResponse(chatId, `reply-${chatId}`)
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("archive")
  const first = await chatRequest(loader, [{ role: "user", content: "first" }], { session: "archive-thread" })
  assert.equal((await first.json()).choices[0].message.content, "reply-ses_chat_1")

  archived = true
  const second = await chatRequest(loader, [{ role: "user", content: "second" }], { session: "archive-thread" })
  assert.equal((await second.json()).choices[0].message.content, "reply-ses_chat_2")
  assert.equal(backend.calls.projectCreates.length, 1)
  assert.equal(backend.calls.chatCreates.length, 2)
}

async function runExpiredSession() {
  const backend = makeBackend({
    projectId: "project-expired",
    onSnapshot() {
      return jsonResponse({ code: "session_expired", error: "Session expired" }, 401)
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("expired")
  const response = await chatRequest(loader, [{ role: "user", content: "expired" }])
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired")
  const error = (await response.json()).error
  assert.equal(error.type, "authentication_error")
  assert.equal(error.code, "session_expired")
}

async function runProjectQuotaWithoutUnsafeReuse() {
  const backend = makeBackend({
    onCreateProject() {
      return jsonResponse(
        {
          code: "workspace_creation_rate_limited",
          error: "Too many projects have been created from this network today.",
        },
        429,
      )
    },
  })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("quota")
  const response = await chatRequest(loader, [{ role: "user", content: "quota" }])
  assert.equal(response.status, 429)
  const error = (await response.json()).error
  assert.equal(error.code, "workspace_creation_rate_limited")
  assert.equal(backend.calls.chatCreates.length, 0)
  assert.equal(backend.calls.projectReads.length, 0)
}

async function runStreaming() {
  const backend = makeBackend({ projectId: "project-stream", reply: "STREAMED" })
  globalThis.fetch = backend.fetch
  const { loader } = await makeLoader("stream")
  const response = await chatRequest(loader, [{ role: "user", content: "stream please" }], { stream: true })
  assert.match(response.headers.get("content-type") || "", /text\/event-stream/)
  const body = await response.text()
  const streamedText = body
    .split("\n\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)))
    .map((chunk) => chunk.choices?.[0]?.delta?.content || "")
    .join("")
  assert.equal(streamedText, "STREAMED")
  assert.match(body, /data: \[DONE\]/)
}

try {
  await runHappyPath()
  await runOfflineModels()
  await runBusyRetry()
  await runConcurrentRequests()
  await runAbortedQueueDoesNotBreakSerialization()
  await runCancelOnAbort()
  await runPromptBoundaries()
  await runPollingRetryClassification()
  await runSessionMappingDeltaAndRestart()
  await runArchivedChatRecreation()
  await runExpiredSession()
  await runProjectQuotaWithoutUnsafeReuse()
  await runStreaming()
  console.log("freecode plugin tests: 13 passed")
} finally {
  globalThis.fetch = originalFetch
  await rm(stateDir, { recursive: true, force: true })
}
