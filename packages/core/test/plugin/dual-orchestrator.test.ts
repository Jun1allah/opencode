import { describe, expect, test } from "bun:test"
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
  loadSession,
  parseModel,
  parseSettingsOverrides,
  planCompaction,
  prepareFilesAndDiffs,
  resolveProviderFallback,
  saveSessionAtomic,
  toPosixPath,
} from "@opencode/core/plugin/dual-orchestrator-core"

function makeSampleFile(): string {
  const lines: string[] = []
  for (let i = 1; i <= 40; i += 1) {
    if (i === 5) lines.push(`export const TARGET = "INITIAL_5";`)
    else if (i === 35) lines.push(`export const FAR_MARKER = "UNTOUCHED_35_XYZ";`)
    else lines.push(`export const line_${i} = ${i};`)
  }
  return `${lines.join("\n")}\n`
}

describe("dual-orchestrator-core", () => {
  test("parses models and resolves google-ai-plan / google fallback", () => {
    expect(parseModel("openai/gpt-6.3-astra")).toEqual({ providerID: "openai", modelID: "gpt-6.3-astra" })
    expect(parseModel("invalid")).toBeNull()
    expect(resolveProviderFallback("google-ai-plan/gemini-4-neon", new Set(["google", "openai"]))).toBe(
      "google/gemini-4-neon",
    )
    expect(resolveProviderFallback("google-ai-plan/gemini-4-neon", new Set(["google-ai-plan", "google"]))).toBe(
      "google-ai-plan/gemini-4-neon",
    )
    expect(parseSettingsOverrides('{"expertModel": null, "maxCallsPerTurn": 5}')).toEqual({ maxCallsPerTurn: 5 })
    expect(toPosixPath("src\\a.ts")).toBe("src/a.ts")
  })

  test("sends full file once, then unified diff, tracks unchanged and deleted files, blocks traversal", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oc-dual-test-"))
    const projectDir = path.join(tmp, "proj")
    try {
      fs.mkdirSync(path.join(projectDir, "src"), { recursive: true })
      const filePath = path.join(projectDir, "src", "a.ts")
      const initial = makeSampleFile()
      fs.writeFileSync(filePath, initial, "utf8")
      fs.writeFileSync(path.join(tmp, "secret.txt"), "OUTSIDE_SECRET", "utf8")

      const session = createEmptySession()

      // 1. Первый показ файла + попытка выхода за пределы проекта.
      const p1 = await prepareFilesAndDiffs(projectDir, session, ["src/a.ts", "../secret.txt"], 60_000)
      expect(p1.fullFiles.map((f) => f.rel)).toEqual(["src/a.ts"])
      expect(p1.issues.some((i) => i.includes("вне проекта"))).toBe(true)
      const msg1 = buildCurrentMessage("Проверь файл", p1)
      expect(msg1).toContain("INITIAL_5")
      expect(msg1).not.toContain("OUTSIDE_SECRET")
      commitExchange(session, msg1, "ответ 1", p1)

      // 2. Правка строки 5 — должен уйти только unified diff без строки 35.
      fs.writeFileSync(filePath, initial.replace("INITIAL_5", "CHANGED_5"), "utf8")
      const p2 = await prepareFilesAndDiffs(projectDir, session, ["src/a.ts"], 60_000)
      expect(p2.fullFiles).toEqual([])
      expect(p2.diffs.map((d) => d.rel)).toEqual(["src/a.ts"])
      const prompt2 = buildExpertPrompt(session, buildCurrentMessage("Проверь правку", p2))
      const current2 = prompt2.slice(prompt2.indexOf(CURRENT_REQUEST_MARKER))
      expect(current2).toContain("@@")
      expect(current2).toContain('+export const TARGET = "CHANGED_5";')
      expect(current2).not.toContain("UNTOUCHED_35_XYZ")
      commitExchange(session, buildCurrentMessage("Проверь правку", p2), "ответ 2", p2)

      // 3. Без изменений.
      const p3 = await prepareFilesAndDiffs(projectDir, session, [], 60_000)
      expect(p3.unchanged).toEqual(["src/a.ts"])

      // 4. Удалённый файл.
      fs.rmSync(filePath)
      const p4 = await prepareFilesAndDiffs(projectDir, session, [], 60_000)
      expect(p4.deleted).toEqual(["src/a.ts"])
      commitExchange(session, buildCurrentMessage("Файл удалён", p4), "ответ 4", p4)
      expect(session.files["src/a.ts"]).toBeUndefined()

      // 5. Атомарное сохранение и загрузка.
      const sessionFile = path.join(projectDir, ".opencode", "expert_session.json")
      await saveSessionAtomic(sessionFile, session)
      const loaded = await loadSession(sessionFile)
      expect(loaded.stats.calls).toBe(3)
      expect(loaded.history.length).toBe(6)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("handles sliding window compaction and rate limiter", () => {
    const session = createEmptySession()
    for (let i = 0; i < 6; i += 1) {
      session.history.push(
        { role: "user", content: `USER-${i}-${"A".repeat(400)}`, ts: "2026-01-01T00:00:00Z" },
        { role: "assistant", content: `ASST-${i}-${"B".repeat(400)}`, ts: "2026-01-01T00:00:00Z" },
      )
    }
    const plan = planCompaction(session, { historyCharLimit: 2_000, keepLastExchanges: 2 })
    expect(plan.needed).toBe(true)
    expect(plan.recentMessages.length).toBe(4)
    expect(plan.oldMessages.length).toBe(8)
    const fallback = buildExtractiveSummary(undefined, plan.oldMessages)
    expect(fallback).toContain("[Оркестратор]")
    applyCompaction(session, plan, fallback, 2_000)
    expect(session.stats.compactions).toBe(1)
    expect(session.history.length).toBe(4)

    const limiter = createTurnRateLimiter()
    expect(limiter.increment("s1")).toBe(1)
    expect(limiter.increment("s1")).toBe(2)
    expect(limiter.increment("s1")).toBe(3)
    expect(limiter.isLimited("s1", 3)).toBe(true)
    limiter.reset("s1")
    expect(limiter.isLimited("s1", 3)).toBe(false)
  })
})
