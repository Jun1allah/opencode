import { createTwoFilesPatch } from "diff"
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import path from "node:path"

/**
 * Настройки встроенного плагина «Оркестратор + Хирург-консультант».
 * Приоритет: значения по умолчанию < .opencode/dual-orchestrator.json (если файл есть).
 */
export interface DualOrchestratorSettings {
  readonly enabled: boolean
  readonly orchestratorModel: string
  readonly smallModel: string
  readonly expertModel: string
  readonly maxCallsPerTurn: number
  readonly historyCharLimit: number
  readonly keepLastExchanges: number
  readonly maxFileChars: number
  readonly sessionFile: string
}

/** Один элемент сохранённой истории диалога с экспертом-консультантом. */
export interface HistoryMessage {
  readonly role: "user" | "assistant"
  readonly content: string
  readonly ts: string
}

/** Снапшот файла в том виде, в котором он последний раз отправлялся эксперту. */
export interface FileSnapshot {
  readonly hash: string
  readonly content: string
  readonly sentAt: string
}

/** Формат локального файла памяти `.opencode/expert_session.json`. */
export interface ExpertSession {
  version: 1
  createdAt: string
  updatedAt: string
  summary?: string
  history: HistoryMessage[]
  files: Record<string, FileSnapshot>
  stats: {
    calls: number
    compactions: number
  }
}

/** Разобранная ссылка на модель в формате `provider/model`. */
export interface ParsedModel {
  readonly providerID: string
  readonly modelID: string
}

/** Результат подготовки файлового контекста и дельт для одного вызова эксперта. */
export interface PreparedFiles {
  readonly fullFiles: Array<{ readonly rel: string; readonly content: string; readonly truncated: boolean }>
  readonly diffs: Array<{ readonly rel: string; readonly patch: string }>
  readonly unchanged: string[]
  readonly deleted: string[]
  readonly issues: string[]
  readonly pendingSnapshots: Map<string, FileSnapshot>
  readonly pendingDeletes: Set<string>
}

/** Результат проверки необходимости сжатия истории (Sliding Window). */
export interface CompactionPlan {
  readonly needed: boolean
  readonly oldMessages: HistoryMessage[]
  readonly recentMessages: HistoryMessage[]
  readonly summarizerInput: string
}

export const SETTINGS_RELATIVE_PATH = ".opencode/dual-orchestrator.json"
export const CURRENT_REQUEST_MARKER = "=== ТЕКУЩИЙ ЗАПРОС ==="

export const DEFAULT_SETTINGS: DualOrchestratorSettings = {
  enabled: true,
  orchestratorModel: "google-ai-plan/gemini-4-neon",
  smallModel: "google-ai-plan/gemini-4-hydrogen",
  expertModel: "openai/gpt-6.3-astra",
  maxCallsPerTurn: 3,
  historyCharLimit: 40_000,
  keepLastExchanges: 3,
  maxFileChars: 60_000,
  sessionFile: ".opencode/expert_session.json",
}

/** Встроенные правила для главного оркестратора (build / plan). */
export const ORCHESTRATOR_INSTRUCTIONS = [
  "# Правила Dual Orchestrator (Оркестратор + Хирург-консультант)",
  "",
  "Ты работаешь в архитектуре с разделением ролей и бережёшь лимиты подписок:",
  "1. **Сам ищи и читай файлы.** Используй `glob`, `grep`, `read` и остальные локальные инструменты самостоятельно. Не заставляй эксперта искать вслепую — у него нет доступа к файловой системе.",
  "2. **Вызывай `consult_expert` только для сложного.** Используй его для сложной алгоритмической логики, нетривиального рефакторинга, архитектурных развилок или ревью тяжёлых багов. Всегда передавай конкретные `files` (только ещё не отправленные) и чёткое ТЗ: цель, ограничения, что уже проверил, ожидаемый формат ответа.",
  "3. **Не дублируй уже отправленные файлы.** При повторном обращении по той же задаче НЕ передавай файлы, которые уже были отправлены ранее — плагин сам посчитает unified diff относительно последней показанной эксперту версии и приложит только изменённые строки (+/-).",
  "4. **Новая несвязанная задача — новая сессия.** При переключении на другую задачу передай `reset_session: true`, чтобы сбросить старую историю и снапшоты файлов.",
  "5. **Береги лимит.** За один твой ответ доступно не более 3 вызовов `consult_expert`. Если инструмент вернул `⛔` (лимит за ход) или `429` (лимит подписки), не повторяй вызов — продолжай работу самостоятельно.",
  "6. **Применяй и проверяй сам.** Рекомендации и патчи эксперта переноси в код самостоятельно и обязательно проверяй сборкой/тестами.",
].join("\n")

