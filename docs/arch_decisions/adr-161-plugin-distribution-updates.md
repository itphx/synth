# ADR-161: Дистрибуция и обновление плагинов — независимая версия, публикация в реестры, образ из реестра, реестр и trust по реестру

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-15
> **Связано:** [ADR-090](./adr-090-extension-api.md) (Extension API v1: слой плагинов, trust/scan,
> install/update, `plugins.lock.json`), [ADR-107](./adr-107-plugin-facade-services.md) (сервисы
> фасада), [ADR-122](./adr-122-memory-product.md) и [ADR-160](./adr-160-memory-multi-provider.md)
> (плагин памяти `synth-memory`), [ADR-038](./adr-038-npm-packages.md) (монорепо как набор
> npm-пакетов), [ADR-099](./adr-099-egress-tls-trust.md) (egress: прокси/TLS для сетевых
> источников), [ADR-023](./adr-023-configuration.md) (конфиг и env-приоритет).
> Спецификации — [docs/PLUGINS.md](../PLUGINS.md) §9, [docs/PUBLISHING.md](../PUBLISHING.md),
> [docs/MAINTENANCE.md](../MAINTENANCE.md), [docs/CONFIGURATION.md](../CONFIGURATION.md)
> §«Плагины (`plugins.*`)».

## Контекст

К 0.14.3 плагин памяти `@itphx/synth-plugin-memory` (`synth-memory`) был единственным
in-tree плагином, но:

1. **Версия плагина была привязана к версии продукта.** `synth.pack.version` и
   `package.json.version` расходились между собой, а `version-bump.sh` не знал о плагине —
   публиковать его отдельно было нечем.
2. **Плагин не публиковался.** `private: true` + `peerDependencies` в `package.json`
   (workspace-зависимости) делали пакет непригодным для установки из реестра; в npm-реестры он
   не попадал вовсе.
3. **В образ плагин попадал только локальным стейджингом.** Скрипт стейджинга
   раскладывал бандл в `docker/plugins/synth-memory/`, откуда Dockerfile копировал его в
   `/opt/synth/plugins`. Раскладка могла разъехаться с деревом, а образ без локального стейджинга
   уезжал **без плагина**.
4. **Адрес npm-реестра был зашит** (`https://registry.npmjs.org`) — внутренний реестр (Gitea) был
   недостижим для установки/обновления плагинов; доверие по источнику не выражалось.
5. **Совместимость проверялась только при активации:** несовместимый бандл успевал попасть в
   `plugins.lock.json` и «исчезал» молча.
6. **Не было обнаружения обновлений** (`outdated`/`update --all`), а флаг `enabled`/`disabled`
   терялся между рестартами; ступень отката `previous` не хранила провенанс версии.

## Решение

### 1. Независимая версия плагина и гейт синхронности

- Версия плагина памяти — **независимая semver-версия** (`packages/plugin-memory/package.json` и
  `synth.pack` — оба поля обязаны совпадать); `version-bump.sh` её не трогает.
- Подъём — `scripts/version-bump-plugin.sh <X.Y.Z>` (строго больше текущей, коммит не создаёт).
- Гейт `scripts/plugin-host-check.mjs` сверяет `synth.pack.version === package.json.version`
  (код `version_mismatch`, exit 1) вместе с прежней проверкой `host` против версии Synth;
  `--packages-only` по-прежнему сужает набор до `packages/*`, легаси-раскладки `docker/plugins/**`
  и `docker/deploy-plugins/**` проверяются, только если существуют.
- Текущее состояние: `0.2.1` (поднята `0.1.0 → 0.2.0` в рамках ADR-161; `0.2.1` — ужесточение JSON-схемы и валидации `tags`: `pattern`/`maxLength: 32`/`maxItems: 8`), `synth.pack.host: ">=0.14.3"`; из
  `package.json` убраны `private` и `peerDependencies`, добавлены `clean` и `prepack: pnpm run build`.
- Сборка плагина входит в `build:release` и в релизные джобы `.gitverse/workflows/release.yaml`.

### 2. Публикация пакета в реестры

- `scripts/publish-plugin.sh [registry] [--tag] [--dry-run] [--force] [--no-verify]` — только
  плагин, идемпотентно (`pnpm view` → пропуск), токен
  `GITEA_NPM_TOKEN|GITEA_TOKEN|GV_GITEA_TOKEN` или уже настроенный npm config; реестр по
  умолчанию — `https://git.itphx.ru/api/packages/itphx/npm/`.
- Плагин публикуется в **те же 4 реестра**, что и 8 пакетов: `scripts/publish-packages.sh`
  (Gitea/GitVerse/GitHub, в релизе — джобы `release.yaml`), `scripts/publish-beta.sh` (бета плагина —
  собственный суффикс `<plugin-version>-beta.<ts>.<sha>`), `scripts/publish.sh` (npmjs/GitVerse
  вручную), `scripts/beta-prune.sh` (ретеншн бета-версий — отдельно, по его нумерации).
