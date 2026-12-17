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

1. **Лимиты.** `instructions.maxChars` — кап merged-цепочки `AGENTS.md` (дефолт **60 000**
   символов); `instructions.lazy.maxChars` — кап блока lazy-подкаталогов (дефолт **20 000**).
   `windowRatio`/`minChars`/`maxCharsCeiling` помечены deprecated — применяются только если
   `maxChars` не задан, а он задан по умолчанию.
2. **Runtime-настройка.** `GET/PUT/DELETE /api/v2/settings/instructions` →
   `{limits:{maxChars,lazyMaxChars}, saved, defaults, source:'runtime'|'config'|'default',
   restartRequired:false}`; границы `maxChars` 1 000…500 000, `lazyMaxChars` 1 000…200 000;
   приоритет runtime (`settings.json`/PG) > `config.yaml` > default; применяется сразу (оркестратор
   читает live-резолвер при каждой сборке блока); аудит `scope:'instructions'`; UI — блок
   «Проектные инструкции» в разделе «Управление контекстом» (ADR-072).
3. **Уведомление об обрезке.** Prompt-ассеты `prompts/system/INSTRUCTIONS_TRUNCATED.{ru,en}.md`
   (переопределяемые через `{userDataDir}/user/system/`, как `SCHEDULER.*.md`); composer добавляет
   блок `instructions.truncated` (тир `context`, order 14) перед блоком `instructions` (order 15)
   — только при `status:'truncated'` и без `systemPrompt`-override; в lazy-догрузке уведомление
   ставится в начало блока, если обрезан хотя бы один файл.
4. **Маркер границы** (конвенция контента): `<!-- agents-md:critical-end -->` + видимая цитата
   «⚠️ Граница лимита…»; часть файла до маркера обязана быть ≤ порога.
5. **Гейт.** `scripts/agents-md-budget.mjs` + `scripts/agents-md-budget.json` (пороги `chain`
   60 000 / `lazy` 20 000 символов, **без исключений** — решение владельца 2026-12-17),
   `pnpm agents:budget`, переиспользуемый (`--root`/`--budget`); в CI подключается в job «gates»
   рядом с `node scripts/size-budget.mjs` — после оптимизации контента.

## Альтернативы

| Альтернатива | Почему отвергнута |
|---|---|
| Поднять капы (60k/20k) ещё выше | не решает: инструкции и так разрослись до ~1,4 млн символов суммарно; правило — `AGENTS.md` = «что нужно знать всегда», детали → `docs/` |
| Исключения с ратчетом (как у `size-budget.json`) | владелец решил 2026-12-17: исключений нет — по одному порогу на класс, поднять порог можно только правкой JSON в том же PR, рост виден в диффе |
| Оставить динамику от окна модели (`windowRatio`) | уже дала «tiny-модель получает почти всё» и разъезд с реальностью; явный `maxChars` проще предсказать, настроить и проверить |

## Последствия

- **Миграция контента в `docs/` — этапами:** корневой и пакетные `AGENTS.md` сжимаются до
  критичного («что нужно знать всегда»), детали выносятся в `docs/`; маркер границы разрешает
  временно превышать порог, пока критическая часть влезает.
- **Гейт блокирует рост:** файл сверх порога без маркера или с критической частью больше порога
  валит `pnpm agents:budget` (и CI после подключения).
- **Лимиты настраиваются в UI** («Управление контекстом») и применяются сразу; агент явно узнаёт
  об обрезке и может дочитать файл `read_file`.

## Статус в коде

| Что | Где |
|---|---|
| Схема `instructionsLimitsSchema` и тип `InstructionsLimits` (границы/дефолты 60 000/20 000) | `packages/shared/src/schemas/index.ts`, `packages/shared/src/config/defaults.ts` |
| Live-резолвер лимитов (`resolveInstructionsLimits`), `RuntimeSettings.instructionsLimits` | `packages/core/src/storage/runtime-settings.ts` |
| Роут `GET/PUT/DELETE /api/v2/settings/instructions` (core и backend `mount-routes.ts`) | `packages/core/src/server/routes/settings-instructions.ts` |
| Проброс `maxChars` в резолвер и lazy-загрузчик | `packages/core/src/engine/context/{instructions,lazy-instructions}.ts` |
| Уведомление об обрезке (ассеты, `getInstructionsTruncatedNotice`, блок `instructions.truncated` order 14) | `packages/core/prompts/system/INSTRUCTIONS_TRUNCATED.{ru,en}.md`, `packages/core/src/engine/context/{composer,config,lazy-instructions}.ts` |
| UI «Проектные инструкции» (раздел «Управление контекстом») | `packages/ui/src/components/admin/InstructionsLimitsSettings.tsx`, `packages/ui/src/lib/api/instructionsLimits.ts` |
| Гейт | `scripts/agents-md-budget.mjs`, `scripts/agents-md-budget.json` |
| Тесты | `packages/core/src/server/routes/settings-instructions.test.ts`, `packages/core/src/engine/context/{composer,config,lazy-instructions}.test.ts`, `packages/ui/src/components/admin/InstructionsLimitsSettings.test.tsx` |

## История

- 2026-12-17 — ADR-163 создан: лимиты 60k/20k с runtime-настройкой, уведомление об обрезке и гейт `agents-md-budget` (источник — ADR-069).
