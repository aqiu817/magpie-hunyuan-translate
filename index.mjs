// magpie-hunyuan-translate：把腾讯混元线上翻译（translate.hunyuan.tencent.com）
// 的免费匿名接口接入 magpie，作为供应商 `hunyuan-translate`。
//
// 入口导出一个插件函数——magpie 会把入口文件的每个导出函数都当成插件调用，
// 辅助逻辑全部放在 lib/ 里：
//   HunyuanTranslatePlugin() → 供应商 `hunyuan-translate`（OpenAI chat 兼容主车道）
//
// 与 magpie-unisound 同款集成方式：magpie 网关用 @ai-sdk/openai-compatible 统一
// 转发，loader 返回自定义 fetch 接管 chat/completions 请求，在内存里把
// （messages → 原文+目标语言）→ 混元私有协议 →（译文 → OpenAI 响应）整条链路
// 包掉，magpie 与客户端无感知。
//
// 协议来源：对「腾讯Hy翻译」v0.2.0 CRX 的静态逆向 + 2026-11-28 真机实测
//（匿名登录 /api/login/anon + 翻译 /api/v1/translate，详见 README）。
// 这是腾讯内部接口，随时可能变更/加鉴权；仅供个人研究使用，请勿高频滥用。
//
// 使用方式：登录时 Key 随便填一个非空字符串（如 hy）即可启用——上游是匿名
// 免费接口，插件自动注册匿名身份（deviceId 长期复用，token 失效自动重登），
// 真实 Key 不会被读取。

import {
  UPSTREAM,
  UPSTREAM_MODEL,
  UPSTREAM_MODEL_LLM,
  UPSTREAM_MODEL_CHAT,
  USER_AGENT,
  setStoreDir,
  getAuthState,
  translate,
  translateLLM,
  chatComplete,
  UpstreamError,
  resetStateForTest,
} from "./lib/protocol.mjs"
import { countTokens, contentOf } from "./lib/tokenizer.mjs"
import {
  SUPPORTED,
  LANG_MAP,
  guessTarget,
  extractRequest,
  buildChatPayload,
  chatCompletion,
  sseResponse,
  jsonResponse,
  errorResponse,
} from "./lib/openai.mjs"

// 上游未公布限流参数；Hy Translate 适配器实测口径建议 ≤5 req/s，取 4 稳妥。
const MAX_CONCURRENCY = 4

// 模型目录（显式构造返回——2026-11-21 沙箱实锤部分宿主把 provider 配置对象
// 本身传给 provider.models，原样透传会把配置键全部变成"模型"）。
// limit 为 2026-11-30 真机实测值（探测过程见 README「实测上下限」）：
//   输入：翻译车道 source_text 上限 = 5000 字符（中英文同限，按字符不按字节，
//         5001 报 12000 "source_text 超过长度限制"）；chat 车道 userPrompt 上限
//         = 4000 字（报错明说，实测 3999 字过 / 整 4000 字挂，与 history 独立计费）
//   输出：三车道截断样本收敛于 ~16K token（15527/15566/12667 tok 处句中截断）；
//         另有内容性提前截断（高度重复的输入会触发模型侧防循环截断，与预算无关）
// 三个模型 id 即车道路由开关：
//   hunyuan-translation-pro-chat → MT 机翻（scene=web_auto JSON，快）
//   hunyuan-translation-llm      → LLM 引擎（scene=web_selection SSE，质量更好）
//   hunyuan-chat                 → 通用对话（plugin/chat AG-UI SSE，免费聊天模型）
// 翻译模型无推理/工具能力；chat 车道上游无 function calling 槽位——
// 全部显式关掉，避免 magpie 给客户端启用 reasoning/tool_call。
export const HUNYUAN_MODELS = {
  [UPSTREAM_MODEL]: {
    name: "Hunyuan Translation (MT)",
    limit: { context: 5000, output: 16384 },
    reasoning: false,
    tool_call: false,
  },
  [UPSTREAM_MODEL_LLM]: {
    name: "Hunyuan Translation (LLM)",
    limit: { context: 5000, output: 16384 },
    reasoning: false,
    tool_call: false,
  },
  [UPSTREAM_MODEL_CHAT]: {
    name: "Hunyuan Chat (free)",
    limit: { context: 4000, output: 16384 },
    reasoning: false,
    tool_call: false,
  },
}

// 诊断日志走 stderr：宿主进程的诊断通道，请求成败不受影响。
function log(msg) {
  try {
    console.error(`[magpie-hunyuan-translate] ${msg}`)
  } catch {
    // stderr 断裂不影响请求链路
  }
}

// usage 估算：本地混元 tokenizer 对"全部输入消息"与"译文"分别计数。
// 上游翻译接口不回传 token 计数；混元自家词表计数最接近真实计量（误差 <5%）。
function usageFor(messages, answer) {
  const promptTokens = countTokens(messages.map((m) => contentOf(m)).join("\n"))
  const completionTokens = countTokens(answer)
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}


