export * as DualOrchestratorPlugin from "./dual-orchestrator.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Agent } from "../agent.js"
import { Model } from "@opencode/schema/model"
import { Effect, Schema, Semaphore, Stream } from "effect"
import path from "node:path"
import type { PluginInternal } from "./internal.js"
import {
  applyCompaction,
  buildCurrentMessage,
  buildExpertPrompt,
  buildExtractiveSummary,
  commitExchange,
  createEmptySession,
  createTurnRateLimiter,
  DEFAULT_SETTINGS,
  describeError,
  formatConsultationFooter,
  isRateLimitError,
  loadSession,
  loadSettings,
  ORCHESTRATOR_INSTRUCTIONS,
  planCompaction,
  prepareFilesAndDiffs,
  resolveProviderFallback,
  saveSessionAtomic,
  SUMMARIZER_SYSTEM_PROMPT,
  type DualOrchestratorSettings,
} from "./dual-orchestrator-core.js"

const orchestratorID = Agent.ID.make("orchestrator")
const planID = Agent.ID.make("plan")
const exploreID = Agent.ID.make("explore")
const generalID = Agent.ID.make("general")
const expertID = Agent.ID.make("expert")

/** Пер-каталоговая блокировка, чтобы параллельные вызовы consult_expert не портили JSON-память. */
const locks = new Map<string, Semaphore.Semaphore>()
const lockFor = (directory: string) => {
  const existing = locks.get(directory)
  if (existing) return existing
  const created = Semaphore.makeUnsafe(1)
  locks.set(directory, created)
  return created
}

const ConsultInput = Schema.Struct({
  task: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Чёткое ТЗ для эксперта: цель, ограничения, что уже проверил, ожидаемый формат ответа.",
  }),
  files: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Пути к НОВЫМ файлам относительно корня проекта (уже отправленные ранее можно не передавать).",
  }),
  reset_session: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Сбросить историю и снапшоты файлов (используй для новой несвязанной задачи).",
  }),
})

const ConsultOutput = Schema.Struct({
  answer: Schema.String,
  callsThisTurn: Schema.Number,
  maxCallsPerTurn: Schema.Number,
  fullFiles: Schema.Array(Schema.String),
  diffs: Schema.Array(Schema.String),
  unchanged: Schema.Array(Schema.String),
  deleted: Schema.Array(Schema.String),
  compactions: Schema.Number,
  limited: Schema.Boolean,
})

function safeModelRef(modelString: string): Model.Ref | undefined {
  try {
    return Model.Ref.parse(modelString)
  } catch {
    return undefined
  }
}

/**
 * Встроенный плагин «Оркестратор + Хирург-консультант» для OpenCode.
 *
 * Распределяет роли между подписками Google AI (`google-ai-plan` / `google`) и ChatGPT Plus (`openai`):
 * - `build` / `plan`: главный оркестратор (`gemini-4-neon`);
 * - `explore` / `general` / суммаризатор: лёгкая модель (`gemini-4-hydrogen`);
 * - `expert` (скрытый, без инструментов): точечный консультант (`gpt-6.3-astra`), вызывается через `consult_expert`.
 */
