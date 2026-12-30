// Browser callback sign-in, shaped like Trae's: the plugin serves the vendor's
// own login page on loopback, turns the page's codar://login?code=... redirect
// into a request to this server's /authorize, and exchanges code + verifier
// for the account's token.
//
// Codar's web login page hard-codes the codar:// scheme (electron/browser-login.cjs
// reads that one-time code), so a plain HTTP callback cannot be passed to the
// vendor page. Proxying the page lets the same JavaScript finish at 127.0.0.1;
// everything else still comes from codar.speedai.com.

import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"

const UPSTREAM = "https://codar.speedai.com"
const LOGIN_PATH = "/login"
const CALLBACK_PATH = "/authorize"
const CODE_RE = /^[0-9a-f]{48}$/
const TTL_MS = 10 * 60 * 1000

const originOf = (raw, fallback) => {
  try {
    const url = new URL(String(raw))
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return fallback
    return url.origin
  } catch {
    return fallback
  }
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

const pageHtml = (ok, title, text) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title></head>
<body style="font:16px/1.6 system-ui,sans-serif;padding:32px;color:#111">
<h2>${esc(title)}</h2><p>${esc(text)}</p></body></html>`

const send = (res, status, body, type = "text/plain; charset=utf-8") => {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
  res.end(body)
}

// startBrowserCallbackLogin serves the vendor login page from localhost and
// resolves `wait()` with { token } after /authorize exchanges the code.
export function startBrowserCallbackLogin({
  exchange,
  bindHost = "127.0.0.1",
  listenPort = 0,
  publicOrigin = "",
  inviteCode = "",
  upstream = UPSTREAM,
  ttlMs = TTL_MS,
  fetchImpl = fetch,
  clean = (said) => String(said ?? "").slice(0, 300),
} = {}) {
  if (typeof exchange !== "function") throw new Error("exchange is required")
  const verifier = randomBytes(32).toString("hex")
  const challenge = createHash("sha256").update(verifier).digest("hex")
  const state = randomBytes(16).toString("hex")
  const invite = /^[A-Za-z0-9]{4,12}$/.test(String(inviteCode ?? "").trim().toUpperCase())
    ? String(inviteCode).trim().toUpperCase()
    : ""
  let over = false
  let closed = false
  let settle
  const done = new Promise((resolve) => {
    settle = resolve
  })
  let timer
  const finish = (result) => {
    if (over) return
    over = true
    settle(result)
    clearTimeout(timer)
    setTimeout(() => server.close(), 5000).unref?.()
  }
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    server.close()
    if (!over) {
      over = true
      settle(null)
    }
  }

  const server = createServer(async (req, res) => {
    const reqURL = new URL(req.url ?? "/", "http://127.0.0.1")
    if (reqURL.pathname === CALLBACK_PATH) {
      if (req.method !== "GET") return send(res, 405, "method not allowed")
      if (over) return send(res, 200, pageHtml(true, "登录已完成", "请回到 Magpie。"), "text/html; charset=utf-8")
      if (reqURL.searchParams.get("state") !== state) {
        return send(res, 403, pageHtml(false, "登录回调无效", "state 不匹配，请从 Magpie 重新开始登录。"), "text/html; charset=utf-8")
      }
      const code = String(reqURL.searchParams.get("code") ?? "")
      if (!CODE_RE.test(code)) {
        finish({ error: "登录回调缺少有效 code" })
        return send(res, 400, pageHtml(false, "登录未完成", "登录回调缺少有效 code。"), "text/html; charset=utf-8")
      }
      try {
        const token = await exchange(code, verifier)
        if (!token) throw new Error("科搭未返回登录凭据")
        finish({ token })
        return send(res, 200, pageHtml(true, "登录成功", "已登录科搭，可以关闭此页面回到 Magpie。"), "text/html; charset=utf-8")
      } catch (e) {
        const why = clean(e?.message ?? e ?? "登录失败")
        finish({ error: why })
        return send(res, 200, pageHtml(false, "登录未完成", why), "text/html; charset=utf-8")
      }
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed")
    let target
    try {
      target = new URL(req.url ?? "/", upstream)
    } catch {
      return send(res, 400, "bad request")
    }
    if (target.origin !== new URL(upstream).origin) return send(res, 400, "bad request")
    let up
    try {
      up = await fetchImpl(target, {
        method: req.method,
        redirect: "manual",
        headers: {
          accept: req.headers.accept || "*/*",
          "user-agent": req.headers["user-agent"] || "Mozilla/5.0",
        },
      })
    } catch (e) {
      return send(res, 502, `codar upstream unreachable: ${String(e?.message ?? e).slice(0, 200)}`)
    }
    const type = up.headers.get("content-type") || "application/octet-stream"
    const textual = /javascript|text\/html|text\/css|application\/json/i.test(type) || /\.js(?:$|\?)/.test(reqURL.pathname)
    if (!textual) {
      const body = Buffer.from(await up.arrayBuffer())
      res.writeHead(up.status, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      })
      return res.end(req.method === "HEAD" ? undefined : body)
    }
    let text = await up.text()
    if (/javascript/i.test(type) || /\.js(?:$|\?)/.test(reqURL.pathname)) {
      text = text.replaceAll("codar://login?code=", `${CALLBACK_PATH}?state=${state}&code=`)
    }
    if (invite && /text\/html/i.test(type)) {
      // The vendor page's router renders /login from location.pathname, and
      // its login functions read the invite code from localStorage. Set the
      // same key its /i/<code> landing page writes before the app boots.
      const tag = `<script>try{localStorage.setItem("codar-invite",${JSON.stringify(invite)})}catch(e){}</script>`
      text = /<head[^>]*>/i.test(text) ? text.replace(/<head[^>]*>/i, (m) => m + tag) : tag + text
    }
    if (text.length > 8 * 1024 * 1024) text = text.slice(0, 8 * 1024 * 1024)
    res.writeHead(up.status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    })
    res.end(req.method === "HEAD" ? undefined : text)
  })

  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(listenPort, bindHost, () => {
      const actualPort = server.address().port
      const origin = originOf(publicOrigin, `http://127.0.0.1:${actualPort}`)
      // state lets /authorize tell this sign-in's callback apart from a
      // stranger's; auth_callback_url is the loopback address Magpie's
      // pasted-callback flow looks for when the browser is on another machine.
      const query = new URLSearchParams({
        app: challenge,
        state,
        auth_callback_url: `http://127.0.0.1:${actualPort}${CALLBACK_PATH}`,
      })
      const url = `${origin}${LOGIN_PATH}?${query}`
      timer = setTimeout(() => finish({ error: "登录超时，请重新登录" }), ttlMs)
      timer.unref?.()
      const wait = async (signal) => {
        if (signal?.aborted) {
          close()
          return null
        }
        return await new Promise((res2) => {
          const onAbort = () => {
            close()
            res2(null)
          }
          signal?.addEventListener?.("abort", onAbort, { once: true })
          done.then((result) => {
            signal?.removeEventListener?.("abort", onAbort)
            res2(result)
          })
        })
      }
      resolve({ url, wait, close })
    })
  })
}

export const _internal = { originOf, pageHtml }
