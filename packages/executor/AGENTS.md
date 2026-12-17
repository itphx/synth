## Роль и границы

In-tree **исполнитель** (worker) Synth: отдельный процесс, в котором
выполняются агентские команды. Пара — «тонкий control plane + отдельный
исполнитель» (ADR-077): control plane (core) готовит команду, исполнитель её
выполняет и возвращает результат.

- Транспорт — **HTTP/1.1 + JSON**, сервер на Hono (как весь Synth).
- Пакет даёт две вещи: **сервер исполнителя** (`createExecutorApp`/
  `startExecutorServer`) и **клиент удалённого порта**
  (`createRemoteExecutionPort`, отдельный экспорт
  `@itphx/synth-executor/client`).
- Исполнитель **не знает** ни про сессии, ни про хранилище Synth: его мир —
  корень workspace, токен доступа и набор бинарников (toolchain).
- Подключение пакета к core сделано (шаг 7b): динамический `import()` по
  `execution.mode` в core (`packages/core/src/execution/remote.ts`), fail-closed на старте
  (`packages/core/src/execution/startup.ts`), композиция в `server/app/deps.ts` и
  `packages/backend/src/app/deps.ts`.

## Упаковка и зависимости

- `@itphx/synth-shared` — обычная зависимость (типы/утилиты общего контракта).
- `@itphx/synth-core` — **`peerDependencies` + `devDependencies`**. Типы порта
  (`ExecutionPort`, `ExecRequest`, `ExecResult`, `ExecCommand`) — только
  `import type`; **точечный рантайм-импорт** — `InlineExecutionPort`
  (семантика исполнения в воркере обязана совпадать с control plane),
  `ExecutionError` (реконструкция ошибок на стороне клиента) и `egressFetch`
  (ADR-099: единый транспорт и доверие TLS/CA). Статической зависимости core
  от пакета нет — цикл core ↔ исполнитель намеренный (как core ↔ драйвер
  хранилища) и разрешён `ignoreWorkspaceCycles: true` в
  `pnpm-workspace.yaml`.
- `hono` — HTTP-фреймворк сервера (та же версия, что в core).
- Собственных HTTP-агентов/диспетчеров пакет **не создаёт** (инвариант 22):
  исходящие запросы клиента — только через `egressFetch` из core.

## Wire-протокол (версия 10)

Полная спецификация (секреты вызова, вложения MCP, фоновые процессы, PTY) — [docs/executor/protocol.md](../../docs/executor/protocol.md).

## Клиент удалённого порта

Детали (инвентарь пула, MCP-хостинг, toolchain, образы) — [docs/executor/client.md](../../docs/executor/client.md).

## Исполнитель: правила и границы

- **Containment `cwd`** — `cwd` обязан лежать внутри корня workspace
  исполнителя; проверка **fail-closed** и **symlink-aware** (по образцу
  `resolveRepoCwd`/`isInsideReal` из `packages/core/src/engine/tools/git.ts`):
  абсолютный путь вне корня, выход через `..` и симлинк наружу → отказ
  (`400`, `cwd_outside_workspace`).
- **Лимиты исполнителя — final**: потолок таймаута (`SYNTH_EXECUTOR_MAX_TIMEOUT_MS`,
  дефолт **сутки** — потолок фонового режима, PROP-141), потолок буфера
  вывода (`SYNTH_EXECUTOR_MAX_OUTPUT_BYTES`), лимит одновременных команд
  (`SYNTH_EXECUTOR_MAX_CONCURRENCY`). Запрос клиента может быть **меньше**, но не
  больше; фактические потолки исполнитель публикует в `GET /capabilities`
  (`limits: { timeoutMs, maxOutputBytes }`), control plane берёт минимум по
  ответившим адресам пула (`poolLimits()`).
- **Семантика исполнения** — команды выполняет `InlineExecutionPort` из core:
  тот же бинарь, та же оболочка из запроса (`bash -c` для встроенных шелл-вызовов),
  те же поля ошибки. Свою реализацию `execFile`
  в пакете не пишем — иначе remote и inline разойдутся по текстам, которые
  видит модель.
- **Токен не утекает**: bearer-токен читается из env один раз при старте и
  **удаляется из `process.env`** (`scrubExecutorToken`) — иначе он попал бы в
  окружение дочерних процессов и в текст команды. В логах токен не пишется.
- Сравнение токена — **timing-safe** (`timingSafeEqual` по SHA-256).

## Метрики исполнителя (ADR-077 шаг 7d; ADR-094)

Детали — [docs/executor/metrics.md](../../docs/executor/metrics.md).

## Env-конфигурация

Детали — [docs/executor/env.md](../../docs/executor/env.md).

## Тесты и сборка

Детали — [docs/executor/tests.md](../../docs/executor/tests.md).

## Чего не делать

- Не писать свою реализацию `execFile` — семантика исполнения принадлежит
  core (`InlineExecutionPort`).
- Не создавать собственные HTTP-агенты/диспетчеры и не обходить `egressFetch`
  (ADR-099, инвариант 22).
- Не выводить токен в логи/ответы и не оставлять его в `process.env` после
  старта.
- Не ослаблять containment (`cwd` вне workspace → отказ) и не делать его
  fail-open.
- Не дублировать контрактный suite порта в пакете — он живёт в core
  (`packages/core/src/execution/contract/`).
- Не заводить свой словарь базовых возможностей: он живёт в core
  (`EXECUTION_BASE_CAPABILITIES`) и подтягивается динамическим `import()` —
  иначе control plane и исполнитель разойдутся по составу пула.
- Не отвечать на `probe` локальной пробой в обход инвентаря пула: клиент
  спрашивает `/capabilities`, а не «здесь есть программа» (ADR-077 шаг A).
- Не дублировать логику containment'а в фоновом сервисе: используется **тот
  же** `resolveContainedCwd`, что и у `ExecService`.
- Не проверять `requires` в фоновом запуске: проверка бинарных требований —
  на слое тула (как в портовом контракте `spawnBackground`).
- Не убивать процесс при достижении лимита журнала: только `truncated` и
  прекращение записи в поток.