- При `VERSION_OVERRIDE` публикация плагина пропускается: его версия не синхронизируется с версией
  продукта.

### 3. Доставка в образ — из реестра

- `docker/Dockerfile.backend` (стадия `build`, до `COPY . .`) тянет
  `@itphx/synth-plugin-memory@<версия из package.json>` через `npm pack` из npm-реестра и кладёт
  `synth.pack` + `dist/` в `/out/deploy-plugins/synth-memory` → `/opt/synth/plugins`.
- `ARG PLUGIN_REGISTRY` (дефолт — `https://git.itphx.ru/api/packages/itphx/npm/`),
  `ARG PLUGIN_MEMORY_VERSION` (переопределение версии; `none|off|skip` → пустой
  `/opt/synth/plugins`, deploy-установка — no-op).
- Скрипт локального стейджинга удалён, раскладка `docker/plugins/` больше не используется;
  `synth-deploy/scripts/build-and-publish.sh` перед сборкой образов публикует версию плагина в
  Gitea (`scripts/publish-plugin.sh`, идемпотентно), флаг `--skip-plugins` удалён
  (`GITEA_NPM_REGISTRY`, `PLUGIN_MEMORY_VERSION` — env скрипта).
- Релизные образы теперь тоже содержат плагин.

### 4. Настраиваемый реестр и trust по реестру

- `plugins.registry` — URL npm-реестра плагинов (дефолт `https://registry.npmjs.org`, env
  `SYNTH_PLUGINS_REGISTRY`, runtime-override в «Настройки → Плагины»); нормализуется (trim, без
  завершающего слэша, хост в нижнем регистре).
- `plugins.trustedRegistries` — список URL реестров, плагины из которых получают trust-уровень
  `trusted` (эффективное доверие поднимается до `trusted`, не понижается); дефолт — наш
  npm-реестр Gitea `['https://git.itphx.ru/api/packages/itphx/npm']`
  (`DEFAULT_PLUGIN_TRUSTED_REGISTRIES`, нормализованный адрес без завершающего слэша), env
  `SYNTH_PLUGINS_TRUSTED_REGISTRIES` (JSON-массив или csv).
  Модель угрозы: пакеты, опубликованные в этот реестр, получают trust `trusted` по умолчанию —
  писатели в реестр считаются доверенными.
- В `plugins.lock.json` для npm-источника пишется `registry`; ступень отката `previous` хранит
  `ref`/`scan_verdict`/`registry`, и `rollback` их восстанавливает (откат возвращает плагин в его
  реестр).

### 5. Host-check на установке/обновлении

- Проверка совместимости `host` и `contracts` выполняется **на установке и обновлении**
  (fail-closed, до записи в `plugins.lock.json`), а не только при активации; несовместимый бандл
  отклоняется (`plugin.host_mismatch` / `plugin.contract_mismatch`) и в lock не попадает.

### 6. Обнаружение и установка обновлений

- Метод ядра + `synth plugin outdated [--json]`, `synth plugin update --all`;
  HTTP `GET /api/v2/plugins/outdated` → `{items:[{name,current,available,registry?,error?}]}`.
- UI «Плагины»: бейдж «доступно обновление» и кнопка обновления до доступной версии; поля
  `registry`/`trustedRegistries` в настройках плагинов.
- В standalone `POST /api/v2/plugins/update` применяет обновление **на лету**, если пользователь
  включил `plugins.runtimeInstall: allow`; CLI-операции по-прежнему требуют рестарта.

### 7. Персистентность `enabled`

- Флаг `enabled`/`disabled` плагина хранится в `plugins.json` и переживает рестарты;
  `activateInstalled` его уважает (выключенный плагин не активируется сам).

## Осознанные ограничения (Non-goals)

- **Подписи пакетов нет:** целостность держится на SRI `sha512` из реестра (ADR-090) и trust-политике;
  криптографическая подпись пакетов (sigstore/provenance) — вне объёма.
- **Обновление через CLI — с рестартом:** живое применение — только `POST /api/v2/plugins/update` в
  standalone при `plugins.runtimeInstall: allow`; CLI (`synth plugin update`) и managed остаются
  «офлайн + рестарт/переразвёртывание».
- **Независимая версия не синхронизируется с продуктом** — ни автоматически, ни в `version-bump.sh`.
- **Managed-плагин** (`plugins.managedReadonly: true`) по-прежнему меняется только новым образом или
  переразвёртыванием каталога.
- Каталог расширений (`synth-registry`/`synth-market`) и установка из него — отдельная тема
  ([PROP-068](./prop-068-skills-agents-registry.md), [ADR-090](./adr-090-extension-api.md)).
- Автоматического «всегда latest» у плагина нет: обновление — только явная операция.

## Альтернативы

