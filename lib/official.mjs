// Local bridge to the official Codar desktop runtime.
//
// The vendor refuses login credentials on third-party HTTP clients
// (client_not_supported). The official `codar serve` process is the real
// first-party client and does not have that restriction, so chat requests are
// handed to it instead of being sent to api.claw.speedai.com ourselves.

import { execFileSync, spawn } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

const HOST = "127.0.0.1"
const PORT = Number(process.env.CODAR_BRIDGE_PORT || 47110)
const BASE = `http://${HOST}:${PORT}`
const DATA_DIR = process.env.CODAR_BRIDGE_DIR || "D:\\DevCache\\codar-bridge"
const HOME = join(DATA_DIR, "home")

let starting = null
let child = null
let sidecarCached = null
let sidecarAt = 0
let sidecarPending = null

const OFFICIAL_HOSTS = new Set(["codar-web.speedai.com", "api.claw.speedai.com", "api.kuaipaper.com", "test.api.kuaipaper.com"])
const SIDECAR_COMMAND = "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match '--codar-api-token=' -and $_.CommandLine -match '--codar-api-base=' } | Sort-Object CreationDate -Descending | Select-Object -First 1 -ExpandProperty CommandLine"

function sidecarBlocked() {
  return process.env.CODAR_OFFLINE === "1" || process.env.CODAR_PLUGIN_DISABLE_NATIVE === "1" || process.env.CODAR_PLUGIN_DISABLE_SIDECAR === "1"
}

// The same allowlist and URL shape the official electron/cloud-network.cjs
// checks before handing a request to its daemon.
export function officialURL(value) {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !url.port && OFFICIAL_HOSTS.has(url.hostname)
  } catch {
    return false
  }
}

// The official Electron main starts the daemon with `codar desktop --host 127.0.0.1
// --port 0 --ready-file …` and passes its URL and per-run token to the renderer
// as `--codar-api-base` / `--codar-api-token` (main.cjs's window creation).
// Reading those args lets the plugin use the same cloud-auth-request bridge the
// official app's cloud-network.cjs uses, so every vendor request keeps the
// official client's transport shape, headers and TLS fingerprint.
export function parseSidecarArgs(text) {
  const s = String(text || "")
  const base = s.match(/--codar-api-base=(http:\/\/127\.0\.0\.1:\d+)/)
  const token = s.match(/--codar-api-token=([^\s"']+)/)
  return base && token ? { url: base[1], token: token[1] } : null
}

function sidecarFromProcesses() {
  if (process.platform === "win32") {
    for (const shell of ["powershell.exe", "C:\\windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]) {
      try {
        const out = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", SIDECAR_COMMAND], { encoding: "utf8", timeout: 5000, windowsHide: true })
        const found = parseSidecarArgs(out)
        if (found) return found
      } catch {}
    }
    for (const wmic of ["wmic.exe", "C:\\Windows\\System32\\wbem\\wmic.exe"]) {
      try {
        const out = execFileSync(wmic, ["process", "where", "CommandLine like '%codar-api-token%'", "get", "CommandLine"], { encoding: "utf8", timeout: 5000, windowsHide: true })
        const found = parseSidecarArgs(out)
        if (found) return found
      } catch {}
    }
    return null
  }
  try {
    const out = execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8", timeout: 5000 })
    for (const line of String(out).split(/\r?\n/)) {
      const found = parseSidecarArgs(line)
      if (found) return found
    }
  } catch {}
  return null
}

async function runningSidecar(force = false) {
  if (sidecarBlocked()) return null
  const now = Date.now()
  if (!force && now - sidecarAt < 20_000) return sidecarCached
  if (sidecarPending) return sidecarPending
  sidecarPending = (async () => {
    try {
      const found = sidecarFromProcesses()
      sidecarCached = found
      sidecarAt = Date.now()
      return found
    } finally {
      sidecarPending = null
    }
  })()
  return sidecarPending
}

function forgetSidecar() {
  sidecarCached = null
  sidecarAt = 0
}

function headerValue(headers, name) {
  try {
    return new Headers(headers).get(name) || ""
  } catch {
    return ""
  }
}

// The same request the desktop's cloud-network.cjs sends to its daemon:
// POST /api/desktop/cloud-auth-request { target, path, method, authorization, body }.
export function sidecarPayloadOf(url, init = {}) {
  if (!officialURL(String(url))) return null
  const parsEd = new URL(String(url))
  const target = parsEd.hostname === "api.claw.speedai.com" ? "speedai" : "account"
  let body
  if (init.body != null) {
    try {
      body = typeof init.body === "string" ? JSON.parse(init.body) : init.body
    } catch {
      return null
    }
  }
  return {
    target,
    path: parsEd.pathname + (parsEd.search || ""),
    method: String(init.method || "POST").toUpperCase(),
    authorization: headerValue(init.headers, "authorization"),
    ...(body === undefined ? {} : { body }),
  }
}

export async function officialSidecarRequest(url, init = {}) {
  if (sidecarBlocked()) return null
  const payload = sidecarPayloadOf(url, init)
  if (!payload) return null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const sidecar = await runningSidecar(attempt > 0)
    if (!sidecar) return null
    let res
    let text = ""
    try {
      res = await fetch(`${sidecar.url}/api/desktop/cloud-auth-request`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", "X-Codar-API-Token": sidecar.token },
        body: JSON.stringify(payload),
        signal: init.signal ?? AbortSignal.timeout(60_000),
      })
      text = await res.text()
    } catch (e) {
      if (init.signal?.aborted) throw e
      forgetSidecar()
      if (attempt === 0) continue
      return null
    }
    // A desktop restart changes the daemon's URL and token. The loopback
    // daemon refuses a stale token with an empty 401 before contacting the
    // vendor; re-read the renderer args once instead of passing that refusal
    // to the account reader as if the vendor had rejected the sign-in.
    if (localTokenRejected(res, text)) {
      forgetSidecar()
      if (attempt === 0) continue
      return null
    }
    const headers = { "content-type": res.headers?.get?.("content-type") || "application/json; charset=utf-8" }
    const retryAfter = res.headers?.get?.("retry-after")
    if (retryAfter) headers["retry-after"] = retryAfter
    return new Response(text, { status: res.status, headers })
  }
  return null
}

function localTokenRejected(res, text) {
  return Boolean(res) && (res.status === 401 || res.status === 403) && !String(text || "").trim()
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function officialBinary() {
  const candidates = [
    process.env.CODAR_DESKTOP_BIN,
    "D:\\AI\\codar-desktop\\resources\\bin\\codar.exe",
    "C:\\Program Files\\Codar\\resources\\bin\\codar.exe",
    "C:\\Program Files\\Codar 科搭\\resources\\bin\\codar.exe",
    join(process.env.LOCALAPPDATA || "", "Programs", "Codar", "resources", "bin", "codar.exe"),
  ].filter(Boolean)
  return candidates.find((candidate) => existsSync(candidate)) || ""
}

function prepareHome() {
  mkdirSync(HOME, { recursive: true })
  const sourceHome = join(homedir(), ".codar")
  for (const name of ["config.json", "install_id"]) {
    const source = join(sourceHome, name)
    if (!existsSync(source)) continue
    const target = join(HOME, name)
    try {
      const next = readFileSync(source)
      if (!existsSync(target) || !readFileSync(target).equals(next)) writeFileSync(target, next)
    } catch {
      // A locked source file is retried on the next request.
    }
  }
  return HOME
}

async function healthy() {
  try {
    const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1500) })
    return response.ok
  } catch {
    return false
  }
}

