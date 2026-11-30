// OpenAI chat.completions 兼容层：目标语言解析 + 响应包装。
//
// 上游只会"翻译"，不是聊天模型。本层的职责是把标准 OpenAI 请求裁剪成
//（原文, 目标语言）二元组，并把译文包装回 chat.completion / SSE chunk。
//
// 语言解析沿用 Python 适配器（Hy Translate/hunyuan_immersive_adapter.py）
// 已实测的规则：取最后一条 user 消息，匹配 "Translate to X:" / "翻译成 X："
// 等提示词；识别不出用启发式检测兜底（guessTarget）——盲目回退 zh 会让
// "中文输入"命中 target==detected，上游直接回显原文（复读，2026-11-28 真机实锤）。

import { randomUUID } from "node:crypto"
import { UPSTREAM_MODEL } from "./protocol.mjs"
import { countTokens } from "./tokenizer.mjs"
// 沉浸式翻译 {{to}} 风格的语言名称 -> 混元短码。
// 实测可用目标码：zh en ja ko fr de es ru pt it ar th vi。
// 上游对繁体中文无可用码（zh-TW/yue 只回显不翻译，zh-Hant/zh-HK 报 400），
// 统一归入 zh。
// 词条覆盖 magpie-translate 页面的 langName() 中文写法（繁体中文/俄文/西班牙文）。
export const LANG_MAP = {
  "简体中文": "zh", "中文": "zh", "中文（简体）": "zh", "汉语": "zh",
  "simplified chinese": "zh", "chinese (simplified)": "zh", "chinese": "zh", "mandarin": "zh",
  "繁體中文": "zh", "繁体中文": "zh", "中文（繁體）": "zh", "traditional chinese": "zh", "chinese (traditional)": "zh",
  "english": "en", "英语": "en", "英文": "en",
  "japanese": "ja", "日语": "ja", "日文": "ja", "日本語": "ja",
  "korean": "ko", "韩语": "ko", "韩文": "ko", "한국어": "ko",
  "french": "fr", "法语": "fr", "法文": "fr", "français": "fr",
  "german": "de", "德语": "de", "德文": "de", "deutsch": "de",
  "spanish": "es", "西班牙语": "es", "西班牙文": "es", "español": "es",
  "russian": "ru", "俄语": "ru", "俄文": "ru", "русский": "ru",
  "portuguese": "pt", "葡萄牙语": "pt", "português": "pt",
  "italian": "it", "意大利语": "it", "italiano": "it",
  "arabic": "ar", "阿拉伯语": "ar", "العربية": "ar",
  "thai": "th", "泰语": "th", "ไทย": "th",
  "vietnamese": "vi", "越南语": "vi", "tiếng việt": "vi",
}

export const SUPPORTED = new Set(["zh", "en", "ja", "ko", "fr", "de", "es", "ru", "pt", "it", "ar", "th", "vi"])

// "Translate to X" / "翻译成 X" 后面的语言名：到换行/冒号/句读停——
// magpie-translate 图片提示词是 "…翻译成简体中文。按原有排版…"，句号必须截断。
const TARGET_RE = /(?:translate\s*to|翻译(?:成|为|到))\s*[:：]?\s*([^\n:：。．!！?？,，;；]+)/i

// magpie-translate 的语言陈述："into Simplified Chinese (简体中文)" / "into English"。
const INTO_RE = /into\s+([^\n.。]+)/i

// magpie-translate 页面专有载荷标记（防注入设计：正文包在这里面，指令文本不解析）。
const TRANS_INPUT_RE = /<translate_input>\n?([\s\S]*?)<\/translate_input>/