/** Системная инструкция для эксперта-хирурга (встраивается в stateless-запрос без инструментов). */
export const EXPERT_SYSTEM_PROMPT = [
  "Ты — эксперт-консультант («хирург»).",
  "Доступа к файловой системе и инструментам у тебя НЕТ.",
  "Весь контекст передан в сообщении: выжимка, история, полный текст файлов при первом показе, далее только unified diff относительно последней отправленной тебе версии.",
  "Не проси повторно файлы, которые уже присылали; если критически чего-то не хватает, назови конкретный файл или символ.",
  "Отвечай по делу: диагноз → решение → конкретные патчи/фрагменты кода → риски. Не пересказывай присланный код.",
].join("\n")

/** Системная инструкция для суммаризатора ранних шагов (Sliding Window). */
export const SUMMARIZER_SYSTEM_PROMPT =
  "Сожми историю консультации в выжимку не длиннее 3000 символов: цель задачи, ключевые факты о коде (файлы, функции, сигнатуры), принятые решения, открытые вопросы. Пиши плотно и без воды."

/** Создаёт новую пустую сессию эксперта. */
export function createEmptySession(now = new Date().toISOString()): ExpertSession {
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    history: [],
    files: {},
    stats: { calls: 0, compactions: 0 },
  }
}

/** Считает SHA-1 хеш текста файла для быстрого определения изменений. */
export function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex")
}

/** Разбирает идентификатор модели `provider/model` по первому слешу. */
export function parseModel(raw: string): ParsedModel | null {
  const trimmed = raw.trim()
  const slashIdx = trimmed.indexOf("/")
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return null
  return {
    providerID: trimmed.slice(0, slashIdx),
    modelID: trimmed.slice(slashIdx + 1),
  }
}

/** Нормализует относительный путь в POSIX-формат для стабильных ключей на Windows и Unix. */
export function toPosixPath(relPath: string): string {
  return relPath.split(path.sep).join("/").replace(/\\/g, "/")
}

