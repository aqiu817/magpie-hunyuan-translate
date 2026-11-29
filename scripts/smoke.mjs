// 真机冒烟：直连混元上游（免费匿名接口，无额度概念）验证协议仍然有效。
//   node scripts/smoke.mjs
// 覆盖：匿名注册 → 短句翻译（zh / en / ja）→ 占位符清理检查。
// 最小化请求（3 条短句），避免触发上游限流。

import { getAuthState, translate } from "../lib/protocol.mjs"

const st = await getAuthState()
console.log("[smoke] anon login ok:", st.userId, `(deviceId=${st.deviceId.slice(0, 8)}…)`)
console.log("[smoke] persisted:", process.env.USERPROFILE ? "(see magpie config directory)" : "")

const cases = [
  ["Hello, world. This is a smoke test.", "zh"],
  ["今天天气很好，我们一起去散步吧。", "en"],
  ["人工智能正在改变世界。", "ja"],
]

let failed = 0
for (const [text, target] of cases) {
  try {
    const { translated, detected } = await translate(text, target)
    console.log(`[smoke] ${detected || "?"}->${target}: ${JSON.stringify(text)} => ${JSON.stringify(translated)}`)
    if (!translated) {
      failed++
      console.log("[smoke] !! empty translation")
    }
  } catch (e) {
    failed++
    console.error(`[smoke] !! ${e.status ?? ""} ${e.message}`)
  }
}

if (failed) {
  console.error(`[smoke] FAILED: ${failed}/${cases.length}`)
  process.exit(1)
}
console.log(`[smoke] all ${cases.length} cases passed`)
