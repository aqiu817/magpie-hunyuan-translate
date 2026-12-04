// 腾讯混元线上翻译（translate.hunyuan.tencent.com）私有协议层。
//
// 协议来源：对「腾讯Hy翻译」v0.2.0 CRX（plkeongecagdacbbldjkoaijdogfkhof）的
// 静态逆向 + 2026-11-28 真机实测验证（详见仓库 README）。
//
// 匿名账号：无需任何凭据，插件自动匿名注册（deviceId 长期复用，token 失效自动
// 重登）。凭据状态持久化到宿主配置目录（directory），拿不到目录时退回内存态
//（每次重启重新匿名注册——注册是免费的，无损失）。
//
// ⚠️ 所有上游请求必须走 globalThis.fetch：loader 返回的 fetch 会替换宿主同名
// 引用，直接写 fetch() 会递归调用自己（magpie-unisound 真机实测栈溢出）。

import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

export const UPSTREAM = "https://translate.hunyuan.tencent.com"
// 插件侧模型 id（车道路由开关，2026-11-30 定名）：
//   hunyuan-mt           → MT 机翻（上游 scene:"web_auto" JSON 模式，快）
//   hunyuan-translate-pro → LLM 翻译（上游 scene:"web_selection" 划词 SSE，质量更好）
//   hunyuan-chat          → 通用对话（独立端点 /api/v1/plugin/chat）
// 上游翻译接口内部真实模型名是 hunyuan-translation-pro-chat（SSE chunk 回显），
// 但它看起来像聊天模型易误导，插件层不复用它做 id。
export const UPSTREAM_MODEL = "hunyuan-mt"
export const UPSTREAM_MODEL_LLM = "hunyuan-translate-pro"
export const UPSTREAM_MODEL_CHAT = "hunyuan-chat"
export const PLUGIN_VERSION = "0.1.0"
export const USER_AGENT = `magpie-hunyuan-translate/${PLUGIN_VERSION}`
export const STATE_FILE = "hunyuan-translate-auth.json"

const LOGIN_TIMEOUT = 30_000
const TRANSLATE_TIMEOUT = 120_000

// 上游非 JSON 异常响应体的展示上限
const DETAIL_MAX = 300

export class UpstreamError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// 匿名账号状态（模块级单例）。
let state = { deviceId: "", userId: "", token: "" }
let dir = null // 宿主配置目录；null = 不落盘
let inflightLogin = null // 登录单飞：并发请求只注册一次

export function setStoreDir(directory) {
  dir = directory || null
  if (!dir) return
  try {
    Object.assign(state, JSON.parse(readFileSync(join(dir, STATE_FILE), "utf-8")))
  } catch {
    // 无状态文件 / 解析失败：保持现状，下次登录时重建
  }
}

function saveState() {
  if (!dir) return
  try {
    writeFileSync(join(dir, STATE_FILE), JSON.stringify(state), "utf-8")
  } catch {
    // 落盘失败不影响请求，token 仍在内存里
  }
}

// 测试隔离出口：清空模块级状态（通过 index.mjs 的 _internal 暴露）。
export function resetStateForTest() {
  state = { deviceId: "", userId: "", token: "" }
  inflightLogin = null
  dir = null
}

// 匿名注册并缓存。force 只在旧 token 被 401/403 打回时使用；
// 已有单飞在跑时直接等它（它拿到的就是新鲜 token）。
export async function getAuthState(force = false) {
  if (!force && state.userId && state.token) return state
  if (!inflightLogin) {
    inflightLogin = (async () => {
      if (!state.deviceId) state.deviceId = randomUUID()
      const res = await globalThis.fetch(`${UPSTREAM}/api/login/anon`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-source": "pc_plugin",
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify({ deviceId: state.deviceId }),
        signal: AbortSignal.timeout(LOGIN_TIMEOUT),
      })
      if (!res.ok) {
        throw new UpstreamError(502, `hunyuan login HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, DETAIL_MAX)}`)
      }
      const data = await res.json().catch(() => null)
      if (typeof data?.userId !== "string" || typeof data?.token !== "string") {
        throw new UpstreamError(502, `hunyuan login unexpected response: ${JSON.stringify(data).slice(0, DETAIL_MAX)}`)
      }
      state.userId = data.userId
      state.token = data.token
      saveState()
    })().finally(() => {
      inflightLogin = null
    })
  }
  await inflightLogin
  return state
}

// 上游为 HTML 占位符模式，纯文本输入时模型偶尔仍会吐 <xN> 标签；
// 输入本身不含占位符时把输出里的全部剔除。
export function stripPlaceholders(out, src) {
  let result = out
  if (!src.includes("<x") && result.includes("<x")) {
    result = result.replace(/<x\d+>[^<]*<\/x\d+>/g, "")
    result = result.replace(/<\/?x\d+>/g, "")
  }
  return result.trim()
}

// 内部信号：401/403 → 重登重试。
class AuthRetry extends Error {}

