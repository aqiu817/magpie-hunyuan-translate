// magpie-hunyuan-translate — 混元 tokenizer 纯 JS 计数器。
//
// 词表来自 tencent/Hunyuan-Large / Hunyuan-A13B-Instruct 的 tokenizer.json
//（byte-level BPE，vocab 127957 + 209 added tokens）。只实现 token 计数所需的
// 最小路径：pre-tokenizer 切分 + BPE 合并 + 词表查找，不支持 decode/特殊 token。
// 用途：上游翻译接口不回传 usage，插件在本地估算 token 数供 magpie 用量统计。

import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))

// 惰性单例：tokenizer.json 16MB，首次计数时才加载
let vocab = null
let ranks = null
let preRe = null

function ensureLoaded() {
  if (vocab) return
  try {
    const t = JSON.parse(readFileSync(join(HERE, "tokenizer.json"), "utf-8"))
    vocab = t.model.vocab
    ranks = new Map(t.model.merges.map((m, i) => [m, i]))
    preRe = new RegExp(t.pre_tokenizer?.pretokenizers?.[0]?.pattern?.Regex, "gu")
  } catch (e) {
    throw new Error(`hy tokenizer load failed: ${e?.message ?? e}`)
  }
}

// GPT 风格 pre-tokenizer 正则兜底（tokenizer.json 的 pattern 用了 (?i:…) 内联
// 标志组，V8 直到近年才支持 v-flag——为兼容 Node 20/22 用字符类等价改写）。
const FALLBACK_PRE = /('s|'t|'re|'ve|'m|'ll|'d|['’](?:[sS]|[tT]|[rR][eE]|[vV][eE]|[mM]|[lL][lL]|[dD]))|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+/gu

function bpeMerge(word) {
  let parts = Array.from(word).flatMap((ch) => Array.from(new TextEncoder().encode(ch)).map((b) => String.fromCharCode(b)))
  while (parts.length > 1) {
    let bestRank = Infinity
    let best = -1
    for (let i = 0; i < parts.length - 1; i++) {
      const r = ranks.get(parts[i] + parts[i + 1])
      if (r !== undefined && r < bestRank) {
        bestRank = r
        best = i
      }
    }
    if (best === -1) break
    parts = [parts.slice(0, best), parts[best] + parts[best + 1], ...parts.slice(best + 2)].flat()
  }
  return parts
}

// 计数一段文本的 token 数（byte-level BPE，近似值=真实 encode 的词块数）。
export function countTokens(text) {
  ensureLoaded()
  const words = text.match(preRe ?? FALLBACK_PRE) ?? []
  let total = 0
  for (const w of words) total += bpeMerge(w).length
  return total
}

// 计数 magpie-translate/agent 的消息数组（含 multimodal text part）。
export function countMessages(messages) {
  let total = 0
  for (const m of messages ?? []) total += countTokens(contentOf(m))
  return total
}

// 消息文本提取（multimodal content 数组取 text part 拼接）。
export function contentOf(m) {
  const c = m?.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === "object" ? String(p.text ?? "") : "")).join("")
  return ""
}