// 接管 magpie 发往供应商的请求：只处理 chat/completions 与 GET /models，
// 其余 URL（不应存在）透传给真 fetch 兜底。
function makeFetch() {
  return async function fetch(input, init) {
    const url = String(input)
    if (!url.includes("/chat/completions")) {
      if (/\/models$/.test(url) && (init?.method ?? "GET") === "GET") {
        return jsonResponse({
          object: "list",
          data: [UPSTREAM_MODEL, UPSTREAM_MODEL_LLM, UPSTREAM_MODEL_CHAT].map((id) => ({ id, object: "model" })),
        })
      }
      return globalThis.fetch(input, init)
    }

    let body
    try {
      body = JSON.parse(String(init?.body ?? "{}"))
    } catch (e) {
      return errorResponse(400, `bad request body: ${e?.message ?? e}`)
    }
    const messages = Array.isArray(body?.messages) ? body.messages : []
    const { image } = extractRequest(messages)
    // 图片输入（chat 读图 / photo 渲染图车道需 COS 上传链路，尚未接）：显式报错。
    if (image) {
      return errorResponse(
        400,
        "Hunyuan provider currently accepts text-only input; image support (chat with image / photo translation) is not implemented yet.",
      )
    }
    const model = typeof body?.model === "string" && body.model ? body.model : UPSTREAM_MODEL

    // 通用对话车道：hunyuan-chat（plugin/chat，无翻译语义，不做语言解析）
    if (model === UPSTREAM_MODEL_CHAT) {
      const payload = buildChatPayload(messages)
      if (!payload || !payload.userPrompt.trim()) return errorResponse(400, "no user message in request")
      try {
        const answer = await chatComplete(payload.userPrompt, payload.history)
        log(`[ok] chat ${payload.userPrompt.length}B (history=${payload.history.length}) -> ${answer.length}B`)
        const usage = usageFor(messages, answer)
        if (body?.stream) return sseResponse(answer, model, usage)
        return jsonResponse(chatCompletion(answer, model, usage))
      } catch (err) {
        const status = err instanceof UpstreamError ? err.status : 502
        log(`[fail] chat ${status}: ${String(err?.message ?? err).slice(0, 200)}`)
        return errorResponse(status, String(err?.message ?? err))
      }
    }

    // 翻译车道：模型 id 即引擎路由（LLM 模型走划词 SSE 引擎，其余走 MT JSON 引擎）
    const { text, target, matched } = extractRequest(messages)
    if (!text) return errorResponse(400, "no user text to translate")
    if (!matched) {
      log(`未识别目标语言提示词，启发式检测 → ${target}: ${JSON.stringify(text.slice(0, 60))}`)
    }
    const useLLM = model === UPSTREAM_MODEL_LLM

    try {
      const { translated, detected } = await (useLLM ? translateLLM : translate)(text, target)
      if (detected) log(`[ok] ${useLLM ? "llm" : "mt"} ${detected}->${target} ${text.length}B -> ${translated.length}B`)
      // usage：本地混元 tokenizer 估算（prompt=全部输入消息拼接，completion=译文）
      const usage = usageFor(messages, translated)
      if (body?.stream) return sseResponse(translated, model, usage)
      return jsonResponse(chatCompletion(translated, model, usage))
    } catch (err) {
      const status = err instanceof UpstreamError ? err.status : 502
      log(`[fail] ${status}: ${String(err?.message ?? err).slice(0, 200)}`)
      return errorResponse(status, String(err?.message ?? err))
    }
  }
}

function makePlugin() {
  return async function plugin({ magpie, directory } = {}) {
    // 匿名凭据持久化位置：宿主配置目录；拿不到时退回内存态（重启重新匿名注册）。
    setStoreDir(directory)
    return {
      // 用 ??= 以免覆盖用户在 plugins.json 里的同名配置。
      config: async (cfg) => {
        cfg.provider ??= {}
        cfg.provider["hunyuan-translate"] ??= {
          name: "Hunyuan Translate",
          npm: "@ai-sdk/openai-compatible", // chat completions 主车道
          api: UPSTREAM,
          models: HUNYUAN_MODELS,
        }
      },

      auth: {
        provider: "hunyuan-translate",
        maxConcurrency: MAX_CONCURRENCY,
        methods: [
          {
            type: "api",
            label: "混元翻译（匿名免费，Key 随便填）",
            placeholder: "hy",
            // 无 authorize：key 原样保存，占位符而已，插件不读它。
            // 匿名注册由首个请求触发（translate → getAuthState 单飞）。
          },
        ],
        // 返回自定义 fetch 完全接管请求；baseURL 填上游域名（语义化，实际
        // 请求目标由本 fetch 决定）。UA 在我们自己的上游请求里带。
        async loader(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") return {}
          return { baseURL: UPSTREAM, fetch: makeFetch() }
        },
        // 匿名免费接口无额度概念：展示匿名身份状态即可。
        // 查询本身会触发登录（未登录时），失败不影响请求链路。
        async usage(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") {
            return { plan: "Hunyuan Translate", error: "尚未登录（Key 随便填一个即可启用）", windows: [] }
          }
          let note = "免费匿名接口，无额度概念（上游限流时请求返回 429 由 magpie 故障转移）。"
          try {
            const st = await getAuthState()
            note = `匿名身份 ${String(st.userId).slice(0, 16)}… 已就绪（自动注册，token 失效自动重登）；免费接口无额度概念，上游限流时返回 429 由 magpie 故障转移。`
          } catch (e) {
            note = `匿名注册失败：${String(e?.message ?? e).slice(0, 120)}；首个翻译请求会自动重试。`
          }
          return { plan: "Hunyuan Translate", note, windows: [] }
        },
      },

      // 静态模型目录：上游没有 /models 端点可拉，直接返回白名单。
      // ⚠️ 一律显式构造返回，不透传宿主参数（见 HUNYUAN_MODELS 注释）。
      provider: {
        id: "hunyuan-translate",
        async models() {
          return HUNYUAN_MODELS
        },
      },
    }
  }
}

export const HunyuanTranslatePlugin = makePlugin()

// 诊断辅助（非函数导出，宿主不会被当插件调用）：语言表与测试隔离出口。
export const _internal = {
  HUNYUAN_MODELS,
  LANG_MAP,
  SUPPORTED,
  guessTarget,
  UPSTREAM_MODEL_LLM,
  UPSTREAM_MODEL_CHAT,
  resetStateForTest,
}
