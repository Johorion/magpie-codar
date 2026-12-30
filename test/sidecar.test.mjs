// The official Codar desktop daemon bridge: its args are read from the
// renderer command line, requests keep the cloud-network payload, and the
// ordinary fetch stays as the fallback when no daemon answers.

import assert from "node:assert/strict"
import { test } from "node:test"

import { officialURL, parseSidecarArgs, sidecarPayloadOf } from "../lib/official.mjs"
import { testables } from "../lib/internal.mjs"

testables.sidecarRequest = null

test("the official renderer command line gives the sidecar url and per-run token", () => {
  const line = `"D:\\AI\\codar-desktop\\Codar科搭.exe" --type=renderer --lang=zh-CN --codar-api-base=http://127.0.0.1:51433 --codar-api-token=abc123 /prefetch:1`
  assert.deepEqual(parseSidecarArgs(line), { url: "http://127.0.0.1:51433", token: "abc123" })
  const live = `"Codar科搭.exe" --type=renderer --codar-api-base=http://127.0.0.1:51433 --codar-api-token=${"a1".repeat(32)} /prefetch:1`
  assert.equal(parseSidecarArgs(live).token, "a1".repeat(32))
  assert.equal(parseSidecarArgs("nothing to read"), null)
})

test("the sidecar request carries the official cloud-auth-request payload", () => {
  assert.deepEqual(
    sidecarPayloadOf("https://api.claw.speedai.com/v1/codar/models?x=1", { method: "GET" }),
    { target: "speedai", path: "/v1/codar/models?x=1", method: "GET", authorization: "" },
  )
  assert.deepEqual(
    sidecarPayloadOf("https://api.kuaipaper.com/v1/gettoken", {
      method: "POST",
      headers: { Authorization: "Bearer token-1" },
      body: JSON.stringify({ username: "u", token: 0 }),
    }),
    { target: "account", path: "/v1/gettoken", method: "POST", authorization: "Bearer token-1", body: { username: "u", token: 0 } },
  )
  assert.equal(sidecarPayloadOf("https://evil.example/v1/codar/models", { method: "GET" }), null)
  // The official cloud-network allowlist is stricter than an https hostname:
  // no plain http, no explicit port, no userinfo, and the four official hosts
  // only (the web host goes to the account target, as the official app maps it).
  assert.equal(sidecarPayloadOf("http://api.claw.speedai.com/v1/codar/models", { method: "GET" }), null)
  assert.equal(sidecarPayloadOf("https://api.claw.speedai.com:8443/v1/codar/models", { method: "GET" }), null)
  assert.equal(sidecarPayloadOf("https://user:pw@api.claw.speedai.com/v1/codar/models", { method: "GET" }), null)
  assert.equal(officialURL("https://codar-web.speedai.com/ct4.js"), true)
  assert.equal(sidecarPayloadOf("https://codar-web.speedai.com/ct4.js", { method: "GET" }).target, "account")
})

test("request answers through the sidecar bridge first and falls back without one", async () => {
  const before = testables.sidecarRequest
  let called = null
  let fetched = 0
  try {
    testables.sidecarRequest = async (url) => {
      called = url
      return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const through = await testables.request("https://api.claw.speedai.com/v1/codar/models", {
      method: "GET",
      fetchImpl: async () => { fetched += 1; throw new Error("fetch must not run when the sidecar answers") },
    })
    assert.equal(through.data[0].id, "m1")
    assert.equal(called, "https://api.claw.speedai.com/v1/codar/models")
    assert.equal(fetched, 0)
    testables.sidecarRequest = async () => null
    const fallback = await testables.request("https://api.claw.speedai.com/v1/codar/models", {
      method: "GET",
      fetchImpl: async () => {
        fetched += 1
        return new Response(JSON.stringify({ data: [{ id: "m2" }] }), { status: 200, headers: { "content-type": "application/json" } })
      },
    })
    assert.equal(fallback.data[0].id, "m2")
    assert.equal(fetched, 1)
  } finally {
    testables.sidecarRequest = before
  }
})
