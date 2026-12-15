# Публикация и релиз

> 🌐 [English](./en/PUBLISHING.md) · **Русский**

Руководство для разработчика/поддержки: как собирать, публиковать и выпускать релизы Synth. Все команды выполняются из корня монорепозитория (`synth/`).

## Порядок публикации пакетов

Публикуются **все 8 пакетов** в строгом порядке зависимостей:

```
shared → core → executor → storage-postgres → ui → backend → sdk → synth
```

Порядок задан иерархией зависимостей: `@itphx/synth-shared` — фундамент, `@itphx/synth-core` импортирует shared, `@itphx/synth-executor` — исполнитель агентских команд (`dependencies`: `@itphx/synth-shared`, `peerDependencies`: `@itphx/synth-core`, ADR-077), `@itphx/synth-storage-postgres` — опциональный драйвер слоя хранения (`peerDependencies: @itphx/synth-core`, `pg` — `optionalDependencies`, ADR-097), `@itphx/synth-backend`/`@itphx/synth-ui` импортируют core, `@itphx/synth-sdk` — тонкий клиент публичного API над shared (ADR-052), `@itphx/synth` — тонкая обёртка над core/ui/shared (ADR-038).

## Плагин памяти (`@itphx/synth-plugin-memory`, ADR-161)

Ещё один публикуемый пакет — плагин памяти `@itphx/synth-plugin-memory` (`synth-memory`,
`packages/plugin-memory/`). Он **вне** восьмёрки и живёт на **независимой** semver-версии:
`scripts/version-bump.sh` её не трогает, порядок зависимостей восьмёрки к нему не относится.

- **Версия.** Источник истины — `packages/plugin-memory/package.json` и `synth.pack` (обязаны
  совпадать; гейт `scripts/plugin-host-check.mjs`, код `version_mismatch`). Поднять версию —
  `scripts/version-bump-plugin.sh <X.Y.Z>` (строго больше текущей; коммит не создаёт). Текущая
  версия — **0.2.1**, `synth.pack.host` — `">=0.14.3"`.
- **Сборка.** `pnpm --filter @itphx/synth-plugin-memory build` (или `prepack`, он же вызывается при
  `pnpm publish`); добавлена в `build:release` и в релизные джобы `.gitverse/workflows/release.yaml`
  (перед сборкой зависимых пакетов).
- **Публикация.** Отдельный идемпотентный скрипт
  `scripts/publish-plugin.sh [registry] [--tag <t>] [--dry-run] [--force] [--no-verify]`: по
  умолчанию реестр `https://git.itphx.ru/api/packages/itphx/npm/`, токен
  `GITEA_NPM_TOKEN`/`GITEA_TOKEN`/`GV_GITEA_TOKEN` (или уже настроенный npm config); версия уже в
  реестре → пропуск (`--force` — не пропускать).
- **Четыре реестра — вместе с остальными пакетами:**
  - `scripts/publish-packages.sh` (Gitea/GitVerse/GitHub; в релизе — `publish-gitea-npm` и др.
    джобы `release.yaml`): публикует плагин через `publish-plugin.sh` по его версии; при
    `VERSION_OVERRIDE` публикация плагина пропускается (его версия не зависит от версии продукта);
  - `scripts/publish-beta.sh`: бета плагина — собственный суффикс
    `<plugin-version>-beta.<ts>.<sha>`; `synth.pack` и `package.json` временно получают бета-версию;
  - `scripts/publish.sh` (npmjs/GitVerse вручную): плагин публикуется последним, по своей версии;
  - `scripts/beta-prune.sh`: ретеншн бета-версий плагина — отдельно, по его собственной нумерации
    (те же `KEEP`).
- **Образ.** `docker/Dockerfile.backend` тянет `@itphx/synth-plugin-memory@<версия из package.json>`
  из npm-реестра (`ARG PLUGIN_REGISTRY`, `ARG PLUGIN_MEMORY_VERSION`); локальный стейджинг
  (`docker/plugins/` и скрипт стейджинга) больше не используется.

## `pnpm publish` вместо `npm publish`

`npm publish` **не переписывает** `workspace:*` в зависимостях — опубликованные пакеты падают у npm-потребителей (не резолвится `workspace:*`). `pnpm publish` автоматически заменяет `workspace:*` на фактические версии workspace-пакетов, поэтому используется именно он.

Скрипты публикации используют флаг `--no-git-checks` (публикация идёт не из чистого git-дерева).

## Реестры

| Реестр | URL | Токен |
|--------|-----|-------|
| npmjs.org (**публикуется вручную**, 2FA) | `https://registry.npmjs.org` | GAT с 2FA — локально, в CI не хранится |
| GitVerse Package Registry | `https://gitverse.ru/api/packages/itphx/npm/` | `GV_TOKEN` |
| GitHub Packages | `https://npm.pkg.github.com` (scope `@itphx`) | `GH_TOKEN` (scope `write:packages`) |
| Gitea Package Registry (**основной для инстанса**) | `https://git.itphx.ru/api/packages/itphx/npm/` | `GT_TOKEN` (релизная публикация, право `package:write`); беты — `GV_GITEA_TOKEN` |

**Gitea — основной реестр инстанса.** Отсюда ставится `synth`: в `.npmrc` потребителя стоит scoped-ключ `@itphx:registry=https://git.itphx.ru/api/packages/itphx/npm/`, и `npm i -g @itphx/synth@<version>` не должен ходить в публичный npmjs. В закрытом контуре на тот же реестр можно направить и обновления — `updates.stableRegistry` (по умолчанию `https://registry.npmjs.org`, приоритет `SYNTH_UPDATES_STABLE_REGISTRY` > runtime > config). Чтение и установка токена **не требуют** — токен нужен только публикации. Релизные пакеты публикует джоба `publish-gitea-npm` (`release.yaml`), беты — `beta.yaml`.

Значения токенов хранятся в секретах репозитория (GitVerse CI) и в локальном окружении. **Никогда не указывайте значения токенов в документации, коде или коммитах.**

Проверка токена npmjs: `npm whoami --registry https://registry.npmjs.org`.

## Требования npm 2026 (важно)

С 2026 года npm ужесточил требования к публикации:

- **Старые классические токены без 2FA отозваны.** Для публикации нужен **Granular Access Token (GAT) с включённой 2FA** (права `publish` только на нужные пакеты `@itphx/*`) либо классический токен при включённой на аккаунте 2FA.
- **Токены с `bypass 2FA` не публикуют напрямую** (с января 2027 — только staged publishing с ручным 2FA-подтверждением). При создании токена НЕ выбирать «bypass 2FA» — использовать обычный GAT.
- **Токены GAT без права `unpublish`** не могут удалить опубликованную версию — вместо `npm unpublish` использовать `npm deprecate` (см. [Диагностика](TROUBLESHOOTING.md)).
- **npm v12**: `allowScripts`/`--allow-git`/`--allow-remote` выключены по умолчанию. Если при установке пакета нужны lifecycle-скрипты — `npm approve-scripts`/`--allow-scripts`.

## Бета-версии (Gitea)

Бета-канал — быстрый путь «как у пользователя»: пакеты публикуются в **Gitea Package Registry** (`git.itphx.ru`) и ставятся оттуда одной командой, без сборки из исходников. Это нужно, чтобы проверить локальный запуск и гибридный режим на той же поставке, что получают потребители, не дожидаясь релиза в npmjs.

Пошаговая процедура и диагностика — скилл `synth-beta-publish`.

