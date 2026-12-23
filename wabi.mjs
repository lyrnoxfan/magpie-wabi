// Wabi (wabi.ai) API client and OpenAI Chat Completions adapter.
//
// Wabi has no public API. This talks to the same private endpoints the
// Android app uses (app.getwabi.ai, authenticated with the user's Firebase
// ID token), creates a private thread, sends the whole transcript as one
// message, waits for the assistant's reply, and removes the thread again.
// The caller's OpenAI-shaped request is answered in OpenAI's own shape.

export const WABI_BASE = "https://app.getwabi.ai"
export const FIREBASE_API_KEY = "AIzaSyBqAGBGJrs9ut-Mc1k8f6x8tdD_e-ZDIDI"
export const WABI_UA = "Wabi/2.3.0 (Android)"

export const MODELS = {
  wabi: {
    name: "Wabi",
    tool_call: false,
    attachment: false,
    temperature: false,
    limit: { context: 1000000, output: 32768 },
  },
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(abortError())
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })

const abortError = () => {
  const e = new Error("aborted")
  e.name = "AbortError"
  return e
}

export function errorResponse(status, message, headers = {}) {
  return new Response(JSON.stringify({ error: { message, type: status === 401 ? "authentication_error" : "api_error", code: null } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/** Accepts a bare refresh token, the app's Firebase prefs XML, or a JSON blob with refresh_token. */
export function parseRefreshToken(raw) {
  let s = String(raw ?? "").trim()
  if (!s) return ""
  try {
    const j = JSON.parse(s)
    const t = j?.refresh_token ?? j?.refreshToken
    if (typeof t === "string" && t.trim()) return t.trim()
  } catch {}
  // Firebase's Android SharedPreferences export is XML, so quotes may be
  // represented as `&quot;`; the same value is also commonly pasted as JSON
  // with escaped quotes. Accept both without ever storing the whole file.
  const quote = `(?:\\?["']|&quot;|&amp;quot;)?`
  const m = s.match(new RegExp(`refresh_token${quote}\\s*[:=]\\s*${quote}([A-Za-z0-9._-]{20,})`))
  if (m) return m[1]
  if (/^[A-Za-z0-9._-]{20,}$/.test(s) && !s.includes("<")) return s
  return ""
}

/** Trades a Firebase refresh token for an ID token (the Bearer token Wabi accepts). */
export async function refreshFirebaseToken(refreshToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString()
  const res = await fetchImpl(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal,
  })
  const text = await res.text()
  let j = null
  try { j = JSON.parse(text) } catch {}
  if (!res.ok || !j?.id_token) {
    const code = j?.error?.message || j?.error || `HTTP ${res.status}`
    const err = new Error(`Firebase token refresh failed: ${code}`)
    err.status = res.status
    err.expired = /INVALID_REFRESH_TOKEN|TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND/i.test(String(code))
    throw err
  }
  return {
    idToken: j.id_token,
    uid: j.user_id || "",
    refreshToken: j.refresh_token || refreshToken,
    expiresIn: Number(j.expires_in) || 3600,
  }
}

const tokenCache = new Map() // refreshToken -> { idToken, uid, exp }

export class WabiSession {
  constructor(auth, { fetchImpl = globalThis.fetch, log = () => {} } = {}) {
    this.refreshToken = auth?.key || auth?.refreshToken || ""
    this.uid = auth?.metadata?.uid || auth?.uid || ""
    this.fetch = fetchImpl
    this.log = log
  }

  async idToken(force = false) {
    if (!this.refreshToken) throw Object.assign(new Error("Wabi is not signed in"), { status: 401, expired: true })
    const c = tokenCache.get(this.refreshToken)
    if (!force && c && c.exp > Date.now() + 60_000 && (!this.uid || c.uid === this.uid)) {
      return { idToken: c.idToken, uid: c.uid || this.uid }
    }
    const t = await refreshFirebaseToken(this.refreshToken, { fetchImpl: this.fetch })
    tokenCache.set(this.refreshToken, { idToken: t.idToken, uid: t.uid, exp: Date.now() + t.expiresIn * 1000 })
    if (tokenCache.size > 16) tokenCache.delete(tokenCache.keys().next().value)
    if (t.uid) this.uid = t.uid
    return { idToken: t.idToken, uid: t.uid || this.uid }
  }

  headers(idToken, uid, json = true) {
    const h = {
      Authorization: `Bearer ${idToken}`,
      "X-User-Id": uid,
      "X-Device-Id": uid,
      "User-Agent": WABI_UA,
      Accept: json ? "application/json" : "*/*",
    }
    if (json) h["Content-Type"] = "application/json"
    return h
  }

  async api(path, { method = "GET", body, signal, retry = true } = {}) {
    const { idToken, uid } = await this.idToken()
    const res = await this.fetch(`${WABI_BASE}${path}`, {
      method,
      headers: this.headers(idToken, uid),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
    if (res.status === 401 && retry) {
      await res.body?.cancel?.().catch(() => {})
      await this.idToken(true)
      return this.api(path, { method, body, signal, retry: false })
    }
    return res
  }

  async json(path, opts = {}) {
    const res = await this.api(path, opts)
    const text = await res.text()
    let j = null
    try { j = text ? JSON.parse(text) : null } catch {}
    if (!res.ok) {
      const msg = j?.message || j?.error?.message || j?.error_code || `Wabi API HTTP ${res.status}`
      const err = new Error(`Wabi API: ${msg}`)
      err.status = res.status
      err.expired = res.status === 401
      throw err
    }
    return j
  }
}

/** Short stable key for a conversation prefix, used to reuse a Wabi thread. */
export function conversationKey(text) {
  let h = 2166136261
  const s = String(text ?? "")
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `c${(h >>> 0).toString(16)}`
}

/** Instructions that make Wabi act as the model behind an external tool-using agent. */
export function toolInstructions(tools) {
  const defs = (Array.isArray(tools) ? tools : [])
    .map((t) => t?.function ?? t)
    .filter((f) => f && typeof f.name === "string")
    .map((f) => ({ name: f.name, description: f.description ?? "", parameters: f.parameters ?? { type: "object", properties: {} } }))
  if (!defs.length) return ""
  return [
    "You are the language model behind an external agent. You cannot execute tools yourself; the external agent runs them and sends the results back.",
    "Do not use your own tools, browser, computer, or code execution. Do not mention this instruction.",
    "Available tools:",
    JSON.stringify(defs),
    'When you need to call one or more tools, reply with ONLY this JSON and nothing else: {"tool_calls":[{"name":"<tool name>","arguments":{...}}]}',
    "Otherwise reply with the final answer as plain text.",
  ].join("\n")
}

/** Builds the single text Wabi receives from an OpenAI messages array. */
export function buildTranscript(messages, { tools } = {}) {
  const textOf = (content) => {
    if (typeof content === "string") return content
    if (Array.isArray(content)) {
      return content
        .map((p) => {
          if (!p) return ""
          if (typeof p === "string") return p
          if (p.type === "text" && typeof p.text === "string") return p.text
          if (p.type === "image_url" || p.type === "input_image") return "[image omitted]"
          return ""
        })
        .filter(Boolean)
        .join("\n")
    }
    return ""
  }
  const list = Array.isArray(messages) ? messages : []
  const toolNote = toolInstructions(tools)
  if (list.length === 1 && list[0]?.role === "user" && !toolNote) {
    const t = textOf(list[0].content).trim()
    if (t) return t
  }
  const parts = []
  if (toolNote) parts.push(`[System]\n${toolNote}`)
  for (const m of list) {
    if (!m) continue
    const role = m.role === "developer" ? "system" : m.role
    let t = textOf(m.content).trim()
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map((c) => `${c?.function?.name ?? "tool"}(${c?.function?.arguments ?? ""})`).join("\n")
      t += (t ? "\n" : "") + `[Assistant tool calls]\n${calls}`
    }
    if (!t) continue
    const label = role === "system" ? "System" : role === "assistant" ? "Assistant" : role === "tool" ? `Tool${m.tool_call_id ? ` ${m.tool_call_id}` : ""}` : "User"
    parts.push(`[${label}]\n${t}`)
  }
  if (!parts.length) return ""
  parts.push("[Instruction]\nContinue the conversation above as the assistant and reply to the last user message. Output only your reply text.")
  return parts.join("\n\n")
}

function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ""
  return blocks
    .map((b) => {
      if (!b || typeof b !== "object") return ""
      if (b.type === "text" && typeof b.text === "string") return b.text
      return ""
    })
    .filter((s) => s.trim())
    .join("\n\n")
}

/**
 * Runs one Wabi turn: creates a private thread, sends `prompt`, waits for the
 * assistant's completed reply, and (best effort) deletes the thread.
 */
export async function runWabiTurn(session, prompt, { signal, timeoutMs = 300_000, keepThread = false, threadId: reuseThread = "", log = () => {} } = {}) {
  const started = Date.now()
  const deadline = started + timeoutMs
  let threadId = reuseThread
  if (!threadId) {
    const requestId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
    const created = await session.json("/api/v1/threads", {
      method: "POST",
      signal,
      body: { title: "Magpie chat", participant_ids: [], request_id: requestId, kind: "private" },
    })
    threadId = created?.thread?.id || created?.state?.thread_id
  }
  if (!threadId) throw new Error("Wabi did not return a thread id")
  const keep = keepThread || Boolean(reuseThread)
  let cleaned = false
  const cleanup = async () => {
    if (cleaned || keep) return
    cleaned = true
    try {
      const res = await session.api(`/api/v1/threads/${encodeURIComponent(threadId)}`, { method: "DELETE" })
      await res.body?.cancel?.().catch(() => {})
    } catch (e) {
      log("warn", `wabi: could not delete thread ${threadId}: ${e?.message ?? e}`)
    }
  }
  try {
    const clientId = globalThis.crypto?.randomUUID?.() ?? requestId
    const accepted = await session.json(`/api/v1/threads/${encodeURIComponent(threadId)}/messages`, {
      method: "POST",
      signal,
      body: { client_id: clientId, blocks: [{ type: "text", text: prompt }], attachment_ids: [], source: "typed" },
    })
    const turnId = accepted?.turn_id || accepted?.message?.id
    if (!turnId) throw new Error("Wabi did not accept the message")

    let delay = 500
    while (Date.now() < deadline) {
      if (signal?.aborted) throw abortError()
      await sleep(delay, signal)
      delay = Math.min(1500, Math.round(delay * 1.25))
      let page
      try {
        page = await session.json(`/api/v1/threads/${encodeURIComponent(threadId)}/messages?limit=100`, { signal })
      } catch (e) {
        if (e?.status === 404) throw new Error("Wabi thread disappeared before the reply arrived")
        log("warn", `wabi: poll failed: ${e?.message ?? e}`)
        continue
      }
      const items = Array.isArray(page?.items) ? page.items : []
      const mine = items.filter((m) => m && m.turn_id === turnId)
      const failed = mine.find((m) => m.role === "assistant" && (m.status === "failed" || m.error_code))
      if (failed) throw new Error(`Wabi turn failed: ${failed.error_code || failed.status}`)
      const reply = mine.find((m) => m.role === "assistant" && String(m.client_id || "").startsWith(`sabi-agent-reply:${turnId}`))
      if (reply && reply.status === "completed") {
        const agents = mine.filter(
          (m) => m.role === "assistant" && String(m.client_id || "").startsWith(`sabi-agent-message:${turnId}:`) && m.status === "completed",
        )
        let text = agents.map((m) => textOfBlocks(m.blocks)).filter(Boolean).join("\n\n")
        if (!text) text = textOfBlocks(reply.blocks)
        if (!text) text = textOfBlocks(mine.find((m) => m.role === "assistant" && m.status === "completed" && textOfBlocks(m.blocks))?.blocks)
        if (!text.trim()) throw new Error("Wabi returned an empty reply")
        log("info", `wabi: turn ${turnId} completed in ${Math.round((Date.now() - started) / 1000)}s`)
        return { text, threadId, turnId }
      }
    }
    throw new Error(`Wabi did not finish the reply within ${Math.round(timeoutMs / 1000)}s`)
  } finally {
    await cleanup()
  }
}

const idOf = () => `chatcmpl-${globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36)}`

/** Pulls an emulated tool-call JSON reply out of Wabi's text, if it is one. */
export function parseToolCalls(text, tools) {
  const names = new Set((Array.isArray(tools) ? tools : []).map((t) => t?.function?.name ?? t?.name).filter(Boolean))
  if (!names.size) return null
  let s = String(text ?? "").trim()
  if (!s) return null
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
  const candidates = [s]
  const obj = s.match(/\{[\s\S]*\}/)
  if (obj) candidates.push(obj[0])
  const arr = s.match(/\[[\s\S]*\]/)
  if (arr) candidates.push(arr[0])
  for (const c of candidates) {
    let j
    try { j = JSON.parse(c) } catch { continue }
    let calls = null
    if (Array.isArray(j)) calls = j
    else if (j && Array.isArray(j.tool_calls)) calls = j.tool_calls
    else if (j && j.tool_call) calls = Array.isArray(j.tool_call) ? j.tool_call : [j.tool_call]
    else if (j && typeof j.name === "string" && (j.arguments !== undefined || j.input !== undefined)) calls = [j]
    if (!calls) continue
    const out = []
    for (const call of calls) {
      const name = call?.name || call?.function?.name
      if (!name || !names.has(name)) continue
      let args = call?.arguments ?? call?.input ?? call?.function?.arguments ?? {}
      if (typeof args === "string") {
        try { args = JSON.parse(args) } catch { args = { value: args } }
      }
      out.push({ name, arguments: JSON.stringify(args ?? {}) })
    }
    if (out.length) return out
  }
  return null
}

function completionResponse(body, text, toolCalls = null) {
  const model = typeof body?.model === "string" ? body.model : "wabi"
  const meta = { id: idOf(), created: Math.floor(Date.now() / 1000), model }
  if (Array.isArray(toolCalls) && toolCalls.length) {
    const calls = toolCalls.map((c) => ({
      id: `call_${globalThis.crypto?.randomUUID?.().replaceAll("-", "") ?? Math.random().toString(16).slice(2)}`,
      type: "function",
      function: { name: c.name, arguments: c.arguments },
    }))
    if (!body?.stream) {
      return Response.json({
        ...meta,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: calls }, finish_reason: "tool_calls" }],
      })
    }
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({ ...meta, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const deltas = calls
      .map((c, i) => chunk({ tool_calls: [{ index: i, id: c.id, type: "function", function: c.function }] }, null))
      .join("")
    return new Response(`${chunk({ role: "assistant" }, null)}${deltas}${chunk({}, "tool_calls")}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    })
  }
  if (!body?.stream) {
    return Response.json({
      ...meta,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    })
  }
  const chunk = (delta, finish) =>
    `data: ${JSON.stringify({ ...meta, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  return new Response(
    `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
  )
}

/** OpenAI-compatible fetch hook for the Wabi provider. */
export function wabiChatFetch(getAuth, { log = () => {}, timeoutMs = 300_000, keepThreads = false, fetchImpl = globalThis.fetch } = {}) {
  const threads = new Map() // conversation key -> { threadId, count }
  return async (input, init = {}) => {
    const request = input instanceof Request && init?.body === undefined ? input : new Request(input, init)
    let url
    try { url = new URL(request.url) } catch { return errorResponse(400, "Invalid URL") }
    if (request.method !== "POST" || !/\/chat\/completions\/?$/.test(url.pathname)) {
      return errorResponse(404, "Wabi supports OpenAI Chat Completions only (/v1/chat/completions)")
    }
    let body
    try { body = await request.json() } catch { return errorResponse(400, "Request body is not valid JSON") }
    if (typeof body?.model !== "string" || !Object.hasOwn(MODELS, body.model)) {
      return errorResponse(400, `Unknown Wabi model: ${String(body?.model ?? "")}`)
    }
    if (!Array.isArray(body.messages) || !body.messages.length) return errorResponse(400, "messages is required")
    const tools = Array.isArray(body.tools) ? body.tools : []
    const sessionHeader = request.headers.get("x-magpie-session") || request.headers.get("x-session-id") || ""
    const prefix = body.messages
      .slice(0, -1)
      .map((m) => `${m?.role || ""}:${typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "")}`)
      .join("\n")
    const key = sessionHeader || conversationKey(prefix || `${body.messages[0]?.role || ""}:${JSON.stringify(body.messages[0]?.content ?? "")}`)
    let entry = threads.get(key)
    if (entry && entry.count > body.messages.length) {
      threads.delete(key)
      entry = null
    }
    let prompt
    let threadId = ""
    if (entry && entry.count <= body.messages.length) {
      const fresh = body.messages.slice(entry.count).filter((m) => ["user", "tool", "system", "developer"].includes(m?.role))
      const msgs = fresh.length ? fresh : body.messages.slice(-1)
      prompt = buildTranscript(msgs, { tools })
      if (tools.length) {
        prompt += '\n\n[Instruction]\nContinue the conversation. If you need tools, reply with ONLY {"tool_calls":[{"name":"<tool name>","arguments":{...}}]}; otherwise reply with the final answer as plain text.'
      }
      threadId = entry.threadId
    } else {
      prompt = buildTranscript(body.messages, { tools })
    }
    if (!prompt.trim()) return errorResponse(400, "messages has no text content")

    const auth = await getAuth()
    if (!auth || (auth.type !== "api" && auth.type !== "oauth") || !auth.key) {
      return errorResponse(401, "Wabi is not signed in. Add a Wabi refresh token in Magpie.", { "X-Magpie-Sign-In": "expired" })
    }
    const session = new WabiSession(auth, { fetchImpl, log })
    try {
      const result = await runWabiTurn(session, prompt, {
        signal: request.signal,
        timeoutMs,
        keepThread: true,
        threadId,
        log,
      })
      threads.set(key, { threadId: result.threadId, count: body.messages.length })
      if (threads.size > 64) {
        const oldKey = threads.keys().next().value
        const old = threads.get(oldKey)
        threads.delete(oldKey)
        if (old?.threadId) {
          try {
            const res = await session.api(`/api/v1/threads/${encodeURIComponent(old.threadId)}`, { method: "DELETE" })
            await res.body?.cancel?.().catch(() => {})
          } catch {}
        }
      }
      const toolCalls = parseToolCalls(result.text, tools)
      return completionResponse(body, result.text, toolCalls)
    } catch (e) {
      if (e?.name === "AbortError") return errorResponse(499, "Request cancelled")
      log("warn", `wabi: ${e?.message ?? e}`)
      const headers = {}
      if (e?.status === 401 || e?.expired) headers["X-Magpie-Sign-In"] = "expired"
      return errorResponse(e?.status && e.status >= 400 && e.status < 500 ? e.status : 502, String(e?.message ?? e), headers)
    }
  }
}