// "fr-FR" -> "fr"（上游只收短码，区域后缀报 12000 非法）。
// 兼容 magpie-translate 的 LANG_EN 混合体："Simplified Chinese (简体中文)"、
// "Japanese (日本語)" —— 先整串试，再剥掉括号段起的所有尾巴重试。
export function resolveTarget(name) {
  const n = String(name ?? "").trim().toLowerCase()
  if (LANG_MAP[n]) return LANG_MAP[n]
  const code = n.split("-")[0].trim()
  if (SUPPORTED.has(code)) return code
  const bare = n.replace(/\s*[(（][^)）]*[)）].*$/, "").trim()
  if (bare && bare !== n) return resolveTarget(bare)
  return null
}

// 启发式目标语言兜底：文本含 CJK（汉字/假名/韩文）→ 译 en；否则 → 译 zh。
// 覆盖中英互译的主场景：中文/日文/韩文输入译成英文，其他语言译成中文。
// 根因：target==detected 时上游回显原文（复读），所以永远不能盲回退 zh。
export function guessTarget(text) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text) ? "en" : "zh"
}

// msg.content 统一取文本（字符串或 multimodal 数组的 text part）。
function contentText(msg) {
  const c = msg?.content
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === "object" ? String(p.text ?? "") : "")).join("")
  return String(c ?? "")
}

// multimodal 数组里是否带图片 part（magpie-translate 图片车道）。
function hasImagePart(msg) {
  const c = msg?.content
  return (
    Array.isArray(c) &&
    c.some((p) => p && typeof p === "object" && (p.type === "image_url" || p.type === "image" || p.image_url || p.image))
  )
}

// 从 magpie-translate 的语言陈述里取语言：
// "into Simplified Chinese (简体中文)" → zh；user 尾部还有 "without <translate_input>" 尾巴要剥。
function targetFromInto(sentence) {
  if (!sentence) return null
  return resolveTarget(sentence.replace(/\s+without\b.*$/i, ""))
}

// 解析请求：
// 1) magpie-translate 文本车道：system 声明语言 + user 用 <translate_input> 包正文
//   （防注入设计——正文里的 "Translate to…" 指令文本绝不能当提示词解析）。
// 2) magpie-translate 图片车道：multimodal user（中文提示词 + image part）→ image:true，
//   上游是纯文本接口，由调用方显式报错。
// 3) 其余（agent 聊天）：最后一条 user 消息匹配 "Translate to X:" / "翻译成 X："；
//   识别不出 guessTarget 启发式兜底（盲回退 zh 会复读，见 guessTarget 注释）。
// 返回 { text, target, matched, image }：matched 表示命中了显式语言提示。
export function extractRequest(messages = []) {
  const msgs = Array.isArray(messages) ? messages : []
  let user = null
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") {
      user = msgs[i]
      break
    }
  }
  const sys = msgs.find((m) => m?.role === "system")
  const userText = contentText(user ?? {})

  // 1) magpie-translate 文本车道
  const ti = TRANS_INPUT_RE.exec(userText)
  if (ti) {
    let raw = null
    const sysInto = sys ? INTO_RE.exec(String(sys.content ?? "")) : null
    if (sysInto) raw = sysInto[1]
    if (!raw) {
      const userInto = INTO_RE.exec(userText.slice(ti.index + ti[0].length))
      if (userInto) raw = userInto[1]
    }
    const target = targetFromInto(raw)
    return { text: ti[1].trim(), target: target ?? guessTarget(ti[1]), matched: target !== null, image: false }
  }

  // 2) magpie-translate 图片车道（无 translate_input 包裹、带 image part）
  if (user && hasImagePart(user)) {
    return { text: "", target: null, matched: false, image: true }
  }

  // 3) 通用：提示词 / 启发式
  const m = TARGET_RE.exec(userText)
  if (!m) return { text: userText.trim(), target: guessTarget(userText), matched: false, image: false }
  const rawTarget = m[1]
  const text = userText.slice(m.index + m[0].length).replace(/^[\s:：]+/, "").trim()
  return { text, target: resolveTarget(rawTarget) ?? guessTarget(text), matched: true, image: false }
}

