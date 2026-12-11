# PROP-067: «Впитывание» организационных гайдлайнов → дефолты инстанса

> **Статус:** 🧩 Предложение (vision) — «Впитывание» организационных гайдлайнов → дефолты инстанса: ingestion, scope, версионирование/аудит
> **Дата:** 2026-09-16
> **Источник:** перенесено из `AD-DRAFTS.md` (D22, «Впитывание организационных гайдлайнов → дефолты
> инстанса»; идея пользователя 2026-09-16).
> **Связано:** [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md),
> [PROP-068](./prop-068-skills-agents-registry.md),
> [ADR-069](./adr-069-project-instructions-agents-md.md),
> [ADR-023](./adr-023-configuration.md), [ADR-029](./adr-029-granular-permissions.md),
> [ADR-159](./adr-159-docs-gates.md) (закрыл PROP-066), [ADR-122](./adr-122-memory-product.md).

**Решение:** механизм **импорта существующих в организации гайдлайнов** (документы, репозитории
правил, code style, security policy) и применения их как **дефолтных на уровне инстанса** — так,
чтобы они действовали во **всех проектах и сессиях** (в отличие от проект-локальных `AGENTS.md`).
С **версионированием**, **scope** (`instance / org / team / project`) и **аудитом изменений**.

## Контекст

В организациях уже есть правила: Confluence-страницы, репозиторий `code-style`, security policy,
гайдлайны ревью. Сейчас Synth видит только то, что лежит в конкретном проекте, и каждая новая
сессия не знает общих правил компании.

Идея: один раз «впитать» (ingest) организационные источники и превратить их в **дефолты инстанса**,
которые наследуются всеми проектами и сессиями и переопределяются проектом при необходимости.

### Что уже есть

- **Контекст-файлы** — `packages/core/src/engine/context/config.ts`: категории `user | role | system`
  (`CATEGORY_DIRS: { user: 'user', role: 'roles', system: 'system' }`), `userPromptsDir` —
  `{dataDir}/user`, `userRolesDir` — `{dataDir}/roles`; instance-файлы `_enabledFiles =
  ['SOUL.md', 'COMPANY.md', 'ABOUT.md']` (`config.ts:64`), проектный `info.md` (`builder.ts`).
- **Проектные инструкции** — [ADR-069](./adr-069-project-instructions-agents-md.md): discovery/merge
  `AGENTS.md`, `/init`, threat-scan, `GET /api/v2/context/instructions`,
  `context.instructions_loaded`, скилл `synth-agents-md`. **Реализовано (Ф1–Ф3).**
- **Механизм скиллов** — [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md) (доставка инструкций,
  scope system/project/session, `skill-scope.ts`).
- **Реестр/каталог** — [PROP-068](./prop-068-skills-agents-registry.md) (trust/guard/установка) — в коде нет.
- **Конфигурация** — [ADR-023](./adr-023-configuration.md) — где хранить дефолты.
- **Permissions** — [ADR-029](./adr-029-granular-permissions.md) — гейтинг применения и правки.

### Чего нет

- **Ingestion** организационных гайдлайнов — нет.
- **Каталога гайдлайнов** с приоритетами/наследованием scope — нет.
- **Версионирования/аудита** изменений правил — нет.
- Применения правил **по умолчанию** ко всем проектам — нет.

## Детали

### 1. Ingestion

Разбор источников → нормализованные правила:
- документы (Confluence/файлы/URL),
- репозитории правил (git),
- code style / security policy.

Для «впитывания» больших текстов — опора на память/индексы
([ADR-122](./adr-122-memory-product.md), RAG). Результат — структурированные правила, а не «свалить
весь документ в промпт».

### 2. Каталог гайдлайнов и scope

Иерархия `instance / org / team / project` с приоритетом (конкретнее — выше):
`project` переопределяет `team`, `team` — `org`, `org` — `instance`. Каталог — источник,
версия, владелец, область применения.

Согласовать с точками вставки контекста ([ADR-070](./adr-070-system-prompt-composer.md)) и с
проектными инструкциями [ADR-069](./adr-069-project-instructions-agents-md.md) — не дублировать,
наследовать.

### 3. Дефолты инстанса

