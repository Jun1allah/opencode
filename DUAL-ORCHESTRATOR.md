# OpenCode Dual Orchestrator (вшитая версия)

Этот форк `anomalyco/opencode` (`v2.6.7`, ветка `dual-orchestrator`) включает **вшитый прямо в ядро** плагин «Оркестратор + Хирург-консультант».

## Что вшито в исходники

- [packages/core/src/plugin/dual-orchestrator-core.ts](packages/core/src/plugin/dual-orchestrator-core.ts) — чистая логика памяти `.opencode/expert_session.json`, атомарной записи, unified diff (`createTwoFilesPatch` из `diff`), защиты от path traversal, sliding window сжатия и rate limiter (3 вызова за ход).
- [packages/core/src/plugin/dual-orchestrator.ts](packages/core/src/plugin/dual-orchestrator.ts) — встроенный плагин OpenCode (`id: "opencode.dual-orchestrator"`):
  - настраивает роли по умолчанию (`build`/`plan` → `gemini-4-neon`, `explore`/`general` и суммаризатор → `gemini-4-hydrogen`, скрытый `expert` без инструментов → `openai/gpt-6.3-astra`);
  - автоматически выбирает встроенного провайдера `google-ai-plan`, либо `google`, если подключён именно он;
  - добавляет системные правила оркестратора в `build` и `plan`;
  - регистрирует встроенный инструмент `consult_expert` с нативным stateless-вызовом `ctx.experimental.generate.text` (инструменты и доступ к ФС полностью отключены);
  - сбрасывает лимит `consult_expert` при каждом новом сообщении пользователя (`session.hook("prompt")`).
- [packages/core/src/plugin/internal.ts](packages/core/src/plugin/internal.ts) — регистрация `DualOrchestratorPlugin.Plugin` в массиве встроенных плагинов `pre`.
- [.github/workflows/build-windows-desktop.yml](.github/workflows/build-windows-desktop.yml) — сборка Windows x64 CLI (`opencode.exe`) + установщика OpenCode Desktop (`OpenCode-Rune-...-windows-x64-setup.exe`) со вшитым CLI через `OPENCODE_RUNE_CLI_BIN`.
- [packages/core/test/plugin/dual-orchestrator.test.ts](packages/core/test/plugin/dual-orchestrator.test.ts) — unit-тест для `bun test`.
- [scripts/verify-dual-orchestrator.ts](scripts/verify-dual-orchestrator.ts) — автономная проверка ядра плагина на Node.

Приятный бонус: в OpenCode `v2.6.7` уже **из коробки** встроены оба нужных провайдера подписок:
- `google-ai-plan` (`Sign in with Google`) — модели `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-helium`;
- `openai` (`Sign in with ChatGPT`) — включает `gpt-6.3-astra` и `gpt-6.3-astra-fast`.

---

## Способ 1 (рекомендуется): собрать готовый `.exe` в GitHub Actions

Этот способ не требует установки Rust, Visual Studio C++ Build Tools или Bun и не тратит место на диске `C:`.

1. Создайте пустой репозиторий на GitHub (можно приватный), например `opencode-dual`.
2. Отправьте туда ветку `dual-orchestrator`:
   ```powershell
   Set-Location D:\opencode-dual
   git remote add origin https://github.com/<ВАШ_НИК>/opencode-dual.git
   git push -u origin dual-orchestrator
   ```
3. В репозитории откройте вкладку **Actions** → **Build Windows Desktop (Dual Orchestrator)** → **Run workflow** (профиль `release-thin` собирается быстрее, `release` — с полной оптимизацией).
4. После завершения скачайте артефакт `opencode-dual-windows-x64` — внутри будут готовый установщик `OpenCode-Rune-2.6.7-dual.1-windows-x64-setup.exe`, `.zip` и отдельный `opencode.exe`.

---

## Способ 2: локальная сборка на ПК (после очистки диска `C:`)

Понадобятся **Bun 1.4.4**, **Rust 1.99.1** и **Visual Studio C++ Build Tools** (на `C:` лучше освободить 15–20 ГБ):

```powershell
Set-Location D:\opencode-dual
bun install --frozen-lockfile

$env:OPENCODE_TARGET = "windows-x64"
bun run --cwd packages/cli script/build.ts --skip-install

Set-Location D:\opencode-dual\packages\desktop
$env:OPENCODE_RUNE_VERSION = "2.6.7-dual.1"
$env:OPENCODE_RUNE_BUILD_CHANNEL = "dev"
$env:OPENCODE_NO_PGO = "1"
$env:OPENCODE_RUNE_BUNDLE_CLI = "1"
$env:OPENCODE_RUNE_CLI_BIN = "D:\opencode-dual\packages\cli\dist\cli-windows-x64\bin\opencode.exe"
pwsh apps/installer/scripts/package.ps1 -Out D:\opencode-dual\dist-desktop -Arch x64 -Profile release-thin -NoPgo
```

---

## Как подключить обе подписки после запуска

1. Установите и откройте собранный `OpenCode-Rune-...-windows-x64-setup.exe`.
2. В настройках провайдеров (или командой `/connect`):
   - **OpenAI** → **Sign in with ChatGPT** (подписка ChatGPT Plus/Pro);
   - **Google AI plan** → **Sign in with Google** (подписка Google AI).
3. Если нужно переопределить модели или лимиты в конкретном проекте, создайте файл `.opencode/dual-orchestrator.json`:
   ```json
   {
     "enabled": true,
     "orchestratorModel": "google-ai-plan/gemini-4-neon",
     "smallModel": "google-ai-plan/gemini-4-hydrogen",
     "expertModel": "openai/gpt-6.3-astra",
     "maxCallsPerTurn": 3,
     "historyCharLimit": 40000,
     "keepLastExchanges": 3,
     "maxFileChars": 60000,
     "sessionFile": ".opencode/expert_session.json"
   }
   ```
   Любое поле можно не указывать или задать `null`, чтобы использовать значение по умолчанию.

> **Важно:** соблюдение условий использования личных подписок в сторонних клиентах остаётся на ответственности пользователя.
