import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  applyCompaction,
  buildCurrentMessage,
  buildExpertPrompt,
  buildExtractiveSummary,
  commitExchange,
  createEmptySession,
  createTurnRateLimiter,
  CURRENT_REQUEST_MARKER,
  formatConsultationFooter,
  isRateLimitError,
  loadSession,
  measureHistoryChars,
  parseModel,
  parseSettingsOverrides,
  planCompaction,
  prepareFilesAndDiffs,
  resolveProviderFallback,
  saveSessionAtomic,
  toPosixPath,
} from "../packages/core/src/plugin/dual-orchestrator-core.ts"

function makeSampleFile(): string {
  const lines: string[] = []
  for (let i = 1; i <= 40; i += 1) {
    if (i === 5) lines.push(`export const CHANGE_ME = "INITIAL_VALUE_5";`)
    else if (i === 35) lines.push(`export const FAR_UNIQUE_MARKER = "UNTOUCHED_LINE_35_XYZ_987654";`)
    else lines.push(`export const line_${i} = ${i};`)
  }
  return `${lines.join("\n")}\n`
}

async function main() {
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-dual-verify-"))
  const projectDir = path.join(tmpParent, "project")
  try {
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true })
    const filePath = path.join(projectDir, "src", "a.ts")
    const initial = makeSampleFile()
    fs.writeFileSync(filePath, initial, "utf8")
    fs.writeFileSync(path.join(tmpParent, "outside.txt"), "TOP_SECRET_OUTSIDE_FILE", "utf8")

    // 1. Модель, fallback и парсинг настроек.
    assert.deepEqual(parseModel("openai/gpt-6.3-astra"), { providerID: "openai", modelID: "gpt-6.3-astra" })
    assert.equal(parseModel("bad-format"), null)
    assert.equal(
      resolveProviderFallback("google-ai-plan/gemini-4-neon", new Set(["google", "openai"])),
      "google/gemini-4-neon",
    )
    assert.equal(
      resolveProviderFallback("google/gemini-4-hydrogen", new Set(["google-ai-plan"])),
      "google-ai-plan/gemini-4-hydrogen",
    )
    assert.deepEqual(parseSettingsOverrides('{"expertModel": null, "maxCallsPerTurn": 4, "enabled": true}'), {
      maxCallsPerTurn: 4,
      enabled: true,
    })
    assert.equal(toPosixPath("src\\sub\\a.ts"), "src/sub/a.ts")
    assert.equal(isRateLimitError({ status: 429, message: "Too many requests" }), true)
    assert.equal(isRateLimitError("subscription_sharing_usage_limit_exceeded"), true)
    console.log("PASS 1: model parsing, provider fallback, settings overrides, rate-limit detection")

    // 2. Первый вызов — полный текст + защита от path traversal.
    const session = createEmptySession()
    const p1 = await prepareFilesAndDiffs(projectDir, session, ["src/a.ts", "../outside.txt"], 60_000)
    assert.deepEqual(
      p1.fullFiles.map((f) => f.rel),
      ["src/a.ts"],
    )
    assert.ok(p1.issues.some((i) => i.includes("вне проекта")))
    const msg1 = buildCurrentMessage("Проверь архитектуру", p1)
    assert.ok(msg1.includes("INITIAL_VALUE_5"))
    assert.ok(msg1.includes("UNTOUCHED_LINE_35_XYZ_987654"))
    assert.ok(!msg1.includes("TOP_SECRET_OUTSIDE_FILE"))
    commitExchange(session, msg1, "Ответ эксперта #1", p1)
    assert.equal(session.history.length, 2)
    console.log("PASS 2: initial full file context and path traversal protection")

    // 3. Повторный вызов — только unified diff, без дублирования неизменённой строки 35.
    fs.writeFileSync(filePath, initial.replace("INITIAL_VALUE_5", "UPDATED_VALUE_5"), "utf8")
    const p2 = await prepareFilesAndDiffs(projectDir, session, ["src/a.ts"], 60_000)
    assert.equal(p2.fullFiles.length, 0)
    assert.deepEqual(
      p2.diffs.map((d) => d.rel),
      ["src/a.ts"],
    )
    const msg2 = buildCurrentMessage("Проверь правку", p2)
    const fullPrompt2 = buildExpertPrompt(session, msg2)
    const current2 = fullPrompt2.slice(fullPrompt2.indexOf(CURRENT_REQUEST_MARKER))
    assert.ok(current2.includes("@@"))
    assert.ok(current2.includes('+export const CHANGE_ME = "UPDATED_VALUE_5";'))
    assert.ok(!current2.includes("UNTOUCHED_LINE_35_XYZ_987654"))
    assert.ok(fullPrompt2.includes("<system>"))
    commitExchange(session, msg2, "Ответ эксперта #2", p2)
    console.log("PASS 3: subsequent call sends unified diff only")

    // 4. Неизменённый файл + футер + удаление файла.
    const p3 = await prepareFilesAndDiffs(projectDir, session, [], 60_000)
    assert.deepEqual(p3.unchanged, ["src/a.ts"])
    const footer = formatConsultationFooter(3, 3, p3)
    assert.ok(footer.includes("3/3"))
    assert.ok(footer.includes("без изменений: [src/a.ts]"))

    fs.rmSync(filePath)
    const p4 = await prepareFilesAndDiffs(projectDir, session, [], 60_000)
    assert.deepEqual(p4.deleted, ["src/a.ts"])
    commitExchange(session, buildCurrentMessage("Файл удалён", p4), "Ответ #4", p4)
    assert.equal(session.files["src/a.ts"], undefined)
    console.log("PASS 4: unchanged tracking, footer formatting, deleted file cleanup")

    // 5. Атомарное сохранение/загрузка сессии.
    const sessionPath = path.join(projectDir, ".opencode", "expert_session.json")
    await saveSessionAtomic(sessionPath, session)
    const reloaded = await loadSession(sessionPath)
    assert.equal(reloaded.history.length, 6)
    assert.equal(reloaded.stats.calls, 3)
    console.log("PASS 5: atomic session save and reload")

    // 6. Sliding window compaction + экстрактивный fallback.
    for (let i = 0; i < 6; i += 1) {
      reloaded.history.push(
        { role: "user", content: `Q${i}-${"X".repeat(500)}`, ts: "2026-12-28T00:00:00Z" },
        { role: "assistant", content: `A${i}-${"Y".repeat(500)}`, ts: "2026-12-28T00:00:00Z" },
      )
    }
    const plan = planCompaction(reloaded, { historyCharLimit: 3_000, keepLastExchanges: 3 })
    assert.equal(plan.needed, true)
    assert.equal(plan.recentMessages.length, 6)
    assert.ok(plan.oldMessages.length > 0)
    const summary = buildExtractiveSummary(reloaded.summary, plan.oldMessages)
    assert.ok(summary.includes("[Оркестратор]"))
    applyCompaction(reloaded, plan, summary, 3_000)
    assert.equal(reloaded.stats.compactions, 1)
    assert.ok(measureHistoryChars(reloaded) <= 3_000)
    console.log("PASS 6: sliding window compaction trims history under char limit")

    // 7. Rate limiter: 3 вызова за ход, потом сброс.
    const limiter = createTurnRateLimiter()
    assert.equal(limiter.increment("S1"), 1)
    assert.equal(limiter.increment("S1"), 2)
    assert.equal(limiter.increment("S1"), 3)
    assert.equal(limiter.isLimited("S1", 3), true)
    limiter.reset("S1")
    assert.equal(limiter.isLimited("S1", 3), false)
    console.log("PASS 7: turn rate limiter and reset")

    console.log("ALL CORE VERIFICATION CHECKS PASSED")
  } finally {
    fs.rmSync(tmpParent, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
