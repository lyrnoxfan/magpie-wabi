import assert from "node:assert/strict"
import test from "node:test"
import { buildTranscript, parseRefreshToken, runWabiTurn, wabiChatFetch } from "../wabi.mjs"

test("parseRefreshToken accepts bare, JSON and Android XML values", () => {
  const token = "test-refresh-token-12345678901234567890"
  assert.equal(parseRefreshToken(token), token)
  assert.equal(parseRefreshToken(JSON.stringify({ refresh_token: token })), token)
  assert.equal(parseRefreshToken(`<string name="x">{&quot;refresh_token&quot;:&quot;${token}&quot;}</string>`), token)
  assert.equal(parseRefreshToken("not a token"), "")
})

test("buildTranscript preserves roles and tool history as text", () => {
  const transcript = buildTranscript([
    { role: "system", content: "Be concise" },
    { role: "user", content: "hello" },
    { role: "assistant", content: null, tool_calls: [{ function: { name: "search", arguments: "{}" } }] },
    { role: "tool", content: "result" },
  ])
  assert.match(transcript, /\[System\]\nBe concise/)
  assert.match(transcript, /\[User\]\nhello/)
  assert.match(transcript, /search\(\{\}\)/)
  assert.match(transcript, /\[Tool\]\nresult/)
})

test("runWabiTurn polls a completed assistant message and cleans up", async () => {
  const calls = []
  let poll = 0
  const session = {
    async json(path, opts) {
      calls.push(["json", path, opts?.method])
      if (path === "/api/v1/threads") return { thread: { id: "thread-1" } }
      if (path === "/api/v1/threads/thread-1/messages" && opts?.method === "POST") return { turn_id: "turn-1" }
      if (path.startsWith("/api/v1/threads/thread-1/messages?")) {
        poll++
        return { items: poll < 2 ? [] : [{ role: "assistant", status: "completed", turn_id: "turn-1", client_id: "sabi-agent-message:turn-1:call-1", blocks: [{ type: "text", text: "ok" }] }, { role: "assistant", status: "completed", turn_id: "turn-1", client_id: "sabi-agent-reply:turn-1", blocks: [] }] }
      }
      throw new Error(`unexpected ${path}`)
    },
    async api(path, opts) {
      calls.push(["api", path, opts?.method])
      return new Response(null, { status: 204 })
    },
  }
  const result = await runWabiTurn(session, "hello", { timeoutMs: 5000 })
  assert.equal(result.text, "ok")
  assert.deepEqual(calls.at(-1), ["api", "/api/v1/threads/thread-1", "DELETE"])
})

test("wabiChatFetch returns OpenAI-compatible non-streaming output", async () => {
  const fakeSession = {
    async json(path, opts) {
      if (path === "/api/v1/threads") return { thread: { id: "thread-1" } }
      if (path.endsWith("/messages") && opts?.method === "POST") return { turn_id: "turn-1" }
      return { items: [{ role: "assistant", status: "completed", turn_id: "turn-1", client_id: "sabi-agent-message:turn-1:call-1", blocks: [{ type: "text", text: "hello" }] }, { role: "assistant", status: "completed", turn_id: "turn-1", client_id: "sabi-agent-reply:turn-1", blocks: [] }] }
    },
    async api(path, opts) { if (opts?.method === "DELETE") return new Response(null, { status: 204 }); return new Response(null, { status: 200 }) },
  }
  const old = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://securetoken.googleapis.com")) return Response.json({ id_token: "id", user_id: "uid", expires_in: 3600 })
    return Response.json({})
  }
  try {
    // Replace the turn runner's network-facing session by making the auth
    // token flow real and the Wabi endpoints deterministic through fetch.
    const fakeFetch = async (url, init) => {
      if (String(url).startsWith("https://securetoken.googleapis.com")) return Response.json({ id_token: "id", user_id: "uid", expires_in: 3600 })
      const path = new URL(url).pathname + new URL(url).search
      if (path === "/api/v1/threads" && init.method === "POST") return Response.json({ thread: { id: "thread-1" } }, { status: 201 })
      if (path === "/api/v1/threads/thread-1/messages" && init.method === "POST") return Response.json({ turn_id: "turn-1" }, { status: 201 })
      if (path.startsWith("/api/v1/threads/thread-1/messages?")) return Response.json({ items: [{ role: "assistant", status: "completed", turn_id: "turn-1", client_id: "sabi-agent-message:turn-1:call-1", blocks: [{ type: "text", text: "hello" }] }, { role: "assistant", status: "completed", turn_id: "turn-1", client_id: "sabi-agent-reply:turn-1", blocks: [] }] })
      if (path === "/api/v1/threads/thread-1") return new Response(null, { status: 204 })
      if (path === "/api/v1/me") return Response.json({ id: "uid" })
      return Response.json({})
    }
    const fetcher = wabiChatFetch(async () => ({ type: "api", key: "refresh-token-test-12345678901234567890", metadata: {} }), { timeoutMs: 5000, fetchImpl: fakeFetch })
    const response = await fetcher("https://wabi.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "wabi", messages: [{ role: "user", content: "hi" }] }) })
    assert.equal(response.status, 200)
    const json = await response.json()
    assert.equal(json.choices[0].message.content, "hello")
  } finally {
    globalThis.fetch = old
  }
})