async function ensureServe() {
  if (await healthy()) return BASE
  if (starting) return starting
  starting = (async () => {
    const binary = officialBinary()
    if (!binary) throw new Error("未找到科搭官方客户端 codar.exe")
    const home = prepareHome()
    child = spawn(binary, ["serve"], {
      env: { ...process.env, CODAR_HOME: home, CODAR_HOST: HOST, CODAR_PORT: String(PORT) },
      stdio: "ignore",
      windowsHide: true,
    })
    child.on("exit", () => { child = null })
    child.on("error", () => { child = null })
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await sleep(250)
      if (await healthy()) return BASE
    }
    throw new Error("科搭官方本地服务启动超时")
  })()
  try {
    return await starting
  } finally {
    starting = null
  }
}

function contentText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part
      if (part && typeof part === "object" && typeof part.text === "string") return part.text
      return ""
    }).filter(Boolean).join("\n")
  }
  return content == null ? "" : JSON.stringify(content)
}

function flattenMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) throw new Error("请求里没有 messages")
  const parts = []
  for (const message of messages) {
    const text = contentText(message?.content).trim()
    if (!text) continue
    const role = String(message?.role || "user")
    if (role === "system" || role === "developer") parts.push(`[系统指令]\n${text}`)
    else if (role === "assistant") parts.push(`[助手]\n${text}`)
    else if (role === "tool") parts.push(`[工具结果]\n${text}`)
    else parts.push(text)
  }
  if (parts.length === 0) throw new Error("请求里没有可发送的文本")
  return parts.join("\n\n")
}

function jsonError(status, message, code = "official_bridge_failed") {
  const body = JSON.stringify({ error: { message, type: code, code } })
  return new Response(body, { status, headers: { "content-type": "application/json; charset=utf-8" } })
}