Версия беты: `X.Y.Z-beta.<UTC timestamp>.<sha>[.dirty]` — prerelease-суффикс отделяет её от релизных версий; `<sha>` фиксирует коммит, `.dirty` означает, что публикация собрана из грязного рабочего дерева. Публикуется под dist-tag `beta` или `next`; **`latest` не двигается** — установка `@itphx/synth` без тега и официальный Helm-чарт по-прежнему указывают на релиз.

Публикуются **все 8 пакетов** в порядке релиза (`shared → core → executor → storage-postgres → ui → backend → sdk → synth`).

**Чтение реестра — без токена.** Проверка обновлений и установка из Gitea не требуют
аутентификации: `synth update --check --channel beta` читает dist-tag `beta` публичным GET
метаданных пакета, а `npm i -g @itphx/synth@beta --@itphx:registry=https://git.itphx.ru/api/packages/itphx/npm/`
работает без `.npmrc`-токена. Реестр задаётся **scoped-ключом** `--@itphx:registry`, а не `--registry`:
иначе npm тянет из зеркала и публичные зависимости (`hono`, `commander`…) и падает с 404.
Токен `GITEA_NPM_TOKEN` с правом `package:write` нужен **только
публикации** (`publish-beta.sh`/CI). Закрытый контур, где реестр требует read-токен, — исключение:
тогда токен задаётся в `.npmrc` как условие установки пакета, а не как условие проверки версии.

### Локальная публикация

```bash
# токен с правом package:write в пространстве itphx
GITEA_NPM_TOKEN=… ./scripts/publish-beta.sh --base 0.13.4
```

База `--base X.Y.Z` задаёт версию, от которой считается следующий patch; без неё скрипт берёт текущую версию `packages/synth/package.json`.

| Флаг | Что делает |
|---|---|
| `--tag beta\|next` | dist-tag публикации (по умолчанию `beta`) |
| `--base X.Y.Z` | база версии (пусто — следующий patch) |
| `--no-smoke` | не проверять установку из реестра (быстрее) |
| `--dry-run` | показать версию и план, ничего не собирать и не публиковать |
| `--no-build` | не пересобирать пакеты (использовать готовые `dist/`) |

Скрипт пишет вычисленную версию в `tmp/beta-publish/version.txt`.

### Публикация из CI

Actions → **`Beta packages`** ([workflow](../.gitverse/workflows/beta.yaml)), входы:

- `ref` — ветка или коммит (по умолчанию `master`);
- `base` — база версии `X.Y.Z` (пусто — следующий patch);
- `tag` — dist-tag `beta`/`next`;
- `smoke` — проверить установку из реестра (по умолчанию да);
- `dry_run` — показать план без сборки и публикации.

Workflow намеренно **не проходит релизные гейты** (`security-gate`, `release-notes`): бета не является релизом и не заменяет аудит. Токен `GV_GITEA_TOKEN` должен иметь `package:write`; если у него этого права нет — заводится отдельный секрет и подставляется в `env` шага публикации.

### Установка

```ini
@itphx:registry=https://git.itphx.ru/api/packages/itphx/npm/
//git.itphx.ru/api/packages/itphx/npm/:_authToken=${GITEA_NPM_TOKEN}
```

```bash
npm i -g @itphx/synth@beta
synth --version

# отдельный home — бета не мешает рабочему инстансу
synth serve --home ~/.local/share/synth-beta

# гибрид: локальный core, сервер в K3s (test)
synth serve --connect https://synth.k3s.itphx.loc --home ~/.local/share/synth-beta --port 4300
```

### Переход с беты на стабильную версию

Переход `beta → stable` — это **понижение** (стабильная версия ниже текущей беты), поэтому команда
помечает операцию как откат и требует подтверждения:

```bash
synth update --check --channel stable          # что доступно в стабильном канале
synth update --channel stable --apply          # понижение: подтвердить «ОТКАТ»
synth service restart                          # или POST /api/v2/maintenance/restart, или кнопка в UI
synth doctor                                   # после старта — без fail
```

Версия из бета-канала при этом **не** удаляется и не мигрируется; данные инстанса остаются на месте
(понижение версии не откатывает схему — при необходимости восстановление только из бэкапа,
см. [MAINTENANCE.md](./MAINTENANCE.md) §«Обновление и откат»). Обратно на бету — обычное обновление
по каналу `beta` (`--channel beta --apply`).

### Smoke-проверка

Скрипт сам ставит опубликованный пакет в `tmp/` и проверяет `synth --version` — так ловится «опубликовано, но не устанавливается» (битые `workspace:*`, отсутствующие файлы в `files`). Отключается флагом `--no-smoke`; в CI — входом `smoke: false`.

### Ретеншн

```bash
./scripts/beta-prune.sh --keep 20          # план: что будет удалено (безопасный default)
./scripts/beta-prune.sh --keep 20 --yes    # удалить лишние беты
```

Скрипт оставляет N последних бета-версий (semver, по убыванию) и удаляет более старые во всех 8 пакетах. Удаляются **только** версии с `-beta.`; релизные версии и dist-tag `latest` не затрагиваются. Без `--yes` (и с `--dry-run`) выполняется только показ плана.

### Ограничения

- Бета, собранная из грязного дерева, **невоспроизводима** — суффикс `.dirty` это помечает; для проверки воспроизводимости публикуйте из чистого коммита.
- Docker-образы и Helm-чарт беты **не публикуются** — только npm-пакеты в Gitea.
- Токен публикации требует `package:write`; для чтения реестра (проверка обновлений, установка `@beta`) токен не нужен — он остаётся нужен только закрытым реестрам, где read требует `.npmrc`.

## Docker-образ

Образ собирается из опубликованного npm-пакета: `npm install -g @itphx/synth@<version>` (зависимости `@itphx/synth-core`/`@itphx/synth-ui`/`@itphx/synth-shared` ставятся как транзитивные, промпты и UI резолвятся из node_modules). Dockerfile: `docker/Dockerfile`.

Образы собираются с идентификатором сборки **`SYNTH_BUILD_ID`** (в CI — commit sha; локально — `git rev-parse --short HEAD`, при грязном дереве с суффиксом `-dirty`). Значение отдаётся в `GET /health` (аддитивное поле `build`) и входит в имя кэша service worker; PWA сравнивает его с build id бандла и при расхождении сама сбрасывает кэши, обновляет SW и один раз перезагружается — пересборка под той же semver больше не оставляет старый шелл. Если build id пуст (локальная сборка без переменной), клиент, как раньше, сравнивает `health.version` с `SYNTH_VERSION`.

Реестр Docker — **Gitea** (`git.itphx.ru`, namespace `itphx`); gitverse.ru и ghcr.io как реестры образов больше не используются. Образ:

```
git.itphx.ru/itphx/synth:<version>
```