/** Обрезает строку до лимита, сохраняя начало и конец. */
export function truncateMiddle(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  const marker = "\n…[обрезано плагином]…\n"
  if (maxLen <= marker.length + 20) return text.slice(0, Math.max(0, maxLen))
  const available = maxLen - marker.length
  const head = Math.ceil(available * 0.6)
  const tail = available - head
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`
}

/** Возвращает суммарный размер выжимки и сообщений истории в символах. */
export function measureHistoryChars(session: ExpertSession): number {
  const summaryLen = session.summary?.length ?? 0
  const messagesLen = session.history.reduce((sum, item) => sum + item.content.length, 0)
  return summaryLen + messagesLen
}

/** Безопасно сериализует ошибку в читаемую строку. */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

/** Определяет, связана ли ошибка с ограничением лимитов подписки (HTTP 429 / rate limit). */
export function isRateLimitError(err: unknown): boolean {
  const text = describeError(err)
  return /429|rate[_\s-]?limit|quota|usage_limit_exceeded/i.test(text)
}

/** Выбирает подходящую модель с учётом доступного провайдера (`google-ai-plan` предпочтительнее `google`). */
export function resolveProviderFallback(
  configured: string,
  availableProviders: ReadonlySet<string>,
): string {
  const parsed = parseModel(configured)
  if (!parsed) return configured
  if (availableProviders.size === 0 || availableProviders.has(parsed.providerID)) {
    return configured
  }
  if (parsed.providerID === "google-ai-plan" && availableProviders.has("google")) {
    return `google/${parsed.modelID}`
  }
  if (parsed.providerID === "google" && availableProviders.has("google-ai-plan")) {
    return `google-ai-plan/${parsed.modelID}`
  }
  return configured
}

/** Парсит JSON-переопределения настроек; `null` означает «использовать значение по умолчанию». */
export function parseSettingsOverrides(rawJson: string): Partial<DualOrchestratorSettings> {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    const out: { -readonly [K in keyof DualOrchestratorSettings]?: DualOrchestratorSettings[K] } = {}

    if (typeof obj.enabled === "boolean") out.enabled = obj.enabled
    if (typeof obj.orchestratorModel === "string" && obj.orchestratorModel.trim()) {
      out.orchestratorModel = obj.orchestratorModel.trim()
    }
    if (typeof obj.smallModel === "string" && obj.smallModel.trim()) {
      out.smallModel = obj.smallModel.trim()
    }
    if (typeof obj.expertModel === "string" && obj.expertModel.trim()) {
      out.expertModel = obj.expertModel.trim()
    }
    if (typeof obj.maxCallsPerTurn === "number" && Number.isFinite(obj.maxCallsPerTurn) && obj.maxCallsPerTurn >= 1) {
      out.maxCallsPerTurn = Math.floor(obj.maxCallsPerTurn)
    }
    if (
      typeof obj.historyCharLimit === "number" &&
      Number.isFinite(obj.historyCharLimit) &&
      obj.historyCharLimit >= 500
    ) {
      out.historyCharLimit = Math.floor(obj.historyCharLimit)
    }
    if (
      typeof obj.keepLastExchanges === "number" &&
      Number.isFinite(obj.keepLastExchanges) &&
      obj.keepLastExchanges >= 0
    ) {
      out.keepLastExchanges = Math.floor(obj.keepLastExchanges)
    }
    if (typeof obj.maxFileChars === "number" && Number.isFinite(obj.maxFileChars) && obj.maxFileChars >= 500) {
      out.maxFileChars = Math.floor(obj.maxFileChars)
    }
    if (typeof obj.sessionFile === "string" && obj.sessionFile.trim()) {
      out.sessionFile = obj.sessionFile.trim()
    }
    return out
  } catch {
    return {}
  }
}

/** Читает настройки из `<projectDir>/.opencode/dual-orchestrator.json`. */
export async function loadSettings(projectDir: string): Promise<DualOrchestratorSettings> {
  const settingsPath = path.resolve(projectDir, SETTINGS_RELATIVE_PATH)
  try {
    const raw = await readFile(settingsPath, "utf8")
    return { ...DEFAULT_SETTINGS, ...parseSettingsOverrides(raw) }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

/** Загружает файл памяти сессии; при отсутствии или ошибке возвращает новую пустую сессию. */
export async function loadSession(sessionPath: string): Promise<ExpertSession> {
  try {
    const raw = await readFile(sessionPath, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return createEmptySession()
    const obj = parsed as Partial<ExpertSession>
    if (obj.version !== 1 || !Array.isArray(obj.history) || !obj.files || typeof obj.files !== "object") {
      return createEmptySession()
    }
    return {
      version: 1,
      createdAt: typeof obj.createdAt === "string" ? obj.createdAt : new Date().toISOString(),
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
      summary: typeof obj.summary === "string" ? obj.summary : undefined,
      history: obj.history.filter(
        (m): m is HistoryMessage =>
          Boolean(m) && (m.role === "user" || m.role === "assistant") && typeof m.content === "string",
      ),
      files: obj.files,
      stats: {
        calls: typeof obj.stats?.calls === "number" ? obj.stats.calls : 0,
        compactions: typeof obj.stats?.compactions === "number" ? obj.stats.compactions : 0,
      },
    }
  } catch {
    return createEmptySession()
  }
}

/** Атомарно сохраняет состояние сессии через временный файл и `rename`. */
export async function saveSessionAtomic(sessionPath: string, session: ExpertSession): Promise<void> {
  await mkdir(path.dirname(sessionPath), { recursive: true })
  const tmpPath = `${sessionPath}.tmp.${process.pid}.${Date.now()}`
  await writeFile(tmpPath, JSON.stringify(session, null, 2), "utf8")
  await rename(tmpPath, sessionPath)
}

/** Планирует сжатие истории по Sliding Window. */
export function planCompaction(
  session: ExpertSession,
  settings: Pick<DualOrchestratorSettings, "historyCharLimit" | "keepLastExchanges">,
): CompactionPlan {
  if (measureHistoryChars(session) <= settings.historyCharLimit) {
    return { needed: false, oldMessages: [], recentMessages: session.history, summarizerInput: "" }
  }
  const keepMessages = Math.max(0, settings.keepLastExchanges * 2)
  const splitIdx = keepMessages === 0 ? session.history.length : Math.max(0, session.history.length - keepMessages)
  const oldMessages = session.history.slice(0, splitIdx)
  const recentMessages = session.history.slice(splitIdx)

  const inputParts: string[] = []
  if (session.summary?.trim()) {
    inputParts.push(`### Предыдущая выжимка:\n${session.summary.trim()}`)
  }
  if (oldMessages.length > 0) {
    inputParts.push(
      oldMessages.map((m) => `### ${m.role === "user" ? "Оркестратор" : "Эксперт"}:\n${m.content}`).join("\n\n"),
    )
  }

  return {
    needed: true,
    oldMessages,
    recentMessages,
    summarizerInput: inputParts.join("\n\n"),
  }
}

