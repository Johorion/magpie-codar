// The invite code rides the vendor's login endpoints as invite_code, the same
// field the official /i/<code> invite link fills in.

import assert from "node:assert/strict"
import { test } from "node:test"

import { login, testables } from "../lib/internal.mjs"

const mkToken = (claims) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.sig`
}

test("login carries the invite code when one is given", async () => {
  const native = testables.nativeFetch
  const sidecar = testables.sidecarRequest
  const realFetch = globalThis.fetch
  let seen = null
  try {
    testables.nativeFetch = null
    testables.sidecarRequest = null
    globalThis.fetch = async (url, init) => {
      seen = { url: String(url), body: JSON.parse(String(init?.body ?? "{}")) }
      const token = mkToken({ username: "user_1", exp: Math.floor(Date.now() / 1000) + 3600 })
      return new Response(JSON.stringify({ code: 200, data: { token, username: "user_1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    await login("user_1", "pw", { inviteCode: "yp2ylb" })
    assert.equal(seen.url, "https://api.kuaipaper.com/v1/login")
    assert.equal(seen.body.username, "user_1")
    assert.equal(seen.body.password, "pw")
    assert.equal(seen.body.invite_code, "YP2YLB")
    await login("user_1", "pw")
    assert.equal("invite_code" in seen.body, false)
  } finally {
    globalThis.fetch = realFetch
    testables.nativeFetch = native
    testables.sidecarRequest = sidecar
  }
})
