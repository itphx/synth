# ADR-163: Бюджет AGENTS.md — лимиты, уведомление об обрезке и гейт

> **Статус:** ✅ Реализовано (2026-12-17).
> **Дата:** 2026-12-17.
> **Связано:** [ADR-069](./adr-069-project-instructions-agents-md.md) (проектные инструкции, §5.1 «обрезка»), [ADR-095](./adr-095-god-object-decomposition.md) (потолки размера файлов, гейт `pnpm size`), [ADR-070](./adr-070-system-prompt-composer.md) (composer блоков системного промпта), [ADR-072](./adr-072-settings-ui-kit.md) (runtime-настройки и админ-разделы UI).
> **Источник:** ADR-069.

## Контекст

`AGENTS.md` — инструкции, которые модель читает при каждом ходе (ADR-069). Их размер рос молча: в
дереве 19 файлов суммарно ~1,4 млн символов, корневой давно перевалил за 60 000, пакетные — за
20 000. Три дефекта:

1. **Кап не имел отношения к реальному объёму.** Динамический кап от окна модели
   (`windowRatio`/`minChars`/`maxCharsCeiling`) отдавал tiny-моделям почти всё, а lazy-кап 8 000
   доставлял лишь ~2% содержимого `packages/core`/`packages/ui` — файлы по 400k+ обрезались до
   заголовка, «инструкции в промпте» и «файлы на диске» разошлись.
2. **Гейта не было.** Ни один CI-гейт про размер инструкций не знал — рост был невидим, тот же
   класс дефекта, что закрыл ADR-095 для кода: заявленное и фактическое расходятся молча.
3. **Агент не знал об обрезке.** Урезанный блок выглядел как полный; пропуск критичной части
   молча менял поведение хода.

## Решение

1. **Лимиты — два уровня и per-file капы.** Инстансные значения — **дефолты**: `instructions.maxChars`
   (кап **корневого** файла merged-цепочки) **10 000** символов, `instructions.lazy.maxChars`
   (кап **каждого остального** файла — промежуточные каталоги цепочки и lazy-подкаталоги) **3 000**,
   `instructions.totalMaxChars` (**жёсткий лимит** суммарного объёма — при превышении контент
   обрезается, и это же порог баннера) **524 288** (512 KiB — как `MAX_BYTES` в opencode).
   Проект перекрывает **только** `maxChars`/`lazyMaxChars` (`Project.instructions`); `totalMaxChars` —
   инстансный. `windowRatio`/`minChars`/`maxCharsCeiling` помечены deprecated — применяются только
   если `maxChars` не задан, а он задан по умолчанию.
2. **Runtime-настройка инстанса.** `GET/PUT/DELETE /api/v2/settings/instructions` →
   `{limits:{maxChars,lazyMaxChars,totalMaxChars}, saved, defaults, source:'runtime'|'config'|'default',
   restartRequired:false}`; границы `maxChars` 1 000…500 000, `lazyMaxChars` 1 000…200 000,
   `totalMaxChars` 1 000…1 000 000; приоритет runtime (`settings.json`/PG) > `config.yaml` > default;
   применяется сразу (оркестратор читает live-резолвер при каждой сборке блока); аудит
   `scope:'instructions'`; UI — блок «Проектные инструкции» в разделе «Управление контекстом»
   (ADR-072).
3. **Проектные лимиты.** `GET/PUT/DELETE /api/v2/projects/:id/instructions` →
   `{limits:{maxChars,lazyMaxChars}, saved, defaults, source:'project'|'runtime'|'config'|'default',
   restartRequired:false}`; `null` в теле снимает поле, отсутствующее — не меняет; хранение —
   `Project.instructions` (PG-миграция `066`, колонка `instructions` jsonb); права — чтение проекта /
   `canEditProjectContent`; аудит `scope:'instructions'`, `source:'project'`. Приоритет эффективного
   значения — **проект > runtime инстанса > config.yaml > дефолт схемы** (единый резолвер
   `resolveEffectiveInstructionsLimits`). UI — блок на вкладке «Проект» правой панели.
4. **Уведомление об обрезке.** Prompt-ассеты `prompts/system/INSTRUCTIONS_TRUNCATED.{ru,en}.md`
   (переопределяемые через `{userDataDir}/user/system/`, как `SCHEDULER.*.md`); composer добавляет
   блок `instructions.truncated` (тир `context`, order 14) перед блоком `instructions` (order 15)
   — только при `status:'truncated'` и без `systemPrompt`-override; в lazy-догрузке уведомление
   ставится в начало блока, если обрезан хотя бы один файл. Маркер обрезки перечисляет
   **вырезанные разделы** (`Omitted sections: …` — как `_omitted_headings` в hermes-agent).
   Пользователю — баннер над композером при превышении `totalMaxChars` и таблица фактически
   использованных файлов в «Статистике» (данные — из событий `context.instructions_loaded`).
5. **Маркер границы** (конвенция контента): `<!-- agents-md:critical-end -->` + видимая цитата
   «⚠️ Граница лимита…»; часть файла до маркера обязана быть ≤ порога. Маркер обрезки
   перечисляет **вырезанные разделы** (`Omitted sections: …` — как `_omitted_headings` в
   hermes-agent), чтобы агент видел, что именно потерял.