/** Резервная экстрактивная выжимка на случай, если суммаризатор недоступен. */
export function buildExtractiveSummary(previousSummary: string | undefined, oldMessages: readonly HistoryMessage[]): string {
  const parts: string[] = []
  if (previousSummary?.trim()) parts.push(previousSummary.trim())
  for (const msg of oldMessages) {
    const label = msg.role === "user" ? "Оркестратор" : "Эксперт"
    const snippet = msg.content.slice(0, 600).trim()
    if (snippet) parts.push(`[${label}]: ${snippet}`)
  }
  return truncateMiddle(parts.join("\n\n"), 4_000)
}

/** Применяет выжимку к сессии и при необходимости подрезает оставшиеся сообщения под лимит. */
export function applyCompaction(
  session: ExpertSession,
  plan: CompactionPlan,
  summary: string | undefined,
  historyCharLimit: number,
): void {
  if (!plan.needed) return
  if (summary !== undefined) {
    const maxSummaryLen = plan.recentMessages.length > 0 ? Math.floor(historyCharLimit * 0.4) : historyCharLimit
    session.summary = truncateMiddle(summary, Math.max(0, maxSummaryLen))
  }
  session.history = [...plan.recentMessages]
  if (measureHistoryChars(session) > historyCharLimit && session.history.length > 0) {
    const summaryLen = session.summary?.length ?? 0
    const budget = Math.max(0, historyCharLimit - summaryLen)
    const perMessage = Math.floor(budget / session.history.length)
    session.history = session.history.map((m) => ({
      ...m,
      content: truncateMiddle(m.content, perMessage),
    }))
  }
  session.stats.compactions += 1
}

/** Подбирает идентификатор языка для markdown-блока по расширению файла. */
function fenceLang(posixPath: string): string {
  const ext = path.extname(posixPath).toLowerCase().slice(1)
  if (!ext) return ""
  if (ext === "mts" || ext === "cts") return "ts"
  if (ext === "mjs" || ext === "cjs") return "js"
  return ext
}

/**
 * Готовит файлы для запроса к эксперту:
 * - новые файлы из `requestedFiles` идут целиком (с защитой от выхода за пределы проекта и бинарников);
 * - все файлы, уже присутствующие в `session.files`, проверяются на изменения и передаются ТОЛЬКО как unified diff.
 */