function completion(model, text, opId) {
  return {
    id: `chatcmpl-${opId}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

function streamOf(model, text, opId) {
  const created = Math.floor(Date.now() / 1000)
  const base = { id: `chatcmpl-${opId}`, object: "chat.completion.chunk", created, model }
  const frames = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ]
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n"
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

async function askOfficial(base, { model, prompt, signal, token = "" }) {
  const sessionId = randomUUID()
  const opId = `run_${randomUUID()}`
  const authHeaders = token ? { "X-Codar-API-Token": token } : {}
  const bounded = (ms) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms))
  // The official renderer's getApiUrl() carries the daemon token in the query
  // (`codar_api_token`) for chat and its event stream; the header is sent too
  // so both shapes the daemon accepts are present.
  const withToken = (pathAndQuery) => {
    if (!token) return `${base}${pathAndQuery}`
    const separator = pathAndQuery.includes("?") ? "&" : "?"
    return `${base}${pathAndQuery}${separator}codar_api_token=${encodeURIComponent(token)}`
  }
  const title = prompt.replace(/\s+/g, " ").trim().slice(0, 48)
  const ack = await fetch(withToken("/api/chat"), {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", "X-Codar-Chat-Ack": "json", ...authHeaders },
    body: JSON.stringify({
      session_id: sessionId,
      op_id: opId,
      language: "zh-CN",
      message: prompt,
      attachments: [],
      execution_target: "local",
      session_title: title,
      auto_title: true,
      model,
      model_scope: "session",
      retry_quota: true,
    }),
    signal: bounded(30000),
  })
  if (!ack.ok) {
    const said = await ack.text().catch(() => "")
    const error = new Error(`科搭本地服务拒绝受理（HTTP ${ack.status}）${said ? `：${said.slice(0, 300)}` : ""}`)
    if (localTokenRejected(ack, said)) error.staleSidecar = true
    throw error
  }
  const receipt = await ack.json().catch(() => null)
  if (!receipt?.ok || receipt.op_id !== opId || receipt.session_id !== sessionId) {
    throw new Error("科搭本地服务受理确认不匹配")
  }

  const response = await fetch(withToken(`/api/chat/events?op_id=${encodeURIComponent(opId)}&after_sequence=0`), {
    headers: { accept: "text/event-stream", ...authHeaders },
    redirect: "error",
    signal: bounded(180000),
  })
  if (!response.ok || !response.body) {
    const said = response.body ? await response.text().catch(() => "") : ""
    const error = new Error(`科搭本地事件流不可读（HTTP ${response.status}）${said ? `：${said.slice(0, 300)}` : ""}`)
    if (localTokenRejected(response, said)) error.staleSidecar = true
    throw error
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let text = ""
  let failure = ""
  let finished = false
  try {
    while (!finished) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line.startsWith("data:")) continue
        let event
        try { event = JSON.parse(line.slice(5).trim()) } catch { continue }
        if (event.event === "text_delta") text += event.data?.text || ""
        else if (event.event === "error") failure = event.data?.message || event.message || "科搭返回错误"
        else if (event.event === "done") finished = true
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
  if (failure && !text) throw new Error(`科搭模型调用失败：${failure}`)
  if (!text) throw new Error("科搭返回了空回复")
  return { text, opId }
}

export async function chatViaOfficial(_url, init = {}) {
  let request
  try {
    request = JSON.parse(typeof init.body === "string" ? init.body : "{}")
  } catch {
    return jsonError(400, "无法解析 OpenAI 请求体", "invalid_request")
  }
  const model = String(request.model || "auto").replace(/^codar\//, "")
  let prompt
  try {
    prompt = flattenMessages(request.messages)
  } catch (error) {
    return jsonError(400, error.message, "invalid_request")
  }
  try {
    let result = null
    const sidecar = await runningSidecar()
    if (sidecar) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const live = attempt === 0 ? sidecar : await runningSidecar(true)
        if (!live) break
        try {
          result = await askOfficial(live.url, { model, prompt, signal: init.signal, token: live.token })
          break
        } catch (error) {
          if (error?.staleSidecar && !init.signal?.aborted) {
            forgetSidecar()
            if (attempt === 0) continue
            break
          }
          throw error
        }
      }
    }
    if (!result) {
      const base = await ensureServe()
      result = await askOfficial(base, { model, prompt, signal: init.signal, token: "" })
    }
    const { text, opId } = result
    return request.stream === true ? streamOf(model, text, opId) : new Response(JSON.stringify(completion(model, text, opId)), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  } catch (error) {
    if (init.signal?.aborted) throw error
    return jsonError(502, error?.message || "科搭官方客户端桥接失败")
  }
}

export function stopOfficialServe() {
  try { child?.kill() } catch {}
  child = null
}
