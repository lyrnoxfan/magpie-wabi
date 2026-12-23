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