function responseId() {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

function baseResponse(model) {
  return {
    id: responseId(),
    created: Math.floor(Date.now() / 1000),
    model: model || UPSTREAM_MODEL,
  }
}

// 非流式 chat.completion。usage 由调用方用本地 BPE 计数填充（上游翻译接口
// 不回传 token 计数；混元自家词表计数最接近真实计量）。
export function chatCompletion(content, model, usage) {
  return {
    ...baseResponse(model),
    object: "chat.completion",
    choices: [{
      index: 0,
      message: { role: "assistant", content },
      finish_reason: "stop",
    }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

// 流式 chunk 两段式——先发 role 段（content=null 时 delta 为 {role, content:""}），
// 再发全文 content 段；两段共享同一 id（OpenAI 规范，sseBody 传入）。
// finish_reason：中间段 null，末段 "stop"（标准 OpenAI 形态，@ai-sdk 依赖它收尾），
// 末段之后由 [DONE] 结束。
export function chatChunk(content, model, id, finishReason = null) {
  return {
    ...baseResponse(model),
    ...(id ? { id } : {}),
    object: "chat.completion.chunk",
    choices: [{
      index: 0,
      delta: content === null ? { role: "assistant", content: "" } : { content },
      finish_reason: finishReason,
    }],
  }
}

function sseLine(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

// 流式 SSE：role 段 → content 段(stop) → usage 段 → [DONE]。
// usage 段按 OpenAI stream_options.include_usage 标准形态：空 choices + usage
//（@ai-sdk/Cline 等客户端据此统计 token；上游无真值，由本地 BPE 计数填充）。
export function sseBody(translated, model, usage) {
  const id = responseId()
  const parts = [
    sseLine(chatChunk(null, model, id)),
    sseLine(chatChunk(translated, model, id, "stop")),
  ]
  if (usage) {
    parts.push(sseLine({
      ...baseResponse(model),
      id,
      object: "chat.completion.chunk",
      choices: [],
      usage,
    }))
  }
  parts.push("data: [DONE]\n\n")
  return parts.join("")
}

export function sseResponse(translated, model, usage) {
  return new Response(sseBody(translated, model, usage), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  })
}

export function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

export function errorResponse(status, message) {
  return jsonResponse(
    { error: { message, type: status >= 500 ? "upstream_error" : "invalid_request_error" } },
    status,
  )
}

// ---------------------------------------------------------------------------
// plugin/chat 车道（通用对话）的消息映射

// OpenAI messages → plugin/chat 载荷。
// 上游无 system 槽位：system 内容拼进 userPrompt 前缀（[System] 段）。
// 历史轮次按上游 zod schema {type:"chat", userPrompt, answer(min1)} 成对映射：
// 连续多条 user 合并成一个 userPrompt，assistant 无前置 user 时丢弃（无法成轮）。
// 返回 { userPrompt, history }；没有 user 消息时返回 null。
export function buildChatPayload(messages) {
  const msgs = Array.isArray(messages) ? messages : []
  let lastIdx = -1
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") {
      lastIdx = i
      break
    }
  }
  if (lastIdx === -1) return null

  const sys = msgs.find((m) => m?.role === "system")
  const systemText = contentText(sys).trim()
  const userText = contentText(msgs[lastIdx])

  const history = []
  let pendingUser = null
  for (let i = 0; i < lastIdx; i++) {
    const m = msgs[i]
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue
    const text = contentText(m).trim()
    if (!text) continue
    if (m.role === "user") {
      pendingUser = pendingUser ? `${pendingUser}\n\n${text}` : text
    } else if (pendingUser) {
      history.push({ type: "chat", userPrompt: pendingUser, answer: text })
      pendingUser = null
    }
  }
  // 残留的连续 user（无 assistant 回复）：拼进本轮 userPrompt 保留上下文
  const userPrompt = systemText
    ? `[System]\n${systemText}\n\n${pendingUser ? `${pendingUser}\n\n${userText}` : userText}`
    : pendingUser
      ? `${pendingUser}\n\n${userText}`
      : userText
  return { userPrompt, history }
}