export const Plugin = define({
  id: "opencode.dual-orchestrator",
  effect: Effect.fn("DualOrchestratorPlugin")(function* (ctx) {
    const projectDir = ctx.location.directory
    const worktreeRoot = ctx.location.project.directory || projectDir
    const lock = lockFor(projectDir)
    const rateLimiter = createTurnRateLimiter()

    // Список доступных провайдеров обновляется при изменении каталога моделей, чтобы выбирать
    // `google-ai-plan` по умолчанию и автоматически падать на `google`, если подключён именно он.
    const availableProviders = new Set<string>()
    const readProviders = ctx.model.list({ types: ["chat"] }).pipe(
      Effect.map((response) => {
        availableProviders.clear()
        for (const model of response.data) {
          availableProviders.add(model.providerID)
        }
      }),
      Effect.catch(() => Effect.void),
    )
    yield* readProviders
    yield* ctx.event.subscribe({ types: ["model.updated"] }).pipe(
      Stream.runForEach(() => readProviders.pipe(Effect.andThen(ctx.agent.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    )

    const currentSettings = Effect.tryPromise({
      try: () => loadSettings(projectDir),
      catch: () => DEFAULT_SETTINGS,
    }).pipe(Effect.orElseSucceed(() => DEFAULT_SETTINGS))

    const initialSettings: DualOrchestratorSettings = yield* currentSettings

    // 1. Роли агентов по умолчанию. Запускается в фазе `pre`, поэтому пользовательский opencode.json
    //    (фаза `post`, ConfigAgentPlugin) всегда может переопределить любую модель.
    yield* ctx.agent.transform((editor) => {
      if (!initialSettings.enabled) return

      const orchestratorRef = safeModelRef(
        resolveProviderFallback(initialSettings.orchestratorModel, availableProviders),
      )
      const smallRef = safeModelRef(resolveProviderFallback(initialSettings.smallModel, availableProviders))
      const expertRef = safeModelRef(initialSettings.expertModel)

      if (orchestratorRef) {
        editor.update(orchestratorID, (item) => {
          item.name = Agent.Name.make("Orchestrator")
          item.description =
            "Главный оркестратор (Gemini 4 Neon + точечный хирург GPT-6.3 Astra через consult_expert)."
          item.mode = "primary"
          if (!item.model) item.model = orchestratorRef
        })
        editor.default(orchestratorID)
        editor.update(Agent.defaultID, (item) => {
          if (!item.model) item.model = orchestratorRef
        })
        editor.update(planID, (item) => {
          if (!item.model) item.model = orchestratorRef
        })
      }

      editor.update(exploreID, (item) => {
        if (!item.model && smallRef) item.model = smallRef
        item.permissions.push({ action: "consult_expert", resource: "*", effect: "deny" })
      })

      editor.update(generalID, (item) => {
        if (!item.model && smallRef) item.model = smallRef
        item.permissions.push({ action: "consult_expert", resource: "*", effect: "deny" })
      })

      editor.update(expertID, (item) => {
        item.name = Agent.Name.make("Expert (GPT Surgeon)")
        item.description =
          "Эксперт-консультант (GPT). Вызывается только встроенным инструментом consult_expert, доступа к ФС и инструментам нет."
        item.mode = "subagent"
        item.hidden = true
        if (expertRef) item.model = expertRef
        item.permissions = [{ action: "*", resource: "*", effect: "deny" }]
      })
    })

    // 2. Сбрасываем лимит вызовов consult_expert на каждом новом сообщении пользователя.
    yield* ctx.session.hook("prompt", (event) => {
      rateLimiter.reset(event.sessionID)
      return Effect.void
    })

    // 3. Добавляем встроенные правила оркестратора в системный промпт orchestrator, build и plan.
    yield* ctx.session.hook("context", (event) => {
      if (event.agent !== orchestratorID && event.agent !== Agent.defaultID && event.agent !== planID)
        return Effect.void
      return Effect.gen(function* () {
        const settings = yield* currentSettings
        if (!settings.enabled) return
        event.system.push(SystemPart.make(ORCHESTRATOR_INSTRUCTIONS))
      })
    })

    // 4. Регистрируем встроенный инструмент `consult_expert`.
    yield* ctx.tool
      .transform((editor) => {
        if (!initialSettings.enabled) return
        editor.add({
          name: "consult_expert",
          description: [
            "Консультация со второй моделью-экспертом («хирург») без доступа к файловой системе.",
            "Вызывай ТОЛЬКО для сложной алгоритмики, нетривиального рефакторинга и ревью багов.",
            "Файлы, отправленные ранее в текущей задаче, повторно НЕ передавай — плагин сам приложит unified diff.",
            "Ограничение: не более 3 вызовов за один ответ оркестратора.",
          ].join(" "),
          input: ConsultInput,
          output: ConsultOutput,
          options: { codemode: true },
          execute: (input, toolCtx) =>
            lock.withPermit(
              Effect.gen(function* () {
                const settings = yield* currentSettings
                if (!settings.enabled) {
                  const message = "Dual Orchestrator отключён в настройках (.opencode/dual-orchestrator.json)."
                  return {
                    content: message,
                    output: {
                      answer: message,
                      callsThisTurn: 0,
                      maxCallsPerTurn: settings.maxCallsPerTurn,
                      fullFiles: [],
                      diffs: [],
                      unchanged: [],
                      deleted: [],
                      compactions: 0,
                      limited: false,
                    },
                  }
                }

                // Защита лимитов: проверяем до любого обращения к модели эксперта.
                const usedBefore = rateLimiter.used(toolCtx.sessionID)
                if (usedBefore >= settings.maxCallsPerTurn) {
                  const message =
                    `⛔ ЛИМИТ consult_expert: уже ${usedBefore}/${settings.maxCallsPerTurn} вызовов в этом ответе. ` +
                    `Продолжай сам, следующий вызов доступен после нового сообщения пользователя.`
                  return {
                    content: message,
                    output: {
                      answer: message,
                      callsThisTurn: usedBefore,
                      maxCallsPerTurn: settings.maxCallsPerTurn,
                      fullFiles: [],
                      diffs: [],
                      unchanged: [],
                      deleted: [],
                      compactions: 0,
                      limited: true,
                    },
                  }
                }

                // Загружаем локальную память эксперта или сбрасываем при reset_session.
                const sessionPath = path.resolve(projectDir, settings.sessionFile)
                const session = input.reset_session
                  ? createEmptySession()
                  : yield* Effect.tryPromise({
                      try: () => loadSession(sessionPath),
                      catch: () => createEmptySession(),
                    }).pipe(Effect.orElseSucceed(() => createEmptySession()))

                // Сжатие истории (Sliding Window) перед отправкой, если превышен порог символов.
                const compactionPlan = planCompaction(session, settings)
                if (compactionPlan.needed) {
                  let nextSummary: string | undefined = session.summary
                  if (compactionPlan.oldMessages.length > 0) {
                    const summarizerModelStr = resolveProviderFallback(settings.smallModel, availableProviders)
                    const summarizerRef = safeModelRef(summarizerModelStr)
                    const summarizerPrompt = `<system>\n${SUMMARIZER_SYSTEM_PROMPT}\n</system>\n\n${compactionPlan.summarizerInput}`

                    const generatedSummary = yield* ctx.experimental.generate
                      .text({
                        model: summarizerRef,
                        prompt: summarizerPrompt,
                      })
                      .pipe(
                        Effect.map((res) => res.text.trim()),
                        Effect.catch(() => Effect.succeed("")),
                      )

                    nextSummary =
                      generatedSummary || buildExtractiveSummary(session.summary, compactionPlan.oldMessages)
                  }
                  applyCompaction(session, compactionPlan, nextSummary, settings.historyCharLimit)
                }

                // Подготовка файлов: новые идут целиком, уже отправленные — только unified diff.
                const now = new Date().toISOString()
                const prepared = yield* Effect.tryPromise({
                  try: () =>
                    prepareFilesAndDiffs(worktreeRoot, session, input.files ?? [], settings.maxFileChars, now),
                  catch: (error) => new ToolFailure({ message: `Ошибка подготовки файлов: ${describeError(error)}` }),
                })

                const currentMessage = buildCurrentMessage(input.task, prepared)
                const fullPrompt = buildExpertPrompt(session, currentMessage)

                const expertModelRef = safeModelRef(settings.expertModel)
                if (!expertModelRef) {
                  const message = `❌ consult_expert: некорректный ID модели "${settings.expertModel}". Ожидается "provider/model".`
                  return {
                    content: message,
                    output: {
                      answer: message,
                      callsThisTurn: usedBefore,
                      maxCallsPerTurn: settings.maxCallsPerTurn,
                      fullFiles: prepared.fullFiles.map((f) => f.rel),
                      diffs: prepared.diffs.map((d) => d.rel),
                      unchanged: prepared.unchanged,
                      deleted: prepared.deleted,
                      compactions: session.stats.compactions,
                      limited: false,
                    },
                  }
                }

                // Увеличиваем счётчик до реального обращения к модели эксперта (вызовы суммаризатора в лимит не входят).
                const callsNow = rateLimiter.increment(toolCtx.sessionID)

                // Нативный stateless-вызов: в Generate.text жёстко передаётся tools: [] (нет доступа к ФС и инструментам).
                const expertResult = yield* ctx.experimental.generate
                  .text({
                    model: expertModelRef,
                    prompt: fullPrompt,
                  })
                  .pipe(
                    Effect.map((res) => ({ ok: true as const, text: res.text.trim() })),
                    Effect.catch((error) => {
                      const msg = isRateLimitError(error)
                        ? "лимит подписки (429), не повторяй вызов сейчас"
                        : `ошибка вызова ${settings.expertModel}: ${describeError(error)}. Проверь подключение ChatGPT Plus (OpenAI) в провайдерах.`
                      return Effect.succeed({ ok: false as const, text: msg })
                    }),
                  )

                if (!expertResult.ok || !expertResult.text) {
                  const errText = expertResult.ok
                    ? `модель ${settings.expertModel} вернула пустой ответ`
                    : expertResult.text
                  const message = `❌ consult_expert: ${errText}`
                  // При ошибке файл сессии на диске НЕ меняем.
                  return {
                    content: message,
                    output: {
                      answer: message,
                      callsThisTurn: callsNow,
                      maxCallsPerTurn: settings.maxCallsPerTurn,
                      fullFiles: prepared.fullFiles.map((f) => f.rel),
                      diffs: prepared.diffs.map((d) => d.rel),
                      unchanged: prepared.unchanged,
                      deleted: prepared.deleted,
                      compactions: session.stats.compactions,
                      limited: false,
                    },
                  }
                }

                // Успех: коммитим историю и снапшоты и сохраняем атомарно на диск.
                commitExchange(session, currentMessage, expertResult.text, prepared, now)
                yield* Effect.tryPromise({
                  try: () => saveSessionAtomic(sessionPath, session),
                  catch: (error) =>
                    new ToolFailure({ message: `Не удалось сохранить память эксперта: ${describeError(error)}` }),
                })

                const footer = formatConsultationFooter(callsNow, settings.maxCallsPerTurn, prepared)
                return {
                  content: `${expertResult.text}\n\n${footer}`,
                  output: {
                    answer: expertResult.text,
                    callsThisTurn: callsNow,
                    maxCallsPerTurn: settings.maxCallsPerTurn,
                    fullFiles: prepared.fullFiles.map((f) => f.rel),
                    diffs: prepared.diffs.map((d) => d.rel),
                    unchanged: prepared.unchanged,
                    deleted: prepared.deleted,
                    compactions: session.stats.compactions,
                    limited: false,
                  },
                  metadata: {
                    model: settings.expertModel,
                    callsThisTurn: callsNow,
                    maxCallsPerTurn: settings.maxCallsPerTurn,
                    compactions: session.stats.compactions,
                  },
                }
              }),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
} satisfies PluginInternal.InternalPlugin)
