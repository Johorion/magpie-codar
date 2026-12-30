// Docker sign-in: a fixed port and an optional public origin let the loopback
// sign-in page be reached through a published port or an SSH tunnel without
// weakening its Host/Origin checks.

import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { test } from "node:test"

import { startSignIn } from "../lib/signinpage.mjs"

const stubs = {
  sendCode: async () => {},
  verifyCode: async () => ({}),
  qrcode: async () => ({ scene: "s", qrUrl: "data:image/png;base64,AA==" }),
  status: async () => ({ state: "waiting" }),
}

const freePort = () => new Promise((resolve, reject) => {
  const server = createServer()
  server.once("error", reject)
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port
    server.close(() => resolve(port))
  })
})

const send = (port, method, path, headers, body) => new Promise((resolve, reject) => {
  const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
    res.resume()
    res.on("end", () => resolve(res.statusCode))
  })
  req.on("error", reject)
  if (body) req.write(body)
  req.end()
})

test("the sign-in page keeps loopback and a random port by default", async () => {
  const page = await startSignIn(stubs)
  try {
    assert.match(page.url, /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{32}\/$/)
  } finally {
    page.close()
  }
})

test("a fixed bind port stays reachable through a tunnel at 127.0.0.1", async () => {
  const port = await freePort()
  const page = await startSignIn({ ...stubs, bindHost: "0.0.0.0", listenPort: port })
  try {
    const path = new URL(page.url).pathname
    assert.equal(await send(port, "GET", path, { host: `127.0.0.1:${port}` }), 200)
  } finally {
    page.close()
  }
})

test("a public origin returns the Docker callback URL and accepts its Host", async () => {
  const port = await freePort()
  const origin = `http://nas.local:${port}`
  const page = await startSignIn({ ...stubs, bindHost: "127.0.0.1", listenPort: port, publicOrigin: origin })
  try {
    const parsed = new URL(page.url)
    assert.equal(parsed.origin, origin)
    assert.equal(await send(port, "GET", parsed.pathname, { host: `nas.local:${port}` }), 200)
    assert.equal(await send(port, "GET", parsed.pathname, { host: `127.0.0.1:${port}` }), 403)
    const good = await send(port, "POST", `${parsed.pathname}tab`, {
      host: `nas.local:${port}`,
      origin,
      "content-type": "application/json",
    }, JSON.stringify({ tab: "sms" }))
    assert.notEqual(good, 403)
    const bad = await send(port, "POST", `${parsed.pathname}tab`, {
      host: `nas.local:${port}`,
      origin: "http://evil.example",
      "content-type": "application/json",
    }, JSON.stringify({ tab: "sms" }))
    assert.equal(bad, 403)
  } finally {
    page.close()
  }
})
