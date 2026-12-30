// The Trae-shaped browser callback: the plugin serves Codar's login page on
// loopback, rewrites its codar://login?code=... jump to /authorize, and trades
// code + verifier for the account token.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { test } from "node:test"

import { startBrowserCallbackLogin } from "../lib/callbacklogin.mjs"
import { CodarPlugin } from "../index.mjs"

const listen = (handler) => new Promise((resolve) => {
  const server = createServer(handler)
  server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
})

const fakeUpstream = () => listen((req, res) => {
  if (req.url.startsWith("/login")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end('<!doctype html><script type="module" src="/assets/app.js"></script>')
    return
  }
  if (req.url === "/assets/app.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" })
    res.end("const go = (n) => { window.location.href = `codar://login?code=${n}` }")
    return
  }
  res.writeHead(404)
  res.end("not found")
})

test("serves the vendor login page with the callback rewritten to /authorize", async () => {
  const up = await fakeUpstream()
  let seen = null
  const page = await startBrowserCallbackLogin({
    exchange: async (code, verifier) => {
      seen = { code, verifier }
      return "token-1"
    },
    upstream: up.url,
  })
  try {
    const parsed = new URL(page.url)
    assert.equal(parsed.hostname, "127.0.0.1")
    assert.equal(parsed.pathname, "/login")
    const challenge = parsed.searchParams.get("app")
    const state = parsed.searchParams.get("state")
    assert.match(challenge, /^[0-9a-f]{64}$/)
    assert.match(state, /^[0-9a-f]{32}$/)
    assert.equal(parsed.searchParams.get("auth_callback_url"), `http://127.0.0.1:${parsed.port}/authorize`)

    const html = await (await fetch(page.url)).text()
    assert.match(html, /\/assets\/app\.js/)
    const js = await (await fetch(`http://127.0.0.1:${parsed.port}/assets/app.js`)).text()
    assert.match(js, new RegExp(`/authorize\\?state=${state}&code=`))
    assert.equal(js.includes("codar://login?code="), false)

    const wrong = await fetch(`http://127.0.0.1:${parsed.port}/authorize?state=wrong&code=${"a".repeat(48)}`)
    assert.equal(wrong.status, 403)

    const code = "a".repeat(48)
    const ok = await fetch(`http://127.0.0.1:${parsed.port}/authorize?state=${state}&code=${code}`)
    assert.equal(ok.status, 200)
    const got = await page.wait()
    assert.deepEqual(got, { token: "token-1" })
    assert.equal(seen.code, code)
    assert.equal(createHash("sha256").update(seen.verifier).digest("hex"), challenge)
  } finally {
    page.close()
    up.server.close()
  }
})

test("an exchange failure fails the callback sign-in", async () => {
  const up = await fakeUpstream()
  const page = await startBrowserCallbackLogin({
    exchange: async () => { throw new Error("登录已过期") },
    upstream: up.url,
  })
  try {
    const parsed = new URL(page.url)
    const state = parsed.searchParams.get("state")
    await fetch(`http://127.0.0.1:${parsed.port}/authorize?state=${state}&code=${"b".repeat(48)}`)
    assert.deepEqual(await page.wait(), { error: "登录已过期" })
  } finally {
    page.close()
    up.server.close()
  }
})

test("the plugin exposes the callback sign-in method and cancels cleanly", async () => {
  const previous = process.env.CODAR_LEGACY_LOGIN
  delete process.env.CODAR_LEGACY_LOGIN
  let p
  try {
    p = await CodarPlugin({})
    assert.deepEqual(p.auth.methods.map((m) => m.label), ["科搭令牌（留空读本机）", "科搭网页回调登录"])
    const method = p.auth.methods.find((m) => m.label === "科搭网页回调登录")
    assert.ok(method, "the callback sign-in method is listed")
    assert.equal(method.type, "oauth")
    const ctl = new AbortController()
    const started = await method.authorize(undefined, { signal: ctl.signal })
    const pending = started.callback(undefined, { signal: ctl.signal })
    try {
      assert.equal(started.method, "auto")
      assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/login\?app=[0-9a-f]{64}/)
    } finally {
      ctl.abort()
    }
    assert.deepEqual(await pending, { type: "failed", error: "登录已取消" })
  } finally {
    if (previous === undefined) delete process.env.CODAR_LEGACY_LOGIN
    else process.env.CODAR_LEGACY_LOGIN = previous
  }
})

test("an invite code is planted in the vendor page's own localStorage key", async () => {
  const up = await fakeUpstream()
  const page = await startBrowserCallbackLogin({
    exchange: async () => "token-1",
    upstream: up.url,
    inviteCode: "yp2ylb",
  })
  try {
    const parsed = new URL(page.url)
    assert.equal(parsed.pathname, "/login")
    assert.match(parsed.searchParams.get("app"), /^[0-9a-f]{64}$/)
    const html = await (await fetch(page.url)).text()
    assert.match(html, /\/assets\/app\.js/)
    assert.match(html, /localStorage\.setItem\("codar-invite","YP2YLB"\)/)
  } finally {
    page.close()
    up.server.close()
  }
})
