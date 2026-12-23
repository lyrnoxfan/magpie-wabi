#!/usr/bin/env node
// Standalone OpenAI-compatible reverse proxy for Wabi (wabi.ai).
//
//   node proxy.mjs
//   → http://127.0.0.1:3426/v1/chat/completions
//
// Credentials, in order: WABI_REFRESH_TOKEN (+ optional WABI_UID), or the
// JSON file $WABI_AUTH_FILE / ~/.config/wabi-proxy/auth.json:
//   { "refreshToken": "AMf-vB...", "uid": "..." }

import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { MODELS, wabiChatFetch } from "./wabi.mjs"

const HOST = process.env.WABI_PROXY_HOST || "127.0.0.1"
const PORT = Number(process.env.WABI_PROXY_PORT || 3426)
const PROXY_KEY = process.env.WABI_PROXY_KEY || ""

function loadCredential() {
  if (process.env.WABI_REFRESH_TOKEN) {
    return { type: "api", key: process.env.WABI_REFRESH_TOKEN.trim(), metadata: { uid: process.env.WABI_UID || "" } }
  }
  const file = process.env.WABI_AUTH_FILE || join(homedir(), ".config", "wabi-proxy", "auth.json")
  try {
    const j = JSON.parse(readFileSync(file, "utf8"))
    const key = String(j.refreshToken || j.refresh_token || "").trim()
    if (key) return { type: "api", key, metadata: { uid: String(j.uid || "") } }
  } catch {}
  return null
}

const fetchWabi = wabiChatFetch(async () => loadCredential(), {
  log: (level, message) => console.error(`[wabi:${level}] ${message}`),
  timeoutMs: Number(process.env.WABI_TIMEOUT_MS || 300_000),
  keepThreads: process.env.WABI_KEEP_THREADS === "1",
})

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
  res.end(typeof body === "string" ? body : JSON.stringify(body))
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`)
    if (PROXY_KEY && req.headers.authorization !== `Bearer ${PROXY_KEY}`) {
      return send(res, 401, { error: { message: "Invalid proxy API key", type: "authentication_error" } })
    }
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, service: "wabi-proxy" })
    if (req.method === "GET" && url.pathname === "/v1/models") {
      return send(res, 200, {
        object: "list",
        data: Object.entries(MODELS).map(([id, m]) => ({ id, object: "model", created: 0, owned_by: "wabi", name: m.name })),
      })
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const raw = Buffer.concat(chunks)
      const upstream = await fetchWabi(`http://wabi.invalid/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw,
        signal: AbortSignal.any?.([AbortSignal.timeout(Number(process.env.WABI_TIMEOUT_MS || 300_000) + 30_000)]) ?? undefined,
      })
      const headers = {}
      upstream.headers.forEach((v, k) => { headers[k] = v })
      res.writeHead(upstream.status, headers)
      if (upstream.body) {
        for await (const c of upstream.body) res.write(c)
      }
      res.end()
      return
    }
    send(res, 404, { error: { message: "Not found. Use /v1/chat/completions or /v1/models." } })
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: { message: String(e?.message ?? e) } })
    else res.end()
  }
})

server.listen(PORT, HOST, () => {
  console.log(`wabi-proxy listening on http://${HOST}:${PORT}/v1 (OpenAI Chat Completions)`)
  if (!loadCredential()) console.warn("No Wabi credential yet: set WABI_REFRESH_TOKEN or write ~/.config/wabi-proxy/auth.json")
})
