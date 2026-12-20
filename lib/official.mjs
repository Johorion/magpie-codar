// Local bridge to the official Codar desktop runtime.
//
// The vendor refuses login credentials on third-party HTTP clients
// (client_not_supported). The official `codar serve` process is the real
// first-party client and does not have that restriction, so chat requests are
// handed to it instead of being sent to api.claw.speedai.com ourselves.

import { spawn } from "node:child_process"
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

async function askOfficial(base, { model, prompt, signal }) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 16)
  const sessionId = `magpie-${suffix}`
  const opId = `op-${suffix}`
  const ack = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-codar-chat-ack": "json" },
    body: JSON.stringify({
      session_id: sessionId,
      op_id: opId,
      language: "zh-CN",
      message: prompt,
      attachments: [],
      model,
      execution_target: "local",
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  })
  if (!ack.ok) throw new Error(`科搭本地服务拒绝受理（HTTP ${ack.status}）：${(await ack.text()).slice(0, 300)}`)

  const response = await fetch(`${base}/api/chat/events?op_id=${encodeURIComponent(opId)}&after_sequence=0`, {
    headers: { accept: "text/event-stream" },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000),
  })
  if (!response.ok || !response.body) throw new Error(`科搭本地事件流不可读（HTTP ${response.status}）`)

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
    const base = await ensureServe()
    const { text, opId } = await askOfficial(base, { model, prompt, signal: init.signal })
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