6. **Гейт.** `scripts/agents-md-budget.mjs` + `scripts/agents-md-budget.json` (пороги `chain`
   60 000 / `lazy` 20 000 символов — **целевые для проекта Synth**, без исключений — решение
   владельца 2026-12-17), `pnpm agents:budget`, переиспользуемый (`--root`/`--budget`);
   подключён в CI (job «gates», рядом с `node scripts/size-budget.mjs`) и в тестах гейтов.

## Альтернативы

| Альтернатива | Почему отвергнута |
|---|---|
| Поднять капы (60k/20k) ещё выше | не решает: инструкции и так разрослись до ~1,4 млн символов суммарно; правило — `AGENTS.md` = «что нужно знать всегда», детали → `docs/` |
| Исключения с ратчетом (как у `size-budget.json`) | владелец решил 2026-12-17: исключений нет — по одному порогу на класс, поднять порог можно только правкой JSON в том же PR, рост виден в диффе |
| Оставить динамику от окна модели (`windowRatio`) | уже дала «tiny-модель получает почти всё» и разъезд с реальностью; явный `maxChars` проще предсказать, настроить и проверить |

## Последствия

- **Миграция контента в `docs/` — выполнена:** корневой `AGENTS.md` — 91 269 → 56 527 символов
  (триггеры → `docs/TRIGGERS.md`, деплой → скилл, инструменты/окружение → `docs/`), пакетные —
  все ≤ 20 000 (core 441 165 → 8 329, ui 353 368 → 11 532, backend 63 515 → 12 935, shared
  57 626 → 1 903, executor 54 939 → 5 191, storage-postgres 35 697 → 6 178); детали — в
  `docs/{core,ui,backend,shared,executor,storage-postgres}/*.md`. Маркер границы остаётся для
  будущих превышений.
- **Гейт блокирует рост:** файл сверх порога без маркера или с критической частью больше порога
  валит `pnpm agents:budget` (и CI после подключения).
- **Лимиты настраиваются в UI** («Управление контекстом») и применяются сразу; агент явно узнаёт
  об обрезке и может дочитать файл `read_file`.

## Статус в коде

| Что | Где |
|---|---|
| Схема `instructionsLimitsSchema` и тип `InstructionsLimits` (дефолты 10 000/3 000/524 288) | `packages/shared/src/schemas/index.ts`, `packages/shared/src/config/defaults.ts` |
| Live-резолвер лимитов (`resolveInstructionsLimits`, `resolveEffectiveInstructionsLimits`), `RuntimeSettings.instructionsLimits` | `packages/core/src/storage/runtime-settings.ts` |
| Роут `GET/PUT/DELETE /api/v2/settings/instructions` (core и backend `mount-routes.ts`) | `packages/core/src/server/routes/settings-instructions.ts` |
| Проектные лимиты: `Project.instructions`, роут `/projects/:id/instructions`, PG-миграция `066` | `packages/shared/src/types/project.ts`, `packages/core/src/server/routes/projects-instructions.ts`, `packages/storage-postgres/src/migrations/066-project-instructions.ts` |
| Проброс эффективных лимитов в резолвер и lazy-загрузчик | `packages/core/src/engine/context/{instructions,lazy-instructions}.ts`, `packages/core/src/engine/orchestrator/prompt.ts` |
| Уведомление об обрезке (ассеты, `getInstructionsTruncatedNotice`, блок `instructions.truncated` order 14) | `packages/core/prompts/system/INSTRUCTIONS_TRUNCATED.{ru,en}.md`, `packages/core/src/engine/context/{composer,config,lazy-instructions}.ts` |
| UI: настройки инстанса, проектные лимиты, таблица в «Статистике», баннер | `packages/ui/src/components/admin/InstructionsLimitsSettings.tsx`, `packages/ui/src/components/panels/project/ProjectInstructionsLimits.tsx`, `packages/ui/src/components/panels/stats/InstructionsSection.tsx`, `packages/ui/src/components/chat/InstructionsWarningPanel.tsx` |
| Гейт | `scripts/agents-md-budget.mjs`, `scripts/agents-md-budget.json` |
| Тесты | `packages/core/src/server/routes/{settings,projects}-instructions.test.ts`, `packages/core/src/engine/context/{composer,config,lazy-instructions}.test.ts`, `packages/ui/src/components/{admin/InstructionsLimitsSettings,panels/stats/InstructionsSection,panels/project/ProjectInstructionsLimits,chat/InstructionsWarningPanel}.test.tsx` |

## История

- 2026-12-17 — ADR-163 создан: лимиты 60k/20k с runtime-настройкой, уведомление об обрезке и гейт `agents-md-budget` (источник — ADR-069).
- 2026-12-17 — per-file капы (корень `maxChars`, остальные `lazyMaxChars`), маркер с перечнем вырезанных разделов, `totalMaxChars` — жёсткий лимит; контент мигрирован в `docs/`, гейт подключён в CI.
