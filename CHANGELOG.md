# Changelog

## 0.1.0 (2026-11-28)

首版。

- 供应商 `hunyuan-translate`：腾讯混元线上翻译免费匿名接口 → OpenAI chat.completions 兼容（非流式 + SSE）
- **三个模型（模型 id 即车道路由）**：
  - `hunyuan-translation-pro-chat`：MT 机翻（scene=web_auto JSON）
  - `hunyuan-translation-llm`：LLM 翻译引擎（scene=web_selection 划词 SSE）
  - `hunyuan-chat`：通用对话（plugin/chat AG-UI SSE，多轮 history 记忆）
- 免凭据：Key 随便填即可启用，匿名身份自动注册/落盘/失效重登
- 目标语言解析：`Translate to {{to}}:` / `翻译成 {{to}}：` / 裸语言码（区域后缀自动截断），繁中归一 `zh`；magpie-translate 页面格式兼容（system 语言声明 + `<translate_input>` 防注入载荷）；无提示词时启发式检测（CJK→en 否则→zh，盲回退 zh 会触发上游回显复读）
- 上游 401/403 内部消化（重登重试），429 透传供 magpie 故障转移
- 占位符 `<xN>` 幻觉清理（对齐已实测的 Python 适配器行为）
- 图片输入（chat 读图 / photo 渲染图，需 COS 上传链路）未接入，显式 400
- 44 个单测（上游全 mock）+ 真机端到端（翻译三向 / chat 多轮 / 流式）