// 同一条 /api/v1/translate 的鉴权重试骨架：401/403 重登一次，429 透传
//（magpie 故障转移），其余包成 502。鉴权问题绝不透传 401——账号 key
// 本来就是随便填的占位符，透传会让 magpie 误标账号失效。
async function withAuthRetry(requestFn) {
  let auth = await getAuthState()
  let retried = false
  while (true) {
    try {
      return await requestFn(auth)
    } catch (err) {
      if (err instanceof AuthRetry && !retried) {
        retried = true
        auth = await getAuthState(true)
        continue
      }
      throw err
    }
  }
}

async function authedFetch(path, body, accept) {
  return withAuthRetry(async (auth) => {
    let res
    try {
      res = await globalThis.fetch(`${UPSTREAM}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept,
          "x-source": "pc_plugin",
          "x-id": auth.userId,
          "x-token": auth.token,
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TRANSLATE_TIMEOUT),
      })
    } catch (err) {
      throw new UpstreamError(502, `hunyuan network error: ${String(err?.cause?.message ?? err?.message ?? err)}`)
    }
    if (res.status === 401 || res.status === 403) throw new AuthRetry()
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, DETAIL_MAX)
      throw new UpstreamError(res.status === 429 ? 429 : 502, `hunyuan HTTP ${res.status}: ${detail}`)
    }
    return res
  })
}

// MT 引擎：整页 JSON 模式（scene=web_auto + content_type=text 才能关闭 <xN> 占位符）。
// 返回 { translated, detected }。
export async function translate(text, target) {
  const res = await authedFetch(
    "/api/v1/translate",
    {
      source_text: text,
      source_language: "auto",
      target_language: target,
      scene: "web_auto",
      stream: false,
      content_type: "text",
      html_only: "",
    },
    "application/json",
  )
  const data = await res.json().catch(() => null)
  const translated = data?.translated_text
  if (typeof translated !== "string") {
    throw new UpstreamError(502, `hunyuan unexpected response: ${JSON.stringify(data).slice(0, DETAIL_MAX)}`)
  }
  return {
    translated: stripPlaceholders(translated, text),
    detected: data?.detected_language?.code ?? "",
  }
}

// 通用对话：plugin/chat 侧栏车道（AG-UI SSE 事件流，2026-11-28 实测纯文本可用，
// 多轮 history[{type:"chat",userPrompt,answer}] 可记忆）。
// 事件：RUN_STARTED / TEXT_MESSAGE_START / TEXT_MESSAGE_CONTENT{delta} /
//       TEXT_MESSAGE_END / RUN_FINISHED，错误为 RUN_ERROR{code}。
// 上游无 system 槽位/工具支持/温度参数；返回完整回答文本。
export async function chatComplete(userPrompt, history = []) {
  const res = await authedFetch(
    "/api/v1/plugin/chat",
    {
      userPrompt,
      defaultTargetLanguage: "zh",
      pages: [],
      images: [],
      history,
    },
    "text/event-stream",
  )
  const raw = await res.text()
  let answer = ""
  let runError = null
  for (const line of raw.split("\n")) {
    const s = line.trim()
    if (!s.startsWith("data:")) continue
    let ev
    try {
      ev = JSON.parse(s.slice(5).trim())
    } catch {
      continue
    }
    if (ev?.type === "TEXT_MESSAGE_CONTENT") answer += ev.delta ?? ""
    else if (ev?.type === "RUN_ERROR") runError = ev
  }
  if (runError) {
    throw new UpstreamError(502, `hunyuan chat run error: ${JSON.stringify(runError).slice(0, DETAIL_MAX)}`)
  }
  return answer.trim()
}

// LLM 引擎：划词 SSE 模式（scene=web_selection，不带 stream/content_type/html_only——
// 对齐 2026-11-28 实测的最小请求形态，Accept: text/event-stream 触发 SSE）。
// SSE 结构：首 chunk {id, choices:[], detected_language}，正文 chunk 标准
// chat.completion.chunk（delta.content 逐词拼接，另有恒空的 reasoning_content），
// data: [DONE] 结束。返回 { translated, detected }。
export async function translateLLM(text, target) {
  const res = await authedFetch(
    "/api/v1/translate",
    {
      source_text: text,
      source_language: "auto",
      target_language: target,
      scene: "web_selection",
    },
    "text/event-stream",
  )
  const raw = await res.text()
  let translated = ""
  let detected = ""
  for (const line of raw.split("\n")) {
    const s = line.trim()
    if (!s.startsWith("data:") || s === "data: [DONE]") continue
    let ev
    try {
      ev = JSON.parse(s.slice(5).trim())
    } catch {
      continue
    }
    if (ev?.detected_language?.code) detected = ev.detected_language.code
    for (const ch of ev?.choices ?? []) {
      const piece = ch?.delta?.content
      if (typeof piece === "string") translated += piece
    }
  }
  return { translated: stripPlaceholders(translated, text), detected }
}