test("parseToolCalls reads Wabi's emulated JSON and ignores unknown tools", async () => {
  const { parseToolCalls } = await import("../wabi.mjs")
  const tools = [{ type: "function", function: { name: "read_file" } }]
  assert.deepEqual(parseToolCalls('```json\n{"tool_calls":[{"name":"read_file","arguments":{"path":"a.txt"}}]}\n```', tools), [
    { name: "read_file", arguments: '{"path":"a.txt"}' },
  ])
  assert.equal(parseToolCalls('{"tool_calls":[{"name":"other","arguments":{}}]}', tools), null)
  assert.equal(parseToolCalls("plain answer", tools), null)
})

test("wabiChatFetch reuses one Wabi thread for a session and returns tool_calls", async () => {
  const requests = []
  const fakeFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.startsWith("https://securetoken.googleapis.com")) return Response.json({ id_token: "id", user_id: "uid", expires_in: 3600 })
    const path = new URL(u).pathname + new URL(u).search
    requests.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : null })
    if (path === "/api/v1/threads" && init.method === "POST") return Response.json({ thread: { id: "thread-tools" } }, { status: 201 })
    if (path === "/api/v1/threads/thread-tools/messages" && init.method === "POST") return Response.json({ turn_id: "turn-tools" }, { status: 201 })
    if (path.startsWith("/api/v1/threads/thread-tools/messages?")) return Response.json({ items: [
      { role: "assistant", status: "completed", turn_id: "turn-tools", client_id: "sabi-agent-message:turn-tools:call-1", blocks: [{ type: "text", text: '{"tool_calls":[{"name":"read_file","arguments":{"path":"README.md"}}]}' }] },
      { role: "assistant", status: "completed", turn_id: "turn-tools", client_id: "sabi-agent-reply:turn-tools", blocks: [] },
    ] })
    if (path === "/api/v1/threads/thread-tools") return new Response(null, { status: 204 })
    return Response.json({})
  }
  const fetcher = wabiChatFetch(async () => ({ type: "api", key: "refresh-token-test-12345678901234567890", metadata: {} }), { timeoutMs: 5000, fetchImpl: fakeFetch })
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } } }]
  const headers = { "content-type": "application/json", "x-magpie-session": "session-tools" }
  const messages = [{ role: "system", content: "Be brief" }, { role: "user", content: "Read README.md" }]
  const first = await fetcher("https://wabi.invalid/v1/chat/completions", { method: "POST", headers, body: JSON.stringify({ model: "wabi", tools, messages }) })
  const firstJson = await first.json()
  assert.equal(firstJson.choices[0].finish_reason, "tool_calls")
  assert.equal(firstJson.choices[0].message.tool_calls[0].function.name, "read_file")
  assert.equal(requests.filter((r) => r.path === "/api/v1/threads").length, 1)
  // The second call must not create another thread and must send only the tool result.
  const secondMessages = [...messages, { role: "assistant", content: null, tool_calls: firstJson.choices[0].message.tool_calls }, { role: "tool", tool_call_id: "x", content: "README contents" }]
  const second = await fetcher("https://wabi.invalid/v1/chat/completions", { method: "POST", headers, body: JSON.stringify({ model: "wabi", tools, messages: secondMessages }) })
  assert.equal(second.status, 200)
  assert.equal(requests.filter((r) => r.path === "/api/v1/threads").length, 1)
  const sent = requests.filter((r) => r.path === "/api/v1/threads/thread-tools/messages" && r.method === "POST")
  assert.equal(sent.length, 2)
  assert.match(sent[1].body.blocks[0].text, /README contents/)
  assert.doesNotMatch(sent[1].body.blocks[0].text, /Be brief/)
})