export async function prepareFilesAndDiffs(
  projectRoot: string,
  session: ExpertSession,
  requestedFiles: readonly string[],
  maxFileChars: number,
  now = new Date().toISOString(),
): Promise<PreparedFiles> {
  const fullFiles: Array<{ rel: string; content: string; truncated: boolean }> = []
  const diffs: Array<{ rel: string; patch: string }> = []
  const unchanged: string[] = []
  const deleted: string[] = []
  const issues: string[] = []
  const pendingSnapshots = new Map<string, FileSnapshot>()
  const pendingDeletes = new Set<string>()

  const requestedNewKeys = new Set<string>()
  for (const rawPath of requestedFiles) {
    const abs = path.resolve(projectRoot, rawPath)
    const relRaw = path.relative(projectRoot, abs)
    if (!relRaw || relRaw.startsWith("..") || path.isAbsolute(relRaw)) {
      issues.push(`${rawPath} — отклонено (вне проекта)`)
      continue
    }
    const key = toPosixPath(relRaw)
    if (!Object.prototype.hasOwnProperty.call(session.files, key)) {
      requestedNewKeys.add(key)
    }
  }

  for (const key of requestedNewKeys) {
    const abs = path.resolve(projectRoot, key)
    try {
      const info = await stat(abs)
      if (!info.isFile()) {
        issues.push(`${key} — не является обычным файлом`)
        continue
      }
      const buf = await readFile(abs)
      if (buf.includes(0)) {
        issues.push(`${key} — бинарный, пропущен`)
        continue
      }
      const content = buf.toString("utf8")
      const truncated = content.length > maxFileChars
      const forPrompt = truncated
        ? `${content.slice(0, maxFileChars)}\n…[файл обрезан плагином до ${maxFileChars} символов]…`
        : content
      fullFiles.push({ rel: key, content: forPrompt, truncated })
      pendingSnapshots.set(key, { hash: sha1(content), content, sentAt: now })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      issues.push(code === "ENOENT" ? `${key} — не найден` : `${key} — ошибка чтения (${describeError(err)})`)
    }
  }

  for (const [key, prev] of Object.entries(session.files)) {
    const abs = path.resolve(projectRoot, key)
    try {
      const info = await stat(abs)
      if (!info.isFile()) {
        deleted.push(key)
        pendingDeletes.add(key)
        continue
      }
      const buf = await readFile(abs)
      if (buf.includes(0)) {
        issues.push(`${key} — стал бинарным, пропущен`)
        continue
      }
      const current = buf.toString("utf8")
      const currentHash = sha1(current)
      if (currentHash === prev.hash) {
        unchanged.push(key)
      } else {
        const patch = createTwoFilesPatch(
          `a/${key}`,
          `b/${key}`,
          prev.content,
          current,
          "отправлено эксперту ранее",
          "текущая версия",
          { context: 3 },
        )
        diffs.push({ rel: key, patch })
        pendingSnapshots.set(key, { hash: currentHash, content: current, sentAt: now })
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === "ENOENT") {
        deleted.push(key)
        pendingDeletes.add(key)
      } else {
        issues.push(`${key} — ошибка проверки изменений (${describeError(err)})`)
      }
    }
  }

  return { fullFiles, diffs, unchanged, deleted, issues, pendingSnapshots, pendingDeletes }
}

/** Собирает текст текущего запроса (сохраняется в `session.history` как `user`). */
export function buildCurrentMessage(task: string, prepared: PreparedFiles): string {
  const sections: string[] = [`## Задача\n${task.trim()}`]
  if (prepared.fullFiles.length > 0) {
    const block = prepared.fullFiles
      .map((f) => `### ${f.rel}${f.truncated ? " (обрезан)" : ""}\n\`\`\`${fenceLang(f.rel)}\n${f.content}\n\`\`\``)
      .join("\n\n")
    sections.push(`## Файлы (полный текст)\n${block}`)
  }
  if (prepared.diffs.length > 0) {
    const block = prepared.diffs
      .map((d) => `### ${d.rel}\n\`\`\`diff\n${d.patch.trimEnd()}\n\`\`\``)
      .join("\n\n")
    sections.push(`## Изменения с прошлой консультации (unified diff)\n${block}`)
  }
  if (prepared.deleted.length > 0) {
    sections.push(`## Удалённые файлы\n${prepared.deleted.map((f) => `- ${f} (УДАЛЁН)`).join("\n")}`)
  }
  if (prepared.unchanged.length > 0) {
    sections.push(`## Без изменений\n${prepared.unchanged.join(", ")}`)
  }
  if (prepared.issues.length > 0) {
    sections.push(`## Отклонено / не найдено\n${prepared.issues.map((i) => `- ${i}`).join("\n")}`)
  }
  return sections.join("\n\n")
}