| Альтернатива | Почему отвергнута |
|---|---|
| Синхронизировать версию плагина с версией Synth | плагин живёт своим темпом (исправления/фичи памяти не требуют релиза продукта); синхронизация поднимала бы шумные публикации и путала `host`-диапазон с версией пакета |
| Оставить локальный стейджинг `docker/plugins/` | раскладка в репозитории разъезжается с деревом, образ без стейджинга уезжает без плагина; единственный источник истины — опубликованный пакет |
| Тянуть плагин при старте инстанса из реестра | сеть в runtime-контуре и политика egress; образ должен быть самодостаточным (deploy-плагин), а обновление — явной операцией |
| Только `registry.npmjs.org` | внутренние контуры используют реестр Gitea; адрес должен настраиваться |
| Trust только через `--trust` | внутреннему реестру доверяют целиком: список `trustedRegistries` выражает это осознанно и применимо к `update`, где `--trust` не передаётся |
| Проверять совместимость только на активации | несовместимый бандл попадает в lock и «исчезает» молча — дефект, который уже ловили на 0.14 |
| Подпись пакетов (sigstore) сейчас | требует внешней инфраструктуры ключей/прозрачности; SRI реестра + trust-floor + скан закрывают текущий уровень угрозы |

## Последствия

- **Конфиг:** новые ключи `plugins.registry` и `plugins.trustedRegistries` (+ env
  `SYNTH_PLUGINS_REGISTRY`, `SYNTH_PLUGINS_TRUSTED_REGISTRIES`) — см.
  [docs/CONFIGURATION.md](../CONFIGURATION.md).
- **Lock:** `plugins.lock.json` получает `registry` (npm-источник) и провенанс в `previous`;
  legacy-записи без поля читаются по-прежнему.
- **Скрипты:** новый `scripts/publish-plugin.sh`, `scripts/version-bump-plugin.sh`; изменены
  `scripts/plugin-host-check.mjs` (`version_mismatch`), `publish-packages.sh`, `publish-beta.sh`,
  `publish.sh`, `beta-prune.sh`; удалён скрипт локального стейджинга deploy-плагинов.
- **Сборка образа:** требует доступа к npm-реестру Gitea на этапе `build`; для закрытого реестра с
  токеном — `.npmrc` через BuildKit-секрет, в слои не попадает.
- **Эксплуатация:** переход и требуемые действия — [docs/UPGRADE.md](../UPGRADE.md) (волна 0.15,
  «Плагин памяти 0.2.0 — доставка из реестра»), процедуры — [docs/MAINTENANCE.md](../MAINTENANCE.md).

## Статус в коде

| Что | Где |
|---|---|
| Независимая версия плагина (`0.2.0`), `prepack`/`clean`, снятие `private`/`peerDependencies` | `packages/plugin-memory/package.json`, `packages/plugin-memory/synth.pack` |
| Подъём версии | `scripts/version-bump-plugin.sh` |
| Гейт синхронности версии и `host` | `scripts/plugin-host-check.mjs` (код `version_mismatch`), `scripts/plugin-host-check.test.mjs` |
| Публикация плагина | `scripts/publish-plugin.sh`; интеграция — `scripts/publish-packages.sh`, `scripts/publish-beta.sh`, `scripts/publish.sh`, `scripts/beta-prune.sh` |
| Сборка плагина в релизе | `package.json` (`build:release`), `.gitverse/workflows/release.yaml` |
| Доставка в образ из реестра | `docker/Dockerfile.backend` (`ARG PLUGIN_REGISTRY`, `ARG PLUGIN_MEMORY_VERSION`, `npm pack`) |
| Конфиг: `plugins.registry`, `plugins.trustedRegistries` (+ нормализация URL) | `packages/shared/src/types/plugin-registry.ts`, `packages/shared/src/config/types.ts`, `packages/shared/src/config/defaults.ts`, `packages/shared/src/config/env-overrides.ts` |
| Реестр источника, trust по реестру, `registry`/провенанс в lock, host-check на установке/обновлении | `packages/core/src/engine/plugins/installer.ts`, `packages/core/src/engine/plugins/sources.ts`, `packages/shared/src/types/plugin-lock.ts`, миграция PG `064-plugin-lock-registry` |
| Обнаружение обновлений: CLI/API/UI | `packages/core/src/cli/plugin-commands.ts`, `packages/core/src/server/routes/plugins.ts`, `packages/ui/.../PluginsSettings.tsx` |
| Персистентность `enabled` | `packages/core/src/engine/plugins/installer.ts` (`activateInstalled`), `plugins.json` |
| Документация | [docs/PLUGINS.md](../PLUGINS.md) §9 (+EN), [docs/PUBLISHING.md](../PUBLISHING.md) (+EN), [docs/MAINTENANCE.md](../MAINTENANCE.md), [docs/CONFIGURATION.md](../CONFIGURATION.md) (+EN), [docs/UPGRADE.md](../UPGRADE.md), `CHANGELOG.ru.md`/`CHANGELOG.md` |