Реестр **публичный**: `docker pull` работает анонимно, `imagePullSecret` в Kubernetes не нужен — авторизация требуется только на `docker push` (секрет `GT_TOKEN`, логин `itphx`; см. §«Образы исполнителей и flavor'ы» → «Секрет»).

Тег `latest` **не публикуется** — только версионные теги: pull идёт по конкретной версии, поэтому развёртывание воспроизводимо. `docker pull git.itphx.ru/itphx/synth` без тега не работает — указывайте версию.

Образ `synth` публикуется в Gitea **начиная с релиза, которым введена эта политика**: у более старых версий образа в `git.itphx.ru/itphx/synth` нет (они выходили только в gitverse.ru/ghcr.io) — для закрытого контура берите offline-архивы (`synth-<версия>-*.tar.gz`) из ассетов соответствующего релиза.

Базовые образы (`synth`, `synth-backend` slim, `synth-ui`) публикует джоба `build-docker` в `release.yaml` (docker на self-hosted раннере). **multi-arch:** amd64 собирается docker'ом, arm64 — buildx (`:<version>-arm64`), затем best-effort manifest list `:<version>` (amd64+arm64); если index собрать не удалось — остаются per-arch теги `<version>-amd64` / `<version>-arm64`. Политика по всем образам — в разделе [Релиз в GitHub-зеркале](#релиз-в-github-зеркале) → «Политика образов».

## Образы исполнителей и flavor'ы (PROP-082)

Кроме трёх базовых образов публикуются **flavor-образы** (all-in-one: control plane + toolchain), **образы исполнителей** (worker'ы, split-топология) и `synth-provisioner` (provisioner пулов, один образ без flavor'ов). Все они — в реестре Gitea `git.itphx.ru/itphx` (публичный: анонимный pull, авторизация только на push):

| Образ | Тег | Состав |
|---|---|---|
| `synth-backend` | `<версия>` | slim: control plane без toolchain'а (публикует джоба `build-docker`, не `publish-images-gitea` — см. ниже) |
| `synth-backend` | `<версия>-core` | hard deps + tier 0 + control plane |
| `synth-backend` | `<версия>-dev` | core + tier 1 + tier 4 (MCP) + БД-клиенты + buildah |
| `synth-backend` | `<версия>-devops` | dev + tier 2 + диаг + docker CLI |
| `synth-backend` | `<версия>-browser` | debian-ветка: tier 0/1 + tier 3 (Playwright + Chromium) + диаг |
| `synth-backend` | `<версия>-full` | всё вышеперечисленное |
| `synth-executor` | `<версия>-core` … `<версия>-full` | образы исполнителей (те же flavor'ы, без control plane) |

Полный адрес: `git.itphx.ru/itphx/synth-backend:<версия>-core`, `git.itphx.ru/itphx/synth-executor:<версия>-core`.

**Теги версионные, без `latest`.** Pull в кластере идёт по конкретной версии (`<версия>-<flavor>`) — иначе развёртывание перестаёт быть воспроизводимым. Ограничений на размер репозитория в реестре Gitea нет; политика версионных тегов общая для всех образов.

`slim`-база `synth-backend:<версия>` публикуется джобой `build-docker` (базовые образы); `publish-images-gitea` вызывает `publish-images.sh` с `--no-slim` — иначе два джоба пушили бы один тег в один реестр (гонка).

### Секрет

Публикация **образов в Gitea-реестр** (джобы `build-docker` и `publish-images-gitea` в `release.yaml`), **Helm-чарта** (`publish-helm`) и **релизных npm-пакетов в npm-реестр Gitea** (`publish-gitea-npm`) — по секрету **`GT_TOKEN`** (логин `itphx`; права на container registry и `package:write`); локально и в `synth-deploy` — переменная `GITEA_TOKEN`. Для **pull** токен не нужен: реестр публичный; npm-реестр читается без токена тоже. Публикация **бета-пакетов в npm-реестр Gitea** (`beta.yaml`) — по секрету **`GV_GITEA_TOKEN`** (нужно право `package:write`). Если секрет не задан, публикация **падает** с понятным сообщением (fail-closed), а не пропускается молча: `scripts/docker-auth-gitea.sh` готовит `config.json` для docker CLI.

### Сборка и публикация

В CI публикация живёт в джобе `publish-images-gitea` файла `.gitverse/workflows/release.yaml`: она запускается **по тегу релиза** (как и публикация базовых образов) и собирает каждый flavor через `scripts/publish-images.sh` (docker + BuildKit, `--target` нужной стадии) с тегом `git.itphx.ru/itphx/<образ>:<версия>-<flavor>`; slim-базу не собирает (`--no-slim`). В `ci.yaml` (push/PR) публикации нет — там только сборка и smoke-тесты (джоба `images`).

Явный `--platform` в flavor-шагах **не задаётся**: flavor-стадии содержат `RUN` с установкой пакетов, кросс-сборки там нет — образ собирается под архитектуру раннера (amd64). BuildKit переиспользует слои между flavor'ами, поэтому тяжёлая стадия `build` не повторяется для каждого flavor'а.

Локально:

```bash
# план действий (ничего не выполняется)
./scripts/publish-images.sh --tag-base 0.11.4 --dry-run

# собрать локально, без публикации
./scripts/publish-images.sh --tag-base 0.11.4 --skip-push

# собрать и опубликовать все flavor'ы в Gitea
GV_GITEA_TOKEN=<токен> ./scripts/publish-images.sh --tag-base 0.11.4

# только образ исполнителя, flavor core
GV_GITEA_TOKEN=<токен> ./scripts/publish-images.sh --tag-base 0.11.4 \
    --only executor --flavor core
```

Скрипт печатает сводку (образ, тег, размер, digest) и пушит **последовательно**, с ретраями: DNS `git.itphx.ru` на nameserver `10.0.0.245` сбрасывает параллельные запросы, из-за чего `docker push` падал с `Temporary failure in name resolution`.

### Smoke-тесты flavor'ов

```bash
./scripts/smoke-image.sh --image synth-backend:0.11.4-dev
./scripts/smoke-image.sh --image git.itphx.ru/itphx/synth-executor:0.11.4-core --flavor core
```

Скрипт запускает контейнер и проверяет состав **по flavor'у** (не только наличие бинарников, но и их работоспособность):

| Flavor | Проверки |
|---|---|
| `core` | `git`, `rg`, `python3` (+`pip`, `python3 -m venv`), `bash`, `jq`, `yq`, `curl`, `openssl`, `ssh` (+`scp`, `sftp`), `rsync`, `ca-certificates` |
| `dev` | + tier 1 (`make`, `gcc`, `g++`, `patch`), MCP-серверы (`initialize` по stdio), клиенты БД (`sqlite3`, `psql`, `redis-cli`, `mysql`), `buildah` |
| `devops` | + tier 2 (`kubectl`, `helm`, `kustomize`, `tofu`/`terraform`, `ansible`, `shellcheck`, `yamllint`, `hadolint`), диаг (`dig`, `nc`, `lsof`, `ss`, `traceroute`), `docker --version` (демона в образе нет) |
| `browser` | + `playwright`, headless-старт Chromium, `xmllint` |
| `full` | всё вышеперечисленное |
| `slim` | **негативная проверка:** бинарников toolchain'а в образе быть не должно |

Код возврата ненулевой при провале; в выводе видно, какая именно проверка не сошлась.

## Helm-чарт

Чарт приложения — `charts/synth/` в монорепозитории. Версия чарта и `appVersion` равны версии релиза: при bump в CI (`version-bump` в `release.yaml`) они обновляются вместе с `version.ts` и `package.json`.

Реестр — **нативный Helm-реестр Gitea**, не OCI (`helm push oci://...` не используется):

```
https://git.itphx.ru/api/packages/itphx/helm
```

Индекс-репозиторий — `https://git.itphx.ru/api/packages/itphx/helm/index.yaml` (доступен анонимно). Helm-реестр GitVerse больше не используется.

### Публикация

В CI — job `publish-helm` в `.gitverse/workflows/release.yaml` (не запускается при `dry_run`): установка Helm → `helm lint charts/synth` → `helm package` → `curl` POST в `.../helm/api/charts` с Basic-авторизацией `itphx:$GT_TOKEN` (успех = HTTP 201) → сверка версии в `index.yaml`. Мягкий режим `CI_HELM_SOFT=1` покрывает только предпосылки (недоступный helm, сбой lint/package, нет токена); **отказ реестра и отсутствие версии в индексе валят джобу** — чарт основной способ поставки, молчаливый пропуск недопустим.

Вручную:

```bash
helm package charts/synth --version <version> --app-version <version> --destination dist/helm
curl --user "itphx:$GITEA_TOKEN" -X POST \
  --upload-file dist/helm/synth-<version>.tgz \
  https://git.itphx.ru/api/packages/itphx/helm/api/charts
```

### Установка

```bash
helm repo add synth https://git.itphx.ru/api/packages/itphx/helm
helm repo update
helm install synth synth/synth --version <version> -f my-values.yaml
```

Образы `git.itphx.ru/itphx/{synth,synth-backend,synth-ui}:<version>` тянутся **анонимно** (реестр публичный) — `imagePullSecret` не нужен.

### Кастомные values

Кастомные values (адреса, секреты, ресурсы) хранятся в каталоге `secrets/` **вне git-репозитория** `synth/`. В репозитории лежит канонический набор значений с комментариями — `charts/synth/values.yaml` (переопределяется своим values-файлом/`--set`).

## Скрипты

Все скрипты — в `synth/scripts/`.

### `version-bump.sh` — bump версии

```bash
./scripts/version-bump.sh patch | minor | major | X.Y.Z
./scripts/version-bump.sh --dry-run 0.3.1   # проверка без изменений
```

Обновляет:
1. `packages/shared/src/version.ts` — константу `SYNTH_VERSION`
2. `packages/*/package.json` — поле `version` во всех 8 пакетах

Единый источник версии — `SYNTH_VERSION` в `packages/shared/src/version.ts` (импортируется из `@itphx/synth-shared`).

### `build.sh` — сборка

```bash
./scripts/build.sh                # полная сборка
./scripts/build.sh --check        # сборка + проверка типов и тестов
./scripts/build.sh --clean        # очистить dist перед сборкой
./scripts/build.sh --docker       # сборка + Docker-образ (тег по умолчанию: dev)
./scripts/build.sh --docker-tag=<tag>
./scripts/build.sh --docker-registry=<registry>
./scripts/build.sh --help         # справка
```

Результат: `packages/synth/dist/cli.js` (исполняемый CLI).

### `publish.sh` — публикация

```bash
./scripts/publish.sh                          # сборка + публикация (оба реестра)
./scripts/publish.sh --dry-run                # проверка без реальной публикации
./scripts/publish.sh --no-build               # без пересборки
./scripts/publish.sh --registry=npmjs | gitverse | both
./scripts/publish.sh --docker                 # также Docker-образ (только версионный тег)
./scripts/publish.sh --docker-tag=<tag>
```

Переменные окружения: `NPM_TOKEN`, `GV_TOKEN`, `GITEA_TOKEN`, `NPM_REGISTRY`, `GITVERSE_NPM_REGISTRY`, `DOCKER_REGISTRY` (по умолчанию `git.itphx.ru`; прежнее имя `GITVERSE_DOCKER_REGISTRY` принимается для совместимости).

Особенность: GitVerse npm-реестр не поддерживает `/-/whoami` (404) — авторизация проверяется реальной публикацией.

### `publish-plugin.sh` — публикация плагина памяти

```bash
./scripts/publish-plugin.sh [registry] [--tag <t>] [--dry-run] [--force] [--no-verify]
# по умолчанию: https://git.itphx.ru/api/packages/itphx/npm/
```

Идемпотентно: версия из `packages/plugin-memory/package.json` уже видна в реестре (`pnpm view`) →
публикация пропускается (`--force` — не пропускать). Шаги: проверка идемпотентности → сборка
(`pnpm --filter @itphx/synth-plugin-memory build`) → `pnpm publish --access public --no-git-checks`
→ проверка видимости версии (до ~2 мин; отключается `--no-verify`). Токен —
`GITEA_NPM_TOKEN`/`GITEA_TOKEN`/`GV_GITEA_TOKEN` (собирается временный npmrc) либо уже настроенный
npm config; в `--dry-run` токен не нужен.

### `version-bump-plugin.sh` — bump версии плагина

```bash
./scripts/version-bump-plugin.sh 0.3.0
```

Правит `packages/plugin-memory/package.json` и `packages/plugin-memory/synth.pack` (обе версии
обязаны совпадать — гейт `plugin-host-check.mjs`, код `version_mismatch`). Новая версия — строго
semver `X.Y.Z` и строго больше текущей; коммит не создаёт.

### `release-github.sh` — backfill GitHub-зеркала

```bash
./scripts/release-github.sh --version 0.10.0 --dry-run             # план без действий
./scripts/release-github.sh --version 0.10.0 --push-refs --yes     # зеркало refs (master→main + теги)
./scripts/release-github.sh --version 0.10.0 --release --yes       # GitHub Release + ассеты
./scripts/release-github.sh --version 0.10.0 --push-refs --release --yes
```

Локальный backfill GitHub-зеркала: синхронизирует refs и создаёт/обновляет GitHub Release.
Docker-образы **не** собирает (их собирает CI GitVerse и публикует в `git.itphx.ru/itphx`), npm не
публикует. Подробности — [Релиз в GitHub-зеркале](#релиз-в-github-зеркале).

### `changelog.sh` — тело релиза

```bash
./scripts/changelog.sh                                  # RU, changelog-partial.md
./scripts/changelog.sh --lang en --out tmp/changelog-en.md
./scripts/changelog.sh --help
```

Опции: `--lang <ru|en>` (по умолчанию `ru`), `--out <path>` (по умолчанию `changelog-partial.md`).
Версия берётся из `packages/synth/package.json` (`<VERSION>`). О роли описаний релизов — см.
[Описания релизов](#описания-релизов).

Журнал изменений в корне — **пара** файлов: `CHANGELOG.ru.md` (канон) и `CHANGELOG.md`
(EN-зеркало для публичного GitHub). `scripts/changelog.sh` генерирует тело релиза, а не эти
файлы: корневой журнал ведётся вручную.

## Описания релизов

Каждому релизу соответствует **пара** файлов в `docs/releases/`; `changelog.sh` берёт файл
**целиком** и подставляет его как тело релиза (при наличии файла авто-сборка из коммитов не
запускается). Поэтому описания готовятся заранее — до публикации тега.

Это **обязательное требование, а не рекомендация**: релизный гейт `release-notes` (до `build`)
падает без непустых `<version>.md` и `<version>.en.md`. Авто-сборка из коммитов остаётся только
аварийным фоллбеком для ручного/локального запуска.

| Файл | Язык | Куда идёт тело |
|------|------|----------------|
| `docs/releases/<VERSION>.md` | русский | тело **GitVerse Release** (job `create-release`) |
| `docs/releases/<VERSION>.en.md` | английский | тело **GitHub Release** (job `publish-github`) |

Что писать: что вошло в релиз, ключевые изменения, **breaking changes**, блок установки
(команды `npm`/`docker`/`helm`). Ориентир по структуре — [`docs/releases/0.10.0.md`](./releases/0.10.0.md).

### Раздел «Требуется действие» — обязателен

В RU-заметках (`docs/releases/<VERSION>.md`) обязателен непустой раздел **«Требуется действие»**
(заголовок `##` или `###`). Гейт `release-notes` проверяет его наличие и непустоту.

- Раздел отвечает на один вопрос: **что человеку сделать при обновлении инстанса** (перелогин,
  миграция, переписать клиент, пересобрать образы…). Совсем ничего — пишется одна строка «нет»:
  пустой раздел — ошибка, «нет» — валидное содержимое.
- Пункты формулируются как действия с последствием, а не как описание кода: «cookie v1/v2 больше не
  принимаются — войти заново», а не «формат cookie стал v3».
- Раздел **обязателен и когда ломающих изменений нет**: пустое место в шаблоне — это ответ «не
  проверяли», а не «ничего не сломалось» (находка независимой оценки, раунд 4 §8: отказ от cookie
  v1/v2 и MCP SDK v1→v2 жили только внутри «Изменено» и поиском по «breaking» не находились).

**Маркер `[!]`.** Пункт, требующий действия при обновлении, начинается с `[!]` (эквивалент в тексте —
«Требует действия:»). Маркер даёт секундный ответ на вопрос «когда сломали cookie»: `grep -n '\[!\]'`
по `docs/releases/`. Гейт выдаёт **предупреждение** (не ошибку), если `[!]`-пункт попал в другой
раздел — такой пункт не найдётся поиском по разделу «Требуется действие».

**Легаси-заголовки.** В уже выпущенных заметках раздел назывался «Обновление» (0.14.0),
«Обновление и совместимость» (0.13.4, 0.13.8, 0.13.10) и «Как обновиться» (0.11.3, 0.12.4).
Гейт принимает эти имена как эквивалент (список `ACTION_HEADING_ALIASES` в
`scripts/release-notes-check.mjs`), чтобы оставаться применимым к истории, и печатает предупреждение;
**новые заметки пишутся каноническим заголовком «Требуется действие»**. Заметки 0.10.x и раньше
выпущены до контракта (раздела обновления в них нет) — гейт их не перепроверяет: он запускается
для выпускаемой версии.

Локальная проверка пары:

```bash
pnpm release:notes -- --version 0.14.0
# или
node scripts/release-notes-check.mjs --version 0.14.0
```

Сводка обновлений по версиям — [`docs/UPGRADE.md`](./UPGRADE.md) (append-only: «Требуется действие»,
«Автоматически/миграции», «Ломающие изменения API/поведения»). **При выпуске — строка в `UPGRADE.md`**:
раздел дописывается из той же заметки, тем же порядком, без переписывания истории.

Поведение `changelog.sh`:

- `--lang ru` (по умолчанию) — приоритет у `docs/releases/<VERSION>.md`;
- `--lang en` — приоритет у `docs/releases/<VERSION>.en.md`; если его нет, но есть RU-файл —
  используется RU-файл и печатается предупреждение (`[changelog] НЕТ английского описания …`);
  если нет ни одного — авто-сборка из коммитов между предыдущим тегом и HEAD (с предупреждением).

Пример имён для версии `0.10.1`: `docs/releases/0.10.1.md` и `docs/releases/0.10.1.en.md`.

## Версия в README

Шапка `README.md` и `README.en.md` несёт строку-слоган с версией продукта — единственное место,
где версия написана руками:

```text
*0.13.11 — стабильное ядро. 0.14 — внедрение в компанию; 1.0 — после эксплуатационного минимума.*
```

Расхождение этой строки с версией продукта — дефект (находка `F1` аудита 0.13.4: релиз `0.13.11`
вышел, а README продолжал обещать `0.13.10`). Держат его две точки:

- **bump** (`release.yaml`, джоба «Bump версии») правит строку вместе с `version.ts`,
  `package.json` и `charts/synth/Chart.yaml` — и падает, если строки нет (иначе релиз уйдёт
  с чужой версией в README);
- **гейт** `scripts/readme-version-check.mjs` сверяет строку с версией продукта: в `ci.yaml`
  (джоба «Линтинг + Typecheck», версия из `packages/synth/package.json`), в `ci-docs.yaml`
  (правка только README тоже проверяется — в `ci.yaml` доки в `paths-ignore`) и в `release.yaml`
  (джоба «CI проверки»; на push тега — `--require-version --ref refs/tags/vX.Y.Z`).

Гейт привязан к **форме** строки (`*<версия> — …` в начале строки), а не к тексту слогана:
формулировку менять можно, версию — только вместе с продуктом. Источники версии — те же, что
у `release-notes`: `--version` → `--ref` (только `refs/tags/vX.Y.Z`) → `packages/synth/package.json`.

```bash
pnpm release:readme                                        # версия из packages/synth/package.json
node scripts/readme-version-check.mjs --version 0.13.11
node scripts/readme-version-check.mjs --require-version --ref refs/tags/v0.13.11
```

Коды: `0` — совпадает, `1` — расхождение или строка не найдена, `2` — версия не определена/не SemVer.

## Порядок выкатки релиза

Релиз идёт **от Gitea к npmjs**, а не наоборот: CI публикует пакеты в основной реестр инстанса,
образы и чарт собираются **из опубликованных пакетов**, а npmjs обновляется **вручную** после
зелёного прогона — npm требует интерактивную 2FA, и CI-токен публиковать не может.

1. **Тег → CI.** `git push origin v<version>` запускает `release.yaml`: гейты (`release-notes`,
   `lint-and-test`, `security-gate`), сборка, CHANGELOG.
2. **npm в Gitea (авто).** `publish-gitea-npm` публикует 8 пакетов и плагин памяти
   `@itphx/synth-plugin-memory` (по его собственной версии, через `scripts/publish-plugin.sh`) в
   `https://git.itphx.ru/api/packages/itphx/npm/` (токен `GT_TOKEN`). Это **основной** реестр
   инстанса: отсюда ставится `synth`, и отсюда же берут пакеты и плагин образы.
3. **Образы и чарт (авто).** `build-docker` собирает `synth`, `synth-backend`, `synth-ui` из
   пакетов, опубликованных в Gitea (`--build-arg NPM_REGISTRY=…`), `publish-images-gitea` —
   flavor-образы и provisioner, `publish-helm` — чарт `synth-<version>`.
4. **Релизы (авто).** `create-release` — GitVerse Release (тело из `docs/releases/<version>.md`),
   `publish-github` — зеркало refs + GitHub Release. Ключи `GV_TOKEN`/`GH_TOKEN` лежат в секретах CI.
5. **npmjs (вручную).** После зелёного прогона — публикация в публичный npm с GAT и 2FA:

   ```bash
   npm login --registry https://registry.npmjs.org   # интерактивно, 2FA
   ./scripts/publish-packages.sh https://registry.npmjs.org
   ```

   GitVerse Package Registry и GitHub Packages публикуются из CI (`publish-gitverse-npm`,
   `publish-github-npm`) — они 2FA не требуют.

**Почему npmjs вручную.** С 2026 npm не принимает публикацию от токенов, обходящих 2FA
(см. §«Требования npm 2026»): CI-токен либо не публикует, либо уводит версию в staged-режим с
ручным подтверждением. Поэтому npmjs — единственный шаг, который остаётся за человеком.

## CI/CD (GitVerse)

**Принцип: сборка и публикация — только на тегах релизов; обычный push — тесты; мелкие (доковые) пуши — облегчённая проверка.**

| Workflow | Триггер | Содержание |
|---|---|---|
| `.gitverse/workflows/release.yaml` | push тега `v*` + `workflow_dispatch` | **сборка и публикация** релиза (включая GitHub-зеркало и релиз); до сборки артефактов — обязательные гейты `security-gate` и `release-notes` (`build.needs`) |
| `.gitverse/workflows/ci.yaml` | push в `main`/`master`/`feature/**`/`fix/**`/`refactor/**`/`chore/**`/`docs/**` и PR | тесты кода: typecheck, lint, тесты `shared`/`core`/`executor`/`storage-postgres`/`backend`/`ui`/`sdk`, задача `test-postgres` (контрактный suite на живой PostgreSQL), `helm lint` + `template`, `secret-scan` (дерево + история, **блокирующая**), `pnpm audit --audit-level=high` (report-only) + ратчет уязвимостей дельтой к baseline (report-only); гейты без зависимостей — `readme-version` (версия в README) и `image-pin` (digest-пины базовых образов) |
| `.gitverse/workflows/ci-docs.yaml` | push в `main`/`master`/`feature/**` и PR, изменения по `paths` (доки/AGENTS.md/скрипты проверок) | `node scripts/adr-check.mjs` + `node scripts/docs-link-check.mjs` + `node scripts/security-gate.mjs --lint-records` (записи аудита) + `node scripts/readme-version-check.mjs` (версия в README; pnpm не ставится) |

Разделение сделано через `paths`/`paths-ignore`: у `ci.yaml` в `paths-ignore` есть `docs/**` и `**/*.md`, поэтому доковые пуши не гоняют тяжёлые джобы; у `ci-docs.yaml` наоборот — `paths` только по докам, и джоба не ставит pnpm (скрипты на голом node).

**Где исполняется.** Джобы всех трёх workflow идут на **self-hosted раннере** (метка `synth-ci`,
host-режим): доступен docker-демон, облачный лимит 30 минут не действует, кэш pnpm/docker
переиспользуется между прогонами. Это внутренняя инфраструктура: топология, регистрация, обновление
и диагностика — в приватном репозитории `synth-deploy` (`docs/CI_RUNNERS.md`).

### Порядок сборки в CI

`pnpm install --frozen-lockfile` → `pnpm --filter @itphx/synth-shared build` (обязательно перед
typecheck) → `pnpm --filter @itphx/synth-core build` (нужен backend'у и typecheck драйвера
хранилища) → `pnpm --filter @itphx/synth-plugin-memory build` (плагин памяти, ADR-161; в релизных
джобах — рядом с остальными) → `pnpm --filter @itphx/synth-executor build` (типы ссылаются на dist
core) → `pnpm --filter @itphx/synth-storage-postgres build` → `pnpm typecheck` → `pnpm lint` →
`pnpm test`.

Без сборки shared/core typecheck не найдёт типы. Рекурсивные задачи (`pnpm typecheck`/`lint`/`test`
= `pnpm --recursive run …`) идут по **намеренным** циклам `core ↔ @itphx/synth-storage-postgres` и
`core ↔ @itphx/synth-executor` (core подключает оба пакета динамическим `import()`, пакеты —
peer-dep на core) — они разрешены `ignoreWorkspaceCycles: true` в `pnpm-workspace.yaml` (pnpm ≥12
иначе роняет их с `ERR_PNPM_TASK_CYCLE`; между самими задачами зависимостей нет — порядок сборки
задают явные `--filter` выше). Рекурсивные задачи идут последовательно по пакетам
(`workspaceConcurrency: 1`): иначе vitest пакетов конкурируют за CPU и тесты деградации `core`
ловят `Test timed out in 20000ms`.

Драйвер собирается и в релизном гейте `lint-and-test` (`release.yaml`): тесты core включают
тесты деградации, которые не гейтятся `SYNTH_TEST_POSTGRES_DSN`, но динамически импортируют
`@itphx/synth-storage-postgres` — без его `dist` прогон падает. Тесты в релизной джобе идут
**по пакетам** (шаги `Тесты @itphx/synth-*`, как джобы `ci.yaml`): один рекурсивный `pnpm test`
в одной джобе давал таймаут и терял хвост лога (run 309/310). Контрактный suite
драйвера против **живой** PostgreSQL — отдельная задача `test-postgres` (`SYNTH_TEST_POSTGRES_DSN`;
БД поднимает `scripts/ci-postgres.sh`: секрет `GV_TEST_POSTGRES_DSN` → локальный `initdb` → docker
`postgres:17-alpine`). `security-gate` и `release-notes` гейтят сборку артефактов
(`build.needs`) — политика и чек-лист: [docs/security/README.md](./security/README.md).

### Запуск релиза

> **Правило: релиз тегируется только с `master`.** Тег на feature-ветке формально валиден (он указывает
> на конкретный код), но оставляет `master` позади релиза — «релиз есть, а кода в master нет»
> (так вышло на 0.12.4). Кроме того `release.yaml` берёт версию из `packages/synth/package.json`,
> а Helm/Docker/offline — из тега: без bump-коммита в теге публикация уходит под **прежней** версией
> (на 0.12.4 так ушли npm-пакеты под `0.12.3`, прогон пришлось отменять).

**Порядок (обязательный):**

1. Слить рабочую ветку в `master` и запушить: `git checkout master && git merge --ff-only <branch> && git push origin master`.
2. Дождаться зелёного `ci.yaml` на `master` (он и есть «коммит аудита»).
3. Bump версии одним коммитом в `master`: 8 × `packages/*/package.json`, `packages/shared/src/version.ts`,
   `charts/synth/Chart.yaml` (`version` + `appVersion`). Проверить, что `ci.yaml` на этом коммите зелёный.
4. Положить пару `docs/releases/<version>.md` + `.en.md` и проверить `pnpm release:notes -- --version <version>`.
5. Положить запись внутреннего аудита `docs/security/releases/<version>.json` (её проверяет `security-gate`).
   `artifacts.ci_run` — **фактический прогон на коммите записи** (`record.commit`): если несколько
   коммитов ушли одним пушем, CI гонялся только на вершине — привязывайте запись к ней.
6. Поставить **аннотированный** тег на коммит с записью и запушить: `git tag -a v<version> -m "…" && git push origin v<version>`.
7. Не пересоздавать тег и не отменять прогон «на лету»: повторный push тега запускает новый прогон, а
   у GitVerse незавершённые джобы предыдущего ещё занимают слоты — платформа может снять оба
   (наблюдалось: джобы помечаются `failure` одновременно, включая не запускавшиеся шаги).

Альтернативный ручной запуск (без тега):

1. **Dry-run:** `workflow_dispatch` с `dry_run: true` — проверка без публикации
2. **Реальная публикация:** `workflow_dispatch` с `dry_run: false` (входы: `bump` patch/minor/major, `pre_release`)
   — этот путь делает bump, коммит и тег сам.

Повторный прогон по тому же тегу идемпотентен: npm-пакеты, которые уже в реестре, пропускаются,
Helm-чарт перезаписывается тем же содержимым, CI-артефакты и offline-сборки объявлены best-effort.

Ручной `workflow_dispatch` сохранён в `release.yaml` (пункты 1–2) — это единственный способ запустить сборку/публикацию без тега.

Релизный workflow: bump версии (version.ts + package.json + `charts/synth/Chart.yaml` + строка версии в `README.md`/`README.en.md`) → проверка заметок (`release-notes`) → CI-проверки (включая гейт `readme-version`) → сборка → CHANGELOG → публикация npm (GitVerse + GitHub Packages + npm-реестр Gitea; npmjs — вручную после прогона) → Docker (`build-docker` → `git.itphx.ru/itphx/{synth,synth-backend,synth-ui}`, плюс `publish-images-gitea` → flavor-образы и образы исполнителей) → публикация Helm-чарта в Gitea (`publish-helm`) → создание GitVerse Release → GitHub-зеркало (`publish-github`: push `main`+теги, GitHub Release).

npm-пакеты публикуются из CI GitVerse тремя джобами — `publish-gitverse-npm`, `publish-github-npm` (GitHub Packages) и `publish-gitea-npm` (npm-реестр Gitea — **основной для инстанса**); бета-пакеты — в тот же npm-реестр Gitea (`beta.yaml`). Публичный npmjs из CI **не публикуется** — только вручную после зелёного прогона (см. §«Порядок выкатки релиза»).

### Проверка документации

`ci-docs.yaml` (job `docs-check`) запускается на доковые изменения и проверяет:

- `node scripts/adr-check.mjs` — индекс AD, целостность ссылок и канонических статусов;
- `node scripts/docs-link-check.mjs` — относительные ссылки `[..](path)` в `docs/**` (кроме `docs/arch_decisions/**`), `README.md`, `AGENTS.md`, `packages/*/AGENTS.md`; внешние ссылки, якоря `#…`, fenced code-блоки и inline code пропускаются, при битой ссылке — exit 1 с локацией `файл:строка → ссылка`.
- `node scripts/security-gate.mjs --lint-records` — записи аудита релизов;
- `node scripts/readme-version-check.mjs` — версия в шапке `README.md`/`README.en.md` равна версии продукта (см. §«Версия в README»: правка только README не попадает в `ci.yaml` из‑за `paths-ignore`).

Локально то же самое:

```bash
node scripts/adr-check.mjs && node scripts/docs-link-check.mjs && node scripts/readme-version-check.mjs
```

### Особенности GitVerse CI

1. **`actions/setup-node@v4` не использовать** — вместо этого `npm install -g pnpm@latest`
2. **`${{ env.VAR }}` не работает** — резолвится в Go-строку `%!t(string=...)`. Значения хардкодить.
3. **`${...}` в inline bash** — GitVerse парсит как Go-шаблон, скрипт падает. Сложный bash выносить в отдельный файл (см. `scripts/changelog.sh`).
4. **`${GITHUB_REF_NAME}`** — синтаксис GitHub; в GitVerse: `echo "${{ gitverse.ref }}" | sed 's|refs/tags/v||'`
5. Версия Node.js в раннере: 22 (предустановлена).
6. **Версия в npmjs появляется с задержкой 4–6 мин** (автоматический review/репликация). npmjs
   публикуется вручную, поэтому бюджет ожидания держит `scripts/publish-packages.sh` — 15 мин
   (`VERIFY_TIMEOUT=900`); в CI этого шага больше нет.
7. **Перезапустить run с повторной загрузкой артефакта нельзя** — `actions/upload-artifact@v4` падает
   с `Failed to CreateArtifact (409) Conflict`, пока живы артефакты предыдущего прогона. Обход: снять
   артефакты рана через API (`GET /repos/{owner}/{repo}/actions/artifacts` → `DELETE
   /repos/{owner}/{repo}/actions/artifacts/{id}` → 204), затем `POST /repos/{owner}/{repo}/actions/runs/{id}/rerun`.

### Секреты

| Secret | Назначение |
|--------|------------|
| `NPM_TOKEN` | **в CI не используется**: npmjs публикуется вручную (GAT + 2FA); локально — для `scripts/publish-packages.sh` |
| `GV_TOKEN` | Токен GitVerse: API релизов, npm-реестр GitVerse, git push от бота (образы в GitVerse больше не публикуются) |
| `GT_TOKEN` | Токен Gitea (`git.itphx.ru`, логин `itphx`): публикация **образов** (`build-docker`, `publish-images-gitea`), **Helm-чарта** (`publish-helm`) и **релизных npm-пакетов** (`publish-gitea-npm`) в `release.yaml`; права — container registry + `package:write` |
| `GV_GITEA_TOKEN` | Токен Gitea (`git.itphx.ru`) для npm-реестра Gitea — публикация бета-пакетов в `beta.yaml` (нужно право `package:write`) |
| `GH_TOKEN` | GitHub-зеркало: push refs, GitHub Release и публикация npm в GitHub Packages (classic PAT, scope `repo` + `write:packages`) |
| `GV_SYNTH_URL` | База API v2 инстанса Synth для события релиза (например `https://synth.k3s.itphx.loc/api/v2`) |
| `GV_SYNTH_MEDIA_KEY` | Service-key Synth со scope `events:ingest` — приём события релиза (см. «Событие релиза для synth-media») |

Префикс `GITVERSE_` запрещён в именах секретов GitVerse — использовать `GV_`.

## Событие релиза для synth-media

После релиза CI публикует в Synth **одно внешнее событие** — агент внутри Synth готовит черновик поста о релизе (скилл `media-hub`, подсистема `synth-media`).

### Как это работает

```text
release.yaml (джоба media-event)
        │  POST {SYNTH_URL}/api/v2/events
        │  Authorization: Bearer <service-key, scope events:ingest>
        │  {source: "ci", type: "release_published", payload: {…}, dedupKey: "ci:release:vX.Y.Z"}
        ▼
Synth: EventIngress → Router (ADR-089)
        │  правило маршрутизации: source=ci / type=release_published → ephemeral-сессия агента
        ▼
Агент (publisher) по скиллу media-hub: draft_create → draft_render → draft_submit
        ▼
Владелец: approve / rewrite / reject в UI synth-media (публикация — за коннектором)
```

**Факты собирает CI-хук, а не агент.** Агент внутри Synth не имеет доступа к репозиторию (workspace-политика `deny`, файловые/гит-тулы требуют workspace проекта), поэтому всё нужное для текста поста приходит в `payload` события.

### Скрипт `scripts/media-release-event.sh`

Собирает факты релиза и публикует событие:

| Источник факта | Что берётся |
|---|---|
| тег релиза | `--tag` / `SYNTH_RELEASE_TAG` → тег на `HEAD` → `v<версия>` из `packages/synth/package.json` |
| предыдущий тег | список semver-тегов (`git tag --sort=-v:refname`) — соседний перед текущим |
| описание релиза | `--changelog` → `changelog-partial.md` (артефакт джобы `changelog`) → `docs/releases/<VERSION>.md` → генерация `scripts/changelog.sh` → `CHANGELOG.md` (EN-зеркало) / `CHANGELOG.ru.md` (канон) |
| highlights | до 7 строк из описания релиза без markdown-заголовков (вводный абзац + пункты списка) |
| коммиты | `git log PREV..TAG --no-merges` (`sha` + `subject`), максимум 100 |
| новые AD | файлы, добавленные в `docs/arch_decisions/` после прошлого релиза; суть и статус — из таблицы AD-индекса в `AGENTS.md` |

Формат события:

```json
{
  "source": "ci",
  "type": "release_published",
  "dedupKey": "ci:release:v0.11.3",
  "payload": {
    "kind": "release",
    "version": "0.11.3",
    "previousVersion": "0.10.1",
    "tag": "v0.11.3",
    "date": "2026-10-20",
    "repo": "https://gitverse.ru/itphx/synth.git",
    "highlights": ["…"],
    "commits": [{ "sha": "…", "subject": "…" }],
    "ads": [{ "id": "ADR-089", "title": "…", "status": "✅ Реализовано" }],
    "changelog": "…markdown…"
  }
}
```

`dedupKey` привязан к **релизу**, а не к прогону: повторный запуск джобы (re-run) не создаст второе событие и вторую сессию.

### Локальная проверка

```bash
# собрать событие и напечатать JSON — ничего не отправляется
bash scripts/media-release-event.sh --dry-run

# отправить в свой инстанс
SYNTH_URL=http://localhost:5000/api/v2 \
SYNTH_MEDIA_KEY=<service-key> \
bash scripts/media-release-event.sh
```

Флаги: `--dry-run`, `--url`, `--key`, `--tag`, `--version`, `--changelog`, `--repo`, `--max-highlights`, `--max-commits`. Скрипт читает репозиторий и шлёт **одно** событие — ничего не коммитит и не пушит; ключ не печатается в лог (`curl -sS` без `-v`).

### Секреты GitVerse

| Секрет | Что положить | Где взять |
|---|---|---|
| `GV_SYNTH_URL` | Базовый URL API v2 инстанса, который принимает событие (например `https://synth.k3s.itphx.loc/api/v2`) | адрес стенда |
| `GV_SYNTH_MEDIA_KEY` | Секрет service-key (`synth_svc_…`) со scope `events:ingest` | `POST /api/v2/service-keys` на нужном инстансе (секрет отдаётся один раз) |

Ключи и токены **не хранятся в git**: в репозитории `synth-deploy` секретов нет, рабочие значения лежат в `secrets/` вне репозитория.

### Отказоустойчивость

Публикация поста **не блокирует релиз**:

- джоба `media-event` идёт с `continue-on-error: true`, и ни одна джоба релиза от неё не зависит;
- нет секретов → публикация пропускается с предупреждением, код `0`;
- Synth недоступен или ответил не-2xx → предупреждение в лог и код `3` (джоба остаётся «мягко упавшей», релиз не срывается);
- код `2` — только ошибка использования (неизвестный флаг).

Шаг в джобе: `bash scripts/media-release-event.sh` (сложный bash вынесен в файл — особенность GitVerse, см. «Особенности GitVerse CI»).

## Релиз в GitHub-зеркале

GitHub — **зеркало и релизы**, а не билд-контур. GitHub Actions в репозитории **не используются**: все workflow живут в CI GitVerse (`.gitverse/workflows/`), и GitHub получает только уже собранное.

### Политика образов

Все образы Synth живут в **одном** реестре — публичном Gitea `git.itphx.ru/itphx`:

| Образ | Репозиторий | Теги |
|---|---|---|
| `synth` | `git.itphx.ru/itphx/synth` | `<версия>` (multi-arch amd64+arm64) |
| `synth-backend` | `git.itphx.ru/itphx/synth-backend` | `<версия>` (slim), `<версия>-<flavor>` |
| `synth-ui` | `git.itphx.ru/itphx/synth-ui` | `<версия>` |
| `synth-executor` | `git.itphx.ru/itphx/synth-executor` | `<версия>-<flavor>` |
| `synth-provisioner` | `git.itphx.ru/itphx/synth-provisioner` | `<версия>` |

ghcr.io и gitverse.ru как реестры образов **не используются**; Docker Hub — тоже. Публикуется только версионный тег (без `latest`), pull анонимный — `imagePullSecret` не обязателен. Flavor-образы и образы исполнителей — §«Образы исполнителей и flavor'ы» (там же про multi-arch и best-effort manifest list).

### Что делает CI GitVerse

Джоба `publish-github` в `.gitverse/workflows/release.yaml` запускается после сборки/публикации npm и Docker (`build-docker`) и после джобы `changelog`:

1. **Зеркало:** push `master→main` и всех тегов в `https://github.com/itphx/synth.git` (только `main` + теги, никаких других ветвей);
2. **GitHub Release** для тега `v<version>` — тело **на английском**: `bash scripts/changelog.sh --lang en` берёт `docs/releases/<version>.en.md` (файл обязателен; гейт `release-notes` не пропустит релиз без него; фоллбек на русское описание/авто-сборку — только аварийный, для ручного `release-github.sh`), плюс англоязычный блок установки «Installation» (npm из npmjs.org/GitVerse/GitHub Packages, образ из `git.itphx.ru/itphx/synth:<version>`); создание идемпотентно (если релиз по тегу есть — тело обновляется);
3. **Ассеты — best-effort:** `cli.js` (артефакт джобы `build`), Helm-чарт (`helm package charts/synth`, версия из `Chart.yaml`), `SHA256SUMS`. Если файла нет — печатается предупреждение и работа продолжается; ошибка загрузки ассета **не валит** джобу, но видна в логе. На GitHub используется штатный `uploads.github.com` (в отличие от GitVerse API, который на ассеты отдаёт 500 — там ассет также best-effort).

Все три базовых образа (`synth`, `synth-backend` slim, `synth-ui`) собираются в джобе `build-docker` (docker на self-hosted раннере) и публикуются **только** в Gitea: `git.itphx.ru/itphx/<image>:<version>`. Авторизация — из секрета `GT_TOKEN`; GitHub в публикации образов не участвует.

### Локальный backfill

`scripts/release-github.sh` — для «догона» исторических тегов и повторного релиза, когда CI GitVerse недоступен:

```bash
./scripts/release-github.sh --version 0.10.0 --dry-run                        # план без действий
./scripts/release-github.sh --version 0.10.0 --push-refs --yes                # зеркало refs (master→main + теги)
./scripts/release-github.sh --version 0.10.0 --release --yes                  # GitHub Release + ассеты
./scripts/release-github.sh --version 0.10.0 --push-refs --release --yes      # и то, и другое
```

Скрипт **не** собирает и не публикует Docker-образы (это делает CI GitVerse) и не публикует npm. Токен берётся из `GH_TOKEN` или `gh auth token` — в файле не хранится. Изменяющие операции требуют `--yes`.

### Почему без GitHub Actions

Осознанное решение: единственный билд-контур — CI GitVerse (docker на self-hosted раннере), образы уходят в реестр Gitea. Дублирование сборки на GitHub ломало бы воспроизводимость (два источника истины для образов/релизов) и упиралось бы в лимиты артефактов. GitHub-контур намеренно тонкий: зеркало кода + релизы + npm-пакет в GitHub Packages.

### Секреты GitHub-контура

- **`GH_TOKEN`** — classic PAT со scope `repo` + `write:packages`: push зеркала (`main` + теги), GitHub Release и публикация npm-пакета в GitHub Packages (`write:packages` обязателен). Образы в GHCR больше не публикуются — прав на container registry не требуется. PAT лучше завести на **отдельном машинном аккаунте**, а не на личном.

## Важно: поле `repository` в package.json

Для публикации в GitVerse Package Registry поле `repository` в `package.json` **должно отсутствовать**: GitVerse при привязке пакета к репозиторию по `repository.url` проверяет права и отдаёт 403 «no permission». Во всех 8 пакетах поле `repository` удалено — не добавляйте его обратно.

То же отсутствие подходит и **GitHub Packages**: если `repository.url` указывает на другой хостинг, публикация в `https://npm.pkg.github.com` отклоняется (404) — поле не добавляем.

## Локальная проверка перед пушем

```bash
pnpm typecheck && pnpm lint && pnpm test
```