Правила применяются ко всем новым (и, по политике, существующим) проектам/сессиям. Формат доставки:
скилл ([ADR-126](./adr-126-input-surface-commands-mentions-snippets.md)), контекст-файл категории `user/system`
(`config.ts`), либо секция конфига ([ADR-023](./adr-023-configuration.md)).

### 4. Версионирование и аудит

Каждое изменение набора правил — версия + кто/когда/что. Смыкается с аудитом
([ADR-036](./adr-036-llm-gateway.md)) и реестром [PROP-068](./prop-068-skills-agents-registry.md) (провенанс).

### 5. Гейтинг

Какие правила включать, кто ADMIN и как подтверждает — через permissions
([ADR-029](./adr-029-granular-permissions.md)). Конфликт с project-правилами решается приоритетом
scope (см. п. 2).

### 6. Обновление при изменении источника

При изменении источника (документ/репозиторий) — пересинхронизация (вручную/по расписанию,
[D-шедулер](./adr-051-scheduler-pipelines.md)) с диффом и подтверждением.

## Статус реализации в коде

**Не реализовано (в объёме AD).** Проверено по репозиторию (`packages/**`, без `dist/`/`node_modules/`):

- Контекст-файлы и категории есть: `packages/core/src/engine/context/config.ts` (`CATEGORY_DIRS`,
  `userPromptsDir` `{dataDir}/user`, `userRolesDir` `{dataDir}/roles`, `_enabledFiles =
  ['SOUL.md','COMPANY.md','ABOUT.md']`), `builder.ts` (проектный `info.md`).
- Проектные инструкции реализованы: `engine/context/instructions.ts`,
  `engine/context/lazy-instructions.ts`, секция `instructions` в
  `packages/shared/src/config/types.ts`, `GET /api/v2/context/instructions`, событие
  `context.instructions_loaded`, скилл `synth-agents-md` ([ADR-069](./adr-069-project-instructions-agents-md.md)).
- Механизм скиллов/scope есть ([ADR-126](./adr-126-input-surface-commands-mentions-snippets.md),
  `server/routes/skill-scope.ts`).
- **Ingestion организационных гайдлайнов, каталог гайдлайнов, версионирование/аудит правил,
  применение как instance-дефолтов — отсутствуют.**

## Открытые вопросы

- Источники: Confluence / Git / файлы / URL? Форматы?
- Кто ADMIN и как подтверждает «впитывание»?
- Конфликты с project-правилами ([ADR-069](./adr-069-project-instructions-agents-md.md)) — приоритет и
  разрешение?
- Как обновлять при изменении источника (пул/вебхук/расписание)?
- Где хранить правила: контекст-файлы, скиллы или секция конфига?
- Как «впитывание» соотносится с памятью/RAG ([ADR-122](./adr-122-memory-product.md)) — правила как
  индексируемый корпус?
- Приватность/утечки в гибриде ([PROP-080](./prop-080-managed-hybrid-modes.md)/[PROP-081](./prop-081-hybrid-policy-leak-protection.md))?

## Связи

- [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md) «Скиллы и slash-команды» — механизм доставки правил.
- [PROP-068](./prop-068-skills-agents-registry.md) «Реестр и каталог» — trust/guard/провенанс для
  установки наборов правил.
- [ADR-069](./adr-069-project-instructions-agents-md.md) «Проектные инструкции (AGENTS.md)» — проектный
  уровень; instance-дефолты наследуются и переопределяются.
- [ADR-023](./adr-023-configuration.md) «Конфигурация» — хранение дефолтов.
- [ADR-029](./adr-029-granular-permissions.md) «Гранулярные permissions» — гейтинг правки/применения.
- [ADR-159](./adr-159-docs-gates.md) «Документация проверяется гейтами» (закрыл PROP-066) — частный случай
  орг-гайдлайнов (стандарт доков).
- [ADR-122](./adr-122-memory-product.md) «Память Synth» — ingestion/индексация источников.
- [ADR-070](./adr-070-system-prompt-composer.md) «SystemPromptComposer» — точка вставки правил в промпт.
- [ADR-036](./adr-036-llm-gateway.md) «LLM Gateway» — аудит изменений.
- [ADR-051](./adr-051-scheduler-pipelines.md) «Шедулер и пайплайны» — пересинхронизация источников.
