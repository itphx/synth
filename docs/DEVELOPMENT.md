# Разработка Synth

> 🌐 [English](./en/DEVELOPMENT.md) · **Русский**

## Требования

- **Node.js** >= 22
- **pnpm** >= 11 (CI ставит `pnpm@latest`; цикл workspace-пакетов
  `core ↔ @itphx/synth-storage-postgres` **намеренный** и разрешён
  `ignoreWorkspaceCycles: true` в `pnpm-workspace.yaml` — иначе pnpm ≥12 роняет
  рекурсивные `pnpm typecheck`/`lint`/`test` с `ERR_PNPM_TASK_CYCLE`)

`packageManager` в корневом `package.json` закрепляет локальную версию pnpm
(`pnpm@12.14.0`); при включённом corepack он берёт именно её (`corepack enable`).

## Быстрый старт

```bash
# Установка зависимостей
pnpm install

# Проверка типов
pnpm typecheck

# Запуск тестов
pnpm test

# Сборка всех пакетов
pnpm build

# Линтинг
pnpm lint

# Гейт слоёв зависимостей между пакетами (`@itphx/*` — только разрешённые слои)
pnpm layers

# Ратчет на размер файлов (god-объекты, ADR-095): рост выше потолка валит гейт
# Потолки — `scripts/size-budget.json`; снижение закрепляется правкой файла (видно в диффе)
pnpm size
```

## dev.sh

Универсальный скрипт для разработки — `synth/scripts/dev.sh`:

```bash
./scripts/dev.sh            # backend (:5000) + UI (:5002)
./scripts/dev.sh backend    # только бэкенд
./scripts/dev.sh ui         # только UI
./scripts/dev.sh core       # synth-core standalone (:4300)
./scripts/dev.sh all        # backend + UI + core
```

Логи пишутся в `tmp/backend.log`, `tmp/ui.log`, `tmp/core.log` (внутри `synth/`). При перезапуске очищаются. При Ctrl+C выводятся пути к логам.

### Сборка зависимостей перед стартом

Backend резолвит `@itphx/synth-shared`, `@itphx/synth-core` и
`@itphx/synth-storage-postgres` из их `dist`, а не из `src`. Поэтому `dev.sh`
перед стартом backend пересобирает **всю цепочку** (`shared → core →
storage-postgres`): иначе правка в `src` не попадает в рантайм, а устаревший
`dist` даёт падение на старте — например
`settingsStore.getRecovery is not a function` (новый метод порта настроек есть в
`src`/тестах, но отсутствует в собранном драйвере БД). Сборка инкрементальная,
на типичном прогоне занимает секунды.

Если UI показывает белый экран или `(0, X.cpus) is not a function` в чанке
`SecretsList-*.js` — это **устаревший бандл из кэша Service Worker** (PWA):
перезагрузите вкладку с обновлением SW (кнопка обновления в промпте PWA) или
очистите данные сайта. Код-фикс (импорт рантайм-значений из подпути
`@itphx/synth-shared/types`, а не из барреля, который тянет `os.cpus`) уже в
репозитории.

### Переменные окружения dev.sh

- `NODE_ENV=development` — выставляется принудительно, унаследованное значение игнорируется.
  С `NODE_ENV=production` из вызывающего shell Vite считает конфиг production и
  `@vitejs/plugin-react` не вставляет Fast Refresh preamble, а OXC всё равно инжектит
  `$RefreshReg$` в модули → UI падает с `ReferenceError: $RefreshReg$ is not defined`
  (белый экран при живом backend)
- `SYNTH_AUTH_DEBUG=true` — режим отладки с тестовыми пользователями
- `SYNTH_DATA_DIR=${SYNTH_DATA_DIR:-<repo>/../data}` — каталог данных вне репозитория; значение по умолчанию — соседний с монорепо каталог `data/`, переопределяется переменной окружения
- `SYNTH_LOG_DIR=$ROOT/tmp` — каталог логов (эндпоинт `/api/v2/logs`)
- `SYNTH_PORT=5000`, `SYNTH_CORE_PORT=4300`, `VITE_PORT=5002`
- `SYNTH_HOST=0.0.0.0` — хост для всех сервисов

### Режим отладки auth

`dev.sh` автоматически включает `SYNTH_AUTH_DEBUG=true`.  
Форма входа показывает селектор пользователя с тестовыми ключами:

| Пользователь | Ключ | Роль |
|-------------|------|------|
| admin | `admin-key-123` | ADMIN |
| developer | `user-key-456` | USER |
| lead | `lead-key-789` | LEAD |
| auditor | `auditor-key-012` | AUDITOR |

Ключи переопределяются через: `SYNTH_TEST_ADMIN_KEY`, `SYNTH_TEST_USER_KEY`, `SYNTH_TEST_LEAD_KEY`, `SYNTH_TEST_AUDITOR_KEY`.

## Dev на PostgreSQL (backend хранения `postgres`)

Для отладки на БД в dev поднят контейнер PostgreSQL, а dev-конфиг переключает backend
хранения. Полный runbook переноса данных (бэкап → dry-run → apply → сверка → откат) —
[MAINTENANCE.md](./MAINTENANCE.md) §«Перенос данных между backend'ами»; параметры и
`storage.degradedMode` — [CONFIGURATION.md](./CONFIGURATION.md) §«PostgreSQL».

### Контейнер

- Имя — `synth-postgres-dev` (образ `postgres:17-alpine`, `RestartPolicy=unless-stopped`,
  volume `synth-pg-dev-data`, публикация `127.0.0.1:5432`).

```bash
docker ps --filter name=synth-postgres-dev                 # статус (должен быть Up … (healthy))
docker start synth-postgres-dev                            # если остановлен
docker logs --tail 50 synth-postgres-dev                   # логи БД
docker inspect synth-postgres-dev \
  --format 'RestartPolicy={{.HostConfig.RestartPolicy.Name}} Volumes={{range .Mounts}}{{.Name}} {{end}}'
```

### Креды и пароль

- **Учётные данные контейнера** (создание роли/базы) — `secrets/postgres-dev.env`
  (`POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB`), файл вне git; пароль в документации
  не приводится — берите значение из файла (`set -a; . secrets/postgres-dev.env; set +a`).
- **Пароль для рантайма Synth** — файл `{dataDir}/secrets/postgres-password` (режим `600`),
  приоритетнее — env `SYNTH_POSTGRES_PASSWORD` (см. `resolvePostgresPassword`). Значение файла
  не печатать и не коммитить.

### Переключение конфига

`dev.sh` подхватывает `packages/backend/config.yaml` как `SYNTH_CONFIG` (если файл существует),
поэтому backend-режим включается секцией в этом файле (**untracked/gitignored** — правка
допустима, пароль в конфиге не хранится):

```yaml
storage:
  backend: postgres
  postgres: { host: 127.0.0.1, port: 5432, database: synth, user: synth }
```

В dev закреплён `storage.degradedMode: halt` — при недоступности БД сервис не стартует (fail-closed), тихого перехода на файловый фоллбек нет: иначе файловое состояние и БД разъедутся (риск раздвоения данных).

### Запуск и перезапуск

Сервис останавливать целиком (процессная группа `dev.sh`) — иначе параллельная запись в файлы
разъедется с БД:

```bash
# Остановить dev (PGID текущего dev.sh; порты 5000/4300/5002 должны освободиться).
kill -TERM -<pgid>          # pgid — группа процесса dev.sh
# Затем — обычный запуск.
./scripts/dev.sh            # backend (:5000) + UI (:5002)
```

### Возврат на файловый backend

Уберите секцию `storage` из `packages/backend/config.yaml` → перезапустите dev. Данные в
`{dataDir}` (по умолчанию `<repo>/../data`) при переносе **не** удаляются, поэтому файловое
состояние остаётся рабочим; при необходимости перенесите изменения из БД обратно в свежий
каталог (`--to file --target-data-dir <пустой каталог>`, см. [MAINTENANCE.md](./MAINTENANCE.md)).

### Где лежат бэкап и файловые данные

- Файловые данные — `../data` (dev): `sessions/`, `projects/`, `settings.json`, `secrets/`,
  `backups/` и т.д.
- Бэкап файлового периметра перед переносом — `../data/backups/synth-backup-<version>-<stamp>.tar.gz`
  (`synth backup --out <dataDir>/backups --data-dir <dataDir>`); файловые данные не удаляйте —
  это второй уровень отката.

### Известные грабли (dev)

- **Не выставляйте `SYNTH_STORAGE_BACKEND` при вызове `synth storage migrate`.** Источник
  резолвится из конфига/env, цель задаётся флагом `--to`; при совпадении команда откажет
  («источник и цель совпадают»). Параметры БД-цели задавайте через `SYNTH_POSTGRES_*`, а не через
  `config.storage.postgres`, пока перенос не завершён.
- **`synth doctor` в режиме `postgres`** может печатать предупреждения прогрева портов
  (`прогрев порта '…' не удался: пул недоступен`) при общем `ok: true` и `db-connection: ok` —
  на работоспособность не влияет (ожидаемое поведение).
- **Числа сессий могут не совпадать:** `GET /api/v2/sessions` по умолчанию исключает архивные
  сессии (`archivedAt`/`expiresAt`), поэтому в примере прогона API отдаёт 296 при 297 строках в БД.
  Сверяйтесь со счётчиком в БД (`select count(*) from sessions`), а не только с API.
- **`storage.degradedMode` по умолчанию `fallback-file`** — при недоступной БД сервис молча
  поднимется на файловом фоллбеке (`{dataDir}/fallback`) и данные разъедутся. Для БД-режима
  рассмотрите `storage.degradedMode: halt` (см. [MAINTENANCE.md](./MAINTENANCE.md) §«Деградированный
  режим»).

### Прогон контрактных тестов против живой БД

Контрактный suite слоя хранения (`packages/core/src/storage/contract/*`) и PG-интеграция
(`packages/storage-postgres/src/postgres.integration.test.ts`) включаются только при заданном
`SYNTH_TEST_POSTGRES_DSN` — без него они пропускаются (`skipped`), и правка порта проверяется
только типом/моком. Порядок:

```bash
# 1. Куда именно опубликован контейнер: при занятом 5432 compose публикует на другом
#    адресе (`SYNTH_POSTGRES_PUBLISH`), и DSN на 127.0.0.1:5432 уйдёт в ЧУЖОЙ сервер.
docker port synth-postgres

# 2. Отдельная база под тесты — dev-базу не трогать (тесты создают/удаляют схемы).
docker exec synth-postgres psql -U synth -d postgres -c 'CREATE DATABASE synth_contract_test'

# 3. DSN: пароль берётся из секрета контейнера/файла и в документацию не попадает.
PW=$(docker exec synth-postgres sh -c 'cat /run/secrets/postgres_password' | tr -d '\r\n')
export SYNTH_TEST_POSTGRES_DSN="postgres://synth:${PW}@127.0.0.2:5432/synth_contract_test"

cd packages/storage-postgres && npx vitest run
# интеграционный файл — ПОСЛЕДОВАТЕЛЬНО: схемные миграции создают расширения
# (`CREATE EXTENSION`), а они глобальны для базы — параллельные схемы ловят
# `duplicate key value violates unique constraint "pg_extension_name_index"`.
npx vitest run src/postgres.integration.test.ts --no-file-parallelism
```

Признак «DSN ушёл не туда» — `password authentication failed` при рабочем `psql` внутри
контейнера: адрес публикации отличается от `127.0.0.1`.

## standalone.sh

Запуск Synth «как у конечного пользователя» — `synth/scripts/standalone.sh`:
собирает npm-пакеты монорепо (`shared → core → ui → synth`), упаковывает их
(`pnpm pack`), устанавливает в изолированный prefix (`npm install` четырёх `.tgz`)
и запускает `synth serve` из установленного `node_modules/.bin/synth`. По умолчанию
`serve` стартует с изолированным локальным home (ADR-079):
`--home ~/.local/share/synth-standalone`, родительское `SYNTH_*`-окружение очищается. Все
локальные пути резолвятся от home: dataDir `<home>/data`, config `<home>/config.yaml`,
profiles `<home>/profiles.json`, credentials `<home>/credentials.json` — поэтому
standalone **не** подхватывает `lastProfile` из общего `~/.config/synth/profiles.json`.
host `127.0.0.1`, порт 4400 (передаётся явно `--port`), API-ключ авто-генерируется и
сохраняется в `<home>/data/secrets/api-key`. Флаги `--port/--host/--home/--data-dir/--api-key`
остаются **явными переопределениями** (`--data-dir` приоритетнее `--home`).
`hybrid.sh` по умолчанию использует `4300`, поэтому standalone (`4400`) и hybrid (`4300`)
можно поднять одновременно (разные порты и home).
Нужен для ручной и автоматической проверки
standalone-UI (в т.ч. диалога выбора рабочего каталога, ADR-075), где managed
показывает read-only, а standalone — политику `confirm`.

```bash
./scripts/standalone.sh                 # собрать, установить, запустить (foreground)
./scripts/standalone.sh --no-build      # быстрый перезапуск на собранных пакетах
./scripts/standalone.sh --check         # полный smoke и выход (CI/автотест)
./scripts/standalone.sh --clean --data-dir tmp/standalone/data --port 4310
```

Опции:

| Опция | Назначение |
|---|---|
| `--port <port>` | явное переопределение порта (default: `4400`; `hybrid.sh` — `4300`) |
| `--host <host>` | явное переопределение адреса прослушивания (default: `127.0.0.1`) |
| `--home <path>` | ADR-079: локальный home-каталог (default: `~/.local/share/synth-standalone`); config/data/profiles/credentials резолвятся от него |
| `--data-dir <path>` | явное переопределение каталога данных (приоритетнее `--home`) |
| `--api-key <key>` | явный API-ключ local auth (по умолчанию — авто-генерация в `{dataDir}/secrets/api-key`; печатается в сводке) |
| `--prefix <path>` | каталог установки пакетов (default: `tmp/standalone/install`) |
| `--no-build` | не пересобирать пакеты (использовать уже собранные `dist`) |
| `--rebuild-packs` | принудительно пересобрать tarball'ы |
| `--check` | прогнать smoke-проверки и завершиться (код выхода 0/1) |
| `--keep-data` / `--clean` | не очищать / очистить `--data-dir` (default — `--keep-data`); `--clean` допустим **только** с явным `--data-dir` (иначе можно снести `~/.local/share/synth`) |

Эффективные dataDir/ключ/host/port скрипт определяет из вывода сервера (строки
`данные:`, `API-ключ:`, `Откройте http://`) — при явных опциях они совпадают с
заданными.

Логи: `tmp/standalone-build.log` — сборка/упаковка/установка, `tmp/standalone.log` — вывод standalone-сервера.

`--check` выполняет smoke: `/health` → 200, `POST /projects` → 201 с созданием каталога workspace,
`GET /fs/workspace-root` → 200, `GET /settings/workspace-policy` → 200 с `outsideRoot=confirm` (standalone),
затем завершает сервер.

**Отличия.** `dev.sh` запускает backend+UI (и core) **из исходников** на фиксированных портах с
debug-auth; `standalone.sh` ставит **собранные npm-пакеты** в изолированный prefix и запускает
`synth serve` (один API-ключ, FileStore в dataDir) на дефолтах npm-пакета — ближе к конечному
развёртыванию.
`hybrid.sh` (`./scripts/hybrid.sh`) поднимает локальный core с подключением к удалённому backend
(гибридный режим) — см. [HYBRID.md](./HYBRID.md). Опция `--home <path>` (ADR-079) изолирует
config/data/profiles/credentials; без неё сохраняется текущее поведение (`~/.local/share/synth`).

> Tarball'ы собираются через `pnpm pack` (не `npm pack`): только pnpm резолвит `workspace:*`
> в реальную версию, иначе `npm install` не может разрешить локальные пакеты.

## Ручной запуск

Основной путь — через тонкую CLI-обёртку `@itphx/synth` (UI резолвится из `@itphx/synth-ui` автоматически):

```bash
# Сборка + запуск standalone-сервера
pnpm --filter @itphx/synth build
node packages/synth/dist/cli.js serve --api-key "dev-key"

# CLI-чат через обёртку
node packages/synth/dist/cli.js chat "привет"
node packages/synth/dist/cli.js config provider list
```

Запуск отдельных компонентов:

```bash
# synth-backend
pnpm --filter @itphx/synth-backend dev

# synth-ui
pnpm --filter @itphx/synth-ui dev

# synth-core (standalone, CLI ядра)
pnpm --filter @itphx/synth-core build
node packages/core/dist/main.js serve --api-key "dev-key"
node packages/core/dist/main.js chat "привет"
node packages/core/dist/main.js config
```

Дефолты `synth serve`: host `127.0.0.1` (учитывается `SYNTH_HOST`), порт `core.port`
(4300, `SYNTH_CORE_PORT`), dataDir `~/.local/share/synth` (user-режим), config
`~/.config/synth/config.yaml`. Если `--api-key`/`SYNTH_API_KEY`/`core.apiKey` не
заданы, генерируется устойчивый локальный ключ (32 hex), сохраняется в
`{dataDir}/secrets/api-key` (файл `0600`, каталог `0700`) и печатается при старте
полностью вместе с путём к файлу.

## Локальные сценарии: all-in-one и split (docker compose)

`docker-compose.yml` содержит четыре сценария. Кроме прежнего standalone (`synth`) и профилей `ollama`/`postgres` добавлены два (ADR-077/PROP-082):

| Профиль | Состав | Режим исполнения |
|---|---|---|
| `all-in-one` | `synth-backend` (flavor `core` — control plane + toolchain), `synth-ui`, `postgres` | `inline` (дефолт) — команды идут в процесс control plane |
| `split` | `synth-backend-split` (slim — только control plane), `synth-executor` (worker с toolchain'ом), `synth-ui`, `postgres`, общий том workspace | `remote` — команды уходят исполнителю по HTTP |

```bash
# all-in-one: одна нода, toolchain внутри control plane
docker compose --profile all-in-one up -d --build

# split: control plane без toolchain'а + отдельный исполнитель
docker compose --profile split up -d --build
```

Подготовка `.env` (обязателен `SYNTH_API_KEY`):

```bash
printf 'SYNTH_API_KEY=dev-key-123\n' > .env
```

Для split-профиля дополнительно нужен **токен доверия**: control plane читает его
**из файла** (инвариант 13 — значение токена не хранится в конфиге), исполнитель
получает то же значение в env. Сгенерировать оба значения одной командой:

```bash
TOKEN=$(openssl rand -base64 32)
printf '%s' "$TOKEN" > .executor-token     # файл монтируется в /etc/synth/executor/token
echo "SYNTH_EXECUTOR_TOKEN=$TOKEN" >> .env # то же значение — исполнителю
```

`.executor-token` добавлен в `.gitignore`. Если файл не создан, Docker создаст на
его месте каталог, и control plane упадёт с fail-closed (см.
[Диагностика](./TROUBLESHOOTING.md)).

Проверка split-режима:

```bash
# исполнитель жив?
docker compose --profile split exec synth-executor wget -qO- http://127.0.0.1:5100/health
# состав toolchain'а исполнителя (нужен bearer-токен)
docker compose --profile split exec synth-executor wget -qO- \
  --header="Authorization: Bearer $SYNTH_EXECUTOR_TOKEN" http://127.0.0.1:5100/capabilities
```

Важно: путь workspace у control plane и исполнителя должен **совпадать**
(`/var/synth/data/workspaces` в обоих контейнерах) — иначе containment исполнителя
отклонит `cwd` (`EWORKSPACE`).

**non-root (ADR-137).** Все runtime-образы работают от **uid 1000** (`USER 1000` в
`docker/Dockerfile`, `docker/Dockerfile.backend`, `docker/Dockerfile.executor`,
`docker/Dockerfile.provisioner`), UI — `nginxinc/nginx-unprivileged:alpine` (**uid 101**).
В compose uid зафиксирован полем `user: "1000:1000"` у `synth`, `synth-backend`,
`synth-backend-split`, `synth-executor`; UI `user:` не задаёт (образ сам non-root). Каталог
данных и `HOME` (`/home/synth`) в образе принадлежат `1000:1000`, поэтому **новый** named
volume сразу доступен на запись (Docker копирует ownership из образа при создании тома).
Уже существующий том от root-образа нужно один раз перевести — `chown -R 1000:1000`
(процедура, проверка и откат: [MAINTENANCE.md](./MAINTENANCE.md) §«Переход на non-root
(ADR-137)»). UI-контейнер слушает **8080** внутри (unprivileged nginx не может слушать
порт < 1024); наружу публикуется `SYNTH_UI_PUBLISH` (по умолчанию `127.0.0.1:5002`), в чарте
Service — `port/targetPort: 8080`.

**Базовые образы запинены digest-ом** (`FROM <образ>:<тег>@sha256:…` в `docker/Dockerfile*`, гейт `scripts/image-pin-check.mjs`); обновление — `docker manifest inspect <image>` + правка `FROM`.

## Сквозной тест control plane ↔ исполнитель

`scripts/e2e-executor.sh` — **не мок**: настоящие процессы в контейнерах, обмен по
HTTP, команды исполняет реальный `sh`. Проверяется:

1. control plane поднимается в remote-режиме (`SYNTH_EXECUTION_MODE=remote`);
2. команда, отправленная портом исполнения control plane, выполняется **в
   исполнителе** (доказывается hostname'ом контейнера и env-маркером, которые есть
   только у исполнителя);
3. **fail-closed:** при остановленном исполнителе команда не выполняется нигде —
   вызов падает с `EUNREACHABLE`, а локальный маркер в control plane не появляется;
4. протокол: без корректного `Authorization` исполнитель отвечает `401`;
5. `/capabilities` отдаёт состав toolchain'а исполнителя.

```bash
# собрать образы и прогнать (docker-демон обязателен)
./scripts/e2e-executor.sh

# только прогон, образы уже собраны
./scripts/e2e-executor.sh --no-build --backend-image synth-backend:e2e-local \
    --executor-image synth-executor:e2e-local

# оставить контейнеры для разбора
./scripts/e2e-executor.sh --keep --verbose
```

Скрипт печатает по каждой проверке `✓`/`✗` и возвращает ненулевой код, если что-то
не сошлось.

## Структура проекта

```
synth/
├── packages/
│   ├── shared/   → @itphx/synth-shared    # Типы, Zod-схемы, протоколы, конфигурация
│   ├── core/     → @itphx/synth-core      # Движок, CLI, HTTP API v2, MCP, FileStore
│   ├── executor/ → @itphx/synth-executor  # Исполнитель агентских команд (ADR-077; контур — ADR-135)
│   ├── storage-postgres/ → @itphx/synth-storage-postgres  # Опциональный БД-драйвер слоя хранения (ADR-097)
│   ├── backend/  → @itphx/synth-backend   # Hono API Hub: OIDC, RBAC, LLM Proxy
│   ├── ui/       → @itphx/synth-ui        # React 19 SPA + админка (Vite)
│   ├── sdk/      → @itphx/synth-sdk       # Типизированный клиент публичного API (ADR-052)
│   ├── plugin-memory/ → @itphx/synth-plugin-memory  # Приватный плагин памяти (ADR-107/122)
│   ├── provisioner/ → @itphx/synth-provisioner  # Приватный provisioner пулов исполнения (ADR-135)
│   └── synth/    → @itphx/synth           # Тонкая CLI-обёртка (bin: synth), не бандлит core
├── scripts/
│   ├── dev.sh                  # Скрипт разработки
│   ├── build.sh                # Полная сборка
│   ├── standalone.sh           # Standalone из собранных npm-пакетов
│   ├── hybrid.sh               # Локальный core + удалённый backend (гибрид)
│   ├── publish.sh              # Публикация в npm
│   ├── publish-packages.sh     # Идемпотентная публикация 8 пакетов (release)
│   ├── version-bump.sh         # Bump версии
│   ├── changelog.sh            # Генерация CHANGELOG (для CI release)
│   ├── wait-npm-version.sh     # Ожидание доступности версии в npm (release)
│   ├── docker-cleanup.mjs      # Очистка Docker-тегов перед публикацией
│   └── micro-benchmark.mjs     # Бенчмарк микро-слоя (ADR-035)
└── tmp/                        # Логи (не коммитить)
```

## Стандарты кода

- **Язык:** TypeScript (strict mode)
- **Линтер:** ESLint — `pnpm lint`
- **Форматтер:** Prettier (конфиг `.prettierrc`; отдельного скрипта `pnpm format` нет)
- **Сборка:** tsup / TypeScript — `pnpm build`
- **Тесты:** Vitest — `pnpm test`

Документация ведётся на русском языке.
