// Wabi provider plugin for magpie / OpenCode.
//
// Wabi (wabi.ai) is a subscription assistant app with no public API. This
// plugin signs in with the Firebase refresh token from a Wabi client the user
// already signed in to, and relays each chat completion through Wabi's own
// private API. It exposes one model, `wabi/wabi`.

import { MODELS, WABI_BASE, parseRefreshToken, refreshFirebaseToken, WabiSession, wabiChatFetch } from "./wabi.mjs"

const PROVIDER = "wabi"
const PLACEHOLDER_BASE = "https://wabi.invalid/v1"

export const WabiPlugin = async ({ client } = {}) => {
  const log = (level, message) => {
    try { client?.app?.log?.({ body: { service: PROVIDER, level, message: String(message) } }) } catch {}
  }
  return {
    config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        name: "Wabi",
        npm: "@ai-sdk/openai-compatible",
        api: PLACEHOLDER_BASE,
        models: MODELS,
      }
    },
    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "Wabi 刷新令牌（从已登录的 Wabi 客户端提取）",
          prompts: [
            {
              type: "password",
              key: "refreshToken",
              message: "Wabi 的 Firebase refresh token（可粘贴令牌本身、firebase_auth.xml 内容或含 refresh_token 的 JSON）",
              placeholder: "AMf-vB...",
              validate: (v) => (parseRefreshToken(v) ? undefined : "看起来不是 Wabi 的 refresh token"),
            },
          ],
          async authorize(inputs) {
            const refreshToken = parseRefreshToken(inputs?.refreshToken)
            if (!refreshToken) return { type: "failed", error: "没有读到有效的 refresh token" }
            try {
              const t = await refreshFirebaseToken(refreshToken)
              const session = new WabiSession({ key: refreshToken, metadata: { uid: t.uid } })
              const me = await session.json("/api/v1/me")
              const uid = me?.id || t.uid
              return {
                type: "success",
                key: refreshToken,
                accountId: me?.username || me?.email || uid,
                metadata: {
                  uid,
                  firebaseUid: t.uid,
                  username: me?.username || "",
                  email: me?.email || "",
                  displayName: me?.display_name || "",
                },
              }
            } catch (e) {
              return { type: "failed", error: `Wabi 登录校验失败：${e?.message ?? e}` }
            }
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth?.key) return {}
        return {
          baseURL: PLACEHOLDER_BASE,
          apiKey: "wabi",
          fetch: wabiChatFetch(getAuth, { log }),
        }
      },
    },
  }
}

export default WabiPlugin