/** Собирает полный stateless-промпт для эксперта (системная инструкция + выжимка + история + текущий запрос). */
export function buildExpertPrompt(session: ExpertSession, currentMessage: string): string {
  const parts: string[] = [`<system>\n${EXPERT_SYSTEM_PROMPT}\n</system>`]
  if (session.summary?.trim()) {
    parts.push(`=== ВЫЖИМКА РАННИХ ШАГОВ ===\n${session.summary.trim()}`)
  }
  if (session.history.length > 0) {
    const historyText = session.history
      .map((m) => `### ${m.role === "user" ? "Оркестратор" : "Эксперт"}:\n${m.content}`)
      .join("\n\n")
    parts.push(`=== ИСТОРИЯ КОНСУЛЬТАЦИИ ===\n${historyText}`)
  }
  parts.push(`${CURRENT_REQUEST_MARKER}\n${currentMessage}`)
  return parts.join("\n\n")
}

/** Простой счётчик вызовов `consult_expert` в рамках одного хода оркестратора. */
export function createTurnRateLimiter() {
  const counts = new Map<string, number>()
  return {
    used(sessionID: string): number {
      return counts.get(sessionID) ?? 0
    },
    isLimited(sessionID: string, maxCalls: number): boolean {
      return (counts.get(sessionID) ?? 0) >= maxCalls
    },
    increment(sessionID: string): number {
      const next = (counts.get(sessionID) ?? 0) + 1
      counts.set(sessionID, next)
      return next
    },
    reset(sessionID: string): void {
      counts.delete(sessionID)
    },
  }
}

/** Фиксирует успешный обмен с экспертом в памяти (без записи на диск). */
export function commitExchange(
  session: ExpertSession,
  currentMessage: string,
  answer: string,
  prepared: PreparedFiles,
  now = new Date().toISOString(),
): void {
  session.history.push(
    { role: "user", content: currentMessage, ts: now },
    { role: "assistant", content: answer, ts: now },
  )
  for (const [key, snap] of prepared.pendingSnapshots) {
    session.files[key] = snap
  }
  for (const key of prepared.pendingDeletes) {
    delete session.files[key]
  }
  session.stats.calls += 1
  session.updatedAt = now
}

/** Формирует короткий информационный футер к ответу эксперта. */
export function formatConsultationFooter(
  callsThisTurn: number,
  maxCallsPerTurn: number,
  prepared: PreparedFiles,
): string {
  const fullList = prepared.fullFiles.length > 0 ? prepared.fullFiles.map((f) => f.rel).join(", ") : "нет"
  const diffList = prepared.diffs.length > 0 ? prepared.diffs.map((d) => d.rel).join(", ") : "нет"
  const unchangedList = prepared.unchanged.length > 0 ? prepared.unchanged.join(", ") : "нет"
  return [
    `— вызовов в этом ответе: ${callsThisTurn}/${maxCallsPerTurn}`,
    `полный текст: [${fullList}]`,
    `diff: [${diffList}]`,
    `без изменений: [${unchangedList}]`,
    ...(prepared.deleted.length > 0 ? [`удалено: [${prepared.deleted.join(", ")}]`] : []),
    ...(prepared.issues.length > 0 ? [`пропущено: [${prepared.issues.join("; ")}]`] : []),
  ].join("; ")
}
