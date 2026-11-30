# Synth — runbook эксплуатации инстанса

> **Класс документа:** Runbook ([ARCH_DECISIONS.md](./ARCH_DECISIONS.md) §1) — пошаговые процедуры с
> ожидаемым результатом. Это не справка команд: назначение и описание флагов — в `--help` и
> [ADR-091](./arch_decisions/adr-091-backup-restore-transfer.md)/[ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md).
> Разработка/окружение — [DEVELOPMENT.md](./DEVELOPMENT.md); конфиг — [CONFIGURATION.md](./CONFIGURATION.md).

Решения-основания: [ADR-079](./arch_decisions/adr-079-local-home-independent-instances.md) (локальный
home), [ADR-076](./arch_decisions/adr-076-git-repo-registry-ssh.md) (мастер-ключ, `secrets rotate`),
[ADR-096](./arch_decisions/adr-096-storage-layer.md) (слой хранения), [ADR-091](./arch_decisions/adr-091-backup-restore-transfer.md)
(бэкап/восстановление), [ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md)
(миграции/обновление/удаление).

Общие команды ниже даны для CLI `synth`; в dev-пакете доступны те же команды у `node dist/main.js`
(`packages/core`). Параметры пути (`--data-dir`/`--config`/`--home`) у всех команд ниже едины.

## Первичная настройка инстанса

**Цель:** получить запускающийся инстанс с каталогом данных, ключами, провайдером/моделью и рабочим
каталогом; ожидаемый результат — `synth doctor` без `fail`, сервис отвечает на `GET /health`.

1. **Каталог данных.** Выберите способ раскладки:
   - отдельный каталог: `--data-dir <path>` или `SYNTH_DATA_DIR`;
   - локальный home (плоская раскладка `{home}/{config.yaml, data/, profiles.json, credentials.json}`):
     `--home <dir>` или `SYNTH_HOME`.
   Приоритет: явные флаги (`--data-dir`/`--config`/`--profiles`/`--credentials`) > `--home` >
   `SYNTH_HOME` > XDG-дефолты ([ADR-079](./arch_decisions/adr-079-local-home-independent-instances.md),
   [ADR-023](./arch_decisions/adr-023-configuration.md)). *Ожидаемо:* каталог данных создаётся при старте.
2. **Мастер-ключ секретов at-rest.** Задайте `SYNTH_SECRET_KEY` (env) или `security.secretKey` (config);
   без них ключ создаётся автоматически в `{dataDir}/secrets/master.key` (`0600`, каталог `0700`) при
   первом запуске. *Ожидаемо:* при наличии зашифрованных SSH-ключей мастер-ключ присутствует, иначе
   `doctor` даст `fail` (см. ниже).
3. **Ротация мастер-ключа** (плановое мероприятие): `synth secrets rotate --yes` (плюс `--old-key*`/
   `--new-key*` при внешнем ключе); сначала прогоните `--dry-run`. Без `--yes` (и без `--dry-run`) —
   отказ. **Перед ротацией сделайте бэкап** (см. «Бэкап»). *Ожидаемо:* «перешифровано N, пропущено M»;
   при ключе из env/config — обновите его и там (файл при старте игнорируется).
4. **Провайдеры и модели.** Добавьте провайдера/модель через API или создайте JSON в
   `{dataDir}/providers/`, `{dataDir}/models/`. *Ожидаемо:* `synth doctor` — проверка «Провайдеры и модели»
   без `warn`; примеры dev-провайдеров — [LLM_PROVIDERS.md](./LLM_PROVIDERS.md).
5. **Workspace.** Рабочий каталог по умолчанию: env `SYNTH_DEFAULT_WORKSPACE` > `storage.defaultWorkspace`
   > `{DATA}/workspaces/default`; runtime-override — `PUT /api/v2/settings/workspace` (`settings.json`,
   переживает рестарт). Каталог проекта провижнится автоматически (managed) или выбирается вручную
   (standalone); политика абсолютного пути вне `workspacesRoot` — `confirm`/`deny`.
6. **Первый вход и роли.** Standalone — один API-ключ (`--api-key`/`SYNTH_API_KEY`/`core.apiKey`, иначе
   автогенерация в `{dataDir}/secrets/api-key`) → роль ADMIN. Managed — OIDC/Keycloak (учётки и настройки —
   [KEYCLOAK.md](./KEYCLOAK.md)) либо `SYNTH_API_KEY`. Роли: `ADMIN`, `USER`, `LEAD`, `AUDITOR`.
   *Ожидаемо:* аутентифицированный запрос к `GET /api/v2/sessions` отвечает 200, без кред — 401. Правило
   единое для всех guard'ов: без аутентификации — 401 `UNAUTHORIZED` (в т.ч. на ADMIN-роутах); 403 `FORBIDDEN` —
   только у аутентифицированного пользователя без нужной роли.

## Проверка и диагностика

**Цель:** убедиться, что инстанс здоров; ожидаемый результат — `synth doctor` с кодом выхода 0.

1. Запустите `synth doctor` (`--data-dir`/`--home` при необходимости). Для машинной обработки — `--json`.
2. **Коды выхода:** `0` — все проверки без `fail`; `1` — есть хотя бы одна `fail`.
3. **Что считать fail:** `data-dir` (нет доступа на запись), `schema` (`too-new` — данные новее версии
   пакета), `master-key` (есть зашифрованные SSH-ключи, но мастер-ключ отсутствует/битый),
   `data-integrity` (битый JSON сессий/проектов). `warn` — повод разобраться, но не блокер: `schema`
   (`pending` → `synth migrate`), `secrets-permissions` (не `0700`/`0600`), `locks` (возможен стухший лок),
   `providers` (нет провайдера/модели), `ssh-keys-vault`/`webhooks-vault` (материал ключей подписей
   ещё не в vault — лечение `synth doctor --fix`), `secrets-inventory` (в `{dataDir}/secrets` есть
   секреты, которые должны переехать в vault — перечень имён в `detail`), `vault-secrets`,
   `mcp-plaintext-env`, `provider-plaintext-key`. При `storage.backend=postgres` файловые проверки
   данных помечаются `skipped` («неприменимо (backend=postgres)»), а вместо них идут
   `db-connection`/`db-schema` (реальная проба БД + версия схемы драйвера); ошибка пробы → `fail` (см.
   «PostgreSQL как backend хранения»).
4. Проверки преимущественно read-only; единственная запись — пробный файл `{dataDir}/.doctor-probe`
   (создать → удалить) для проверки доступа.
5. **Лечение переноса секретов в vault — явный флаг (`ADR-151`).** `synth doctor --fix` до прогона
   проверок переносит в vault материал SSH-ключей (`ssh-keys-vault`) и signing-секреты подписок
   webhooks (`webhooks-vault`) — идемпотентно, значения не печатаются (только счётчики и коды причин):

   ```bash
   synth doctor --dry-run --fix   # только отчёт: «будет перенесено N»
   synth doctor --fix             # перенос; после него проверки должны стать ok
   synth doctor --fix --purge-legacy  # дополнительно удалить legacy-материал после сверки с vault
   ```

   `--purge-legacy` удаляет резерв **только после сверки** значения с vault (не совпало/не прочиталось —
   остаётся). Файловые токены (`secrets/metrics-token`, `plugin-token`, пароли прокси) переносит
   bootstrap при старте инстанса — отдельного флага не нужно; их раскладку показывает
   `secrets-inventory` (детали — [CONFIGURATION.md](./CONFIGURATION.md) §«Где живут секреты (ADR-151)»).
6. Прочее: логи dev-запуска — `tmp/*.log`; типовые проблемы — [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).

### Метрики и готовность (`/metrics`, `/ready`)

**Цель:** понять, здоров ли инстанс и готов ли он обслуживать трафик, без захода в UI. Контракт и
каталог метрик — [OBSERVABILITY.md](./OBSERVABILITY.md); `GET /metrics` по умолчанию **выключен**
(`metrics.enabled=false` → 404).

1. **Liveness и readiness.** `GET /health` — процесс жив (в деградации `status:'degraded'`);
   `GET /ready` — `200`, когда приложение инициализировано, и `503` только на старте/fail-closed.
   Деградация хранилища readiness **не** снимает (ADR-094/ADR-098).

   ```bash
   curl -s -o /dev/null -w 'health=%{http_code} ' localhost:5000/health
   curl -s -o /dev/null -w 'ready=%{http_code}\n' localhost:5000/ready
   curl -s localhost:5000/ready | jq '{status, storage, version, startedAt}'
   ```

   *Ожидаемо:* `health=200 ready=200`, `status:"ready"`; `503`/`not_ready` — смотрите логи старта и
   доступность БД. Standalone-core — порт `4300`.

2. **Ключевые метрики** (при `SYNTH_METRICS_ENABLED=true`; при токене добавьте
   `-H "Authorization: Bearer …"`):

   ```bash
   curl -s localhost:5000/metrics | grep -E '^synth_(ready|storage_degraded|queue_pending|http_requests_total)'
   curl -s localhost:5000/metrics | grep -c '^synth_'      # > 0 — экспорт работает
   ```

   *Ожидаемо:* `synth_ready 1`, `synth_storage_degraded 0`, `synth_queue_pending` не растёт.
   `synth_ready 0` — not ready; `synth_storage_degraded 1` — read-only фоллбек, доступ только ADMIN,
   авто-возврата нет — рестарт после устранения причины (см. ADR-098).

3. **404 на `/metrics`** — экспорт выключен (`metrics.enabled`/`SYNTH_METRICS_ENABLED`);
   **401** — задан токен (`SYNTH_METRICS_TOKEN` или `{dataDir}/secrets/metrics-token`).
   Пустые `synth_llm_*` — с момента старта не было LLM-вызовов. Подробности —
   [OBSERVABILITY.md](./OBSERVABILITY.md) §«Диагностика».

## Бэкап

**Цель:** получить проверяемый архив каталога данных; ожидаемый результат — файл `*.tar.gz` с
`manifest.json` и контрольной суммой, права `0600`.

1. **Сначала остановите сервис** (offline — режим по умолчанию, даёт согласованный срез между
   сущностями). Снятие с работающего сервиса — `--live`: команда предупредит, что срез **не
   транзакционный** (каждый файл валиден, но межсущностная согласованность не гарантируется).
2. Снимите архив: `synth backup --out /backup/` (каталог или файл; по умолчанию — текущий каталог).
   Исключаются по умолчанию: `backups/`, `tmp/`, `logs/`, `.doctor-probe`, `*.lock`, `workspaces/`
   (без `--with-workspace`), `secrets/` (без `--with-secrets`). При `storage.backend=postgres` архив
   **не содержит данных БД** (сессии/проекты/настройки/скиллы/промпты) — он снимает только файловый
   периметр, в манифест пишется `storageBackend: postgres`; данные БД бэкапьте средствами СУБД
   (`pg_dump`/PITR — см. «PostgreSQL как backend хранения»). Байты (`{dataDir}/blobs` — вложения,
   артефакты прогонов, содержимое скиллов, логи процессов) — часть файлового периметра и в архив
   **входят**. Итого при БД-backend'е полный бэкап — **две** процедуры: дамп БД + архив тома
   (или снапшот PVC, см. п. 6); порознь ни одна не полна.
3. **Секреты.** `--with-secrets` включает `secrets/` — архив становится **секретом сам по себе**:
   храните `0600` вне публичных мест; без мастер-ключа часть данных нерасшифровываема, но и бэкап
   **без** него не восстановит зашифрованные SSH-ключи.
4. **Шифрование архива (`--encrypt`).** `synth backup --encrypt` зашифровывает архив внешним ключом
   оператора → `<archive>.tar.gz.enc` (AES-256-GCM, потоково) и рядом кладёт плейнтекст-sidecar
   `<archive>.tar.gz.enc.meta.json` (только сводка: версии, время, флаги, число записей — **без путей
   и хешей**). Ключ — **внешний, отдельный от инстанса** (мастер-ключ нельзя: архив может содержать
   `secrets/`) и **хранится отдельно от архива**. Источник ключа: `--key-file <path>` >
   env `SYNTH_BACKUP_KEY_FILE` > env `SYNTH_BACKUP_KEY`; ключ — 32 байта в base64 или 64 hex-символа,
   иначе команда завершается ошибкой. Ключ не попадает ни в вывод, ни в аудит-журнал.
   *Ожидаемо:* в каталоге `--out` — пара `.tar.gz.enc` + `.enc.meta.json`, права `0600`.
5. **Куда класть архив:** на другой носитель/в сторедж, не рядом с самим каталогом данных (каталог
   `backups/` внутри `dataDir` — это страховочные копии, а не целевое хранилище бэкапов).
6. **Рекомендуемый прод-подход — снапшот ФС** перед тем как полагаться только на `tar`: PVC snapshot
   (K8s), LVM/ZFS snapshot, `tar` с остановкой на окно обслуживания. Это единственный способ получить
   по-настоящему согласованный срез при больших объёмах.
7. *Ожидаемо:* команда печатает путь архива, размер, число записей, флаги секретов/workspace,
   шифрования и контрольную сумму.

## Восстановление

**Цель:** вернуть каталог данных из архива; ожидаемый результат — `synth doctor` после восстановления
без `fail`.

1. **Остановите сервис** — восстановление перезаписывает каталог данных.
   При `storage.backend=postgres` порядок **двух** процедур: сначала БД (`pg_restore`/PITR — средствами
   СУБД), затем файловый периметр (`synth restore`, включая `{dataDir}/blobs`), затем `synth doctor`.
   Если БД откатили, а том оставили новее — вложения/артефакты будут ссылаться на объекты, которых
   в БД уже нет (и наоборот); откатывайте оба периметра к одному моменту.
2. Предпросмотр: `synth restore <archive> --dry-run` — проверяются манифест/формат/версия схемы/
   контрольные суммы, печатается план (в т.ч. список удаляемых элементов) **без записи**.
3. Применение: `synth restore <archive> --yes`. Без `--dry-run` и без `--yes` — отказ.
   Если схема в архиве старше — команда напомнит про `synth migrate`.
   **Зашифрованный архив** (`*.tar.gz.enc`) восстанавливается **только через CLI** и требует ключ:
   `synth restore <archive>.tar.gz.enc --key-file <path>` (или env `SYNTH_BACKUP_KEY`/
   `SYNTH_BACKUP_KEY_FILE`). Архив временно расшифровывается в `{dataDir}/tmp/…` (права `0600`), затем
   идёт обычный путь восстановления; временный плейнтекст удаляется на **любом** пути выхода — при
   успехе, в `--dry-run` и при ошибке (неверный ключ, повреждённый архив, сбой восстановления).
   Через API/UI такой архив
   восстановить нельзя — ключ серверу недоступен (API вернёт 400 с пояснением). Без ключа или с
   неверным ключом — понятная ошибка и код выхода 1.
4. **Возврат к снимку.** Восстановление возвращает каталог данных к состоянию архива: перед
   распаковкой удаляются **все** элементы верхнего уровня, которых нет в архиве (данные, появившиеся
   после бэкапа, и повреждённые файлы), а файлы, изменённые после снимка, заменяются архивными.
   **Сохраняются `backups/`** (только что созданная страховочная копия) **и `workspaces/`**.
   `workspaces/` не входит в бэкап по умолчанию и при восстановлении **сохраняется** (иначе
   потеряли бы рабочие файлы проектов, которых в архиве нет); полный откат с файлами — только
   бэкап, снятый с `--with-workspace` (тогда `workspaces/` заменяется архивным).
5. **Страховочная копия** текущих данных создаётся автоматически перед записью (при непустом `dataDir`)
   в `{dataDir}/backups/synth-pre-restore-<stamp>.tar.gz` — она исключена из архивов бэкапа.
   `--no-safety-copy` отключает страховку (**рискованно**: откат восстановления станет невозможен —
   команда предупредит об этом в stderr).
6. **Обязательно** прогоните `synth doctor` после восстановления; при схеме старше — `synth migrate`.
7. *Ожидаемо:* «Очистка каталога данных: удалено элементов — N», «`backups/` сохранён»,
   «`workspaces/` сохранён (в архиве отсутствует)» (если бэкап без `--with-workspace`),
   «Восстановлено файлов: N», строка про удалённые лишние файлы, путь страховочной копии,
   напоминания про `doctor`/`migrate`.

## Перенос проекта между инстансами

**Цель:** перенести проект (сессии/сообщения/план/todo, опционально рабочие файлы) на другой
инстанс Synth; ожидаемый результат — на целевом инстансе появился новый проект с новыми id и
без секретов (по умолчанию — карта обфускации Gateway вырезается, см. п. 2).

Контур — `synth project export|import` ([ADR-091 §6](./arch_decisions/adr-091-backup-restore-transfer.md),
реализация — `projects/portable.ts`). Это **не** снимок каталога данных (`backup`/`restore`):
переносятся данные одного проекта, и на целевом инстансе создаётся **новый** проект.

1. **Экспорт.** `synth project export <projectId> [--out <file|dir>] [--with-workspace]
   [--with-secrets]` — собирает
   архив `<name>.synth-project.tar.gz` с `manifest.json`, `project.json` и `sessions/<id>.json`
   по каждой **локальной** сессии (сессии `origin: remote` пропускаются с предупреждением).
   `--out` — файл или каталог (каталог — архив кладётся внутрь под именем по умолчанию).
   `--with-workspace` добавляет рабочий каталог проекта (`workspace/**`; служебные
   `node_modules`/`.git`/`.synth` исключаются). `--with-secrets` — привилегированный opt-in
   (п. 2), доступен не всем. *Ожидаемо:* путь архива, число сессий/записей,
   размер и флаг workspace; архив `0600`.
2. **Секретов в архиве нет (по умолчанию).** Каталог `secrets/`, ключи, credentials, токены и
   API-ключи не попадают — их переносят отдельно или создают заново на целевом инстансе.
   Дополнительно при упаковке session-payload'ов **вырезается карта обфускации LLM Gateway**:
   `obfuscation_map` на уровне сессии и `metadata.secrets` — **рекурсивно, в любом месте
   payload'а**, то есть по всем носителям сообщений сессии (`messages[]`, `pendingMessages[]`,
   `checkpoints[].messages[]`) — поэтому архив проекта не вывозит секреты
   других участников.
   **Привилегированный opt-in — `--with-secrets`** (HTTP — `?withSecrets=true`): карта обфускации
   остаётся в архиве. Флаг доступен **только** `ADMIN`/`LEAD` (в standalone/core — локальному
   владельцу), для остальных недоступен; выдача фиксируется в аудите обслуживания
   (`export.created`, деталь `withSecrets: true`). **Такой архив — сам секрет**: он несёт реальные
   секреты других участников проекта. Импорт карту принимает, поэтому архив, собранный с этим
   флагом, импортируется корректно.
3. **Предпросмотр.** `synth project import <archive> --dry-run` — валидирует манифест/формат/
   контрольные суммы и печатает план (проект-источник, целевой проект, число сессий/сообщений,
   workspace) **без записи**.
4. **Импорт.** `synth project import <archive> --yes` — создаёт **новый** проект и **новые** сессии
   (materialization, не `session.requested`, ADR-089/инвариант 15; `status` сессий сбрасывается в
   безопасное). Без `--dry-run` и без `--yes` — отказ. Флаги: `--name <name>` — имя нового проекта
   (по умолчанию — из архива; при коллизии имён авто-имя получает суффикс, а явное `--name` даёт
   ошибку `project-name-conflict`); `--merge-into <projectId>` — импортировать сессии в существующий
   проект (новый проект не создаётся); `--with-workspace` — распаковать `workspace/**` в каталог
   проекта (при отсутствии workspace — авто-имя через provisioning, ADR-075); пути workspace
   проверяются на **realpath-контейнмент** (пре-существующий симлинк внутри workspace не даёт
   записать наружу; ошибка — `invalid-archive`). *Ожидаемо:* новый
   `projectId`, число сессий/сообщений, статус workspace и **маппинг старый id → новый id**.
5. **Что не переносится.** Секреты (в т.ч. карта обфускации — если архив собран **без**
   `--with-secrets`), ключи/токены, привязки событий (ADR-089), расписания,
   service-key/webhook-секреты, project-scope `skills` — инстанс-локальные сущности.
   Импортированные сессии принадлежат локальному пользователю (`local`).
6. **Аудит** ([ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md)): успех
   фиксируется в `{dataDir}/audit/maintenance.jsonl` как `export.created` (детали `projectId`,
   `sessions`, `workspace`, `bytes` и **всегда** `withSecrets: true|false` — был ли выдан архив
   с картой обфускации) и
   `import.applied` (детали `projectId`, `from`, `sessions`, опц. `mergeInto`); в `--dry-run`
   аудит не пишется.

**Лимиты распакованного объёма импорта.** Импорт ограничен не только размером загруженного файла
(HTTP — `storage.maxUploadBytes`, по умолчанию 100 МиБ), но и **распакованным** объёмом архива
(защита от archive-«бомб»): `DEFAULT_PROJECT_IMPORT_LIMITS` (`packages/core/src/projects/portable.ts`) —
**100 000 записей**, **128 МиБ** на одну запись, **2 ГиБ** суммарно. Проверка идёт **в момент чтения**
архива: лимит одной записи сверяется по заголовку tar **до** буферизации содержимого, суммарный — по
сумме объявленных размеров, число записей — по счётчику, поэтому превышение **обрывает разбор**, а не
констатирует факт после распаковки. Превышение → ошибка `invalid-archive` (HTTP 400
`VALIDATION_ERROR`); лимиты переопределяются программно через `ImportProjectOptions.limits` (в CLI и
HTTP флага для этого нет — при превышении проект переносится частями).

**Асимметрия экспорт/импорт.** Экспорт проекта лимитом распакованного объёма **не** ограничен:
архив пишется потоком на диск, распаковывать там нечего. Ограничен **импорт**. Путь
**восстановления бэкапа инстанса** (`synth restore`, `POST /api/v2/maintenance/restore`) — **другой
артефакт** со своей политикой размеров и этими лимитами **не** ограничен: лимит для него выводится
из манифеста бэкапа и остаётся отдельной задачей (ADR-091; запись аудита релиза 0.11.3,
`exceptions[instance-backup-restore-unpack-limits]`).

**Через HTTP API и UI** (те же операции, роуты `/api/v2/projects/:id/export` и
`/api/v2/projects/import`; спека — [API_V2.md](./API_V2.md) §5.8.1). Managed: скачивание —
право чтения проекта (owner/участник/`LEAD`/`ADMIN`), импорт в существующий проект
(`mergeInto`) — право редактирования; `confirm` для импорта **не** требуется (операция
не деструктивна). В скачанном архиве секретов **нет** (карта обфускации вырезана); opt-in
`?withSecrets=true` — только `ADMIN`/`LEAD` (в standalone/core — локальному владельцу), выдача
фиксируется в аудите `export.created` (деталь `withSecrets: true`):

```bash
# Скачать портативный экспорт проекта (owner/участник/LEAD/ADMIN).
curl -OJ 'http://localhost:5000/api/v2/projects/<PROJECT_ID>/export' \
  -H 'Authorization: Bearer <TOKEN>'
# С рабочим каталогом проекта (workspace/**):
curl -OJ 'http://localhost:5000/api/v2/projects/<PROJECT_ID>/export?withWorkspace=true' \
  -H 'Authorization: Bearer <TOKEN>'
# С картой обфускации (секретами) — только ADMIN/LEAD (в core — локальный владелец):
curl -OJ 'http://localhost:5000/api/v2/projects/<PROJECT_ID>/export?withSecrets=true' \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Импортировать архив в новый проект (multipart; имя — опционально).
curl -X POST 'http://localhost:5000/api/v2/projects/import' \
  -H 'Authorization: Bearer <TOKEN>' \
  -F 'file=@<name>.synth-project.tar.gz' -F 'name=Imported project' -F 'withWorkspace=true'
# Импортировать сессии в существующий проект (нужно право редактирования):
curl -X POST 'http://localhost:5000/api/v2/projects/import' \
  -H 'Authorization: Bearer <TOKEN>' \
  -F 'file=@<name>.synth-project.tar.gz' -F 'mergeInto=<PROJECT_ID>'
```

Ответ импорта — `201 {projectId, sessionsImported, messagesImported, workspaceRestored,
idMap}` (маппинг старый id → новый id). Лимит загрузки архива — `storage.maxUploadBytes`
(по умолчанию 100 МиБ; превышение → `413 PAYLOAD_TOO_LARGE`); лимиты **распакованного** объёма —
`DEFAULT_PROJECT_IMPORT_LIMITS` (100 000 записей / 128 МиБ на запись / 2 ГиБ суммарно; превышение →
`400 VALIDATION_ERROR` с кодом `invalid-archive`). Процедуры, секреты и аудит —
как в CLI-контуре выше.

**Экспорт сессии — доступ по чтению, карта обфускации по привилегии.**
`GET /api/v2/sessions/:id/export` отдаёт объект сессии (camelCase, формат publish/fork не
изменён). Право на экспорт = **право на чтение сессии**, а карта обфускации Gateway
(`obfuscationMap`, `messages[].metadata.secrets`) — отдельная привилегия:

- **полный экспорт** (карта и `messages[].metadata.secrets` включены) — **владелец сессии**
  (`ownerId ?? userId`), `ADMIN` и `AUDITOR` (тот же набор привилегий, что у
  `GET /api/v2/sessions/:id/secrets`; `LEAD` — не аудит-роль и карту через выделенный эндпоинт
  не читает);
- **200 с очищенным телом** — прочие читатели сессии (участник проекта `VIEWER`/`EDITOR`,
  владелец проекта, который не владеет сессией, `LEAD`): `obfuscationMap` отсутствует,
  `metadata.secrets` отсутствует (рекурсивно, во всех носителях сообщений сессии), весь остальной
  разговор переносится без изменений; очистка — на копии, сохранённая сессия не меняется;
- **403 `FORBIDDEN`** — нет доступа на чтение сессии (посторонний); сессии нет → 404
  `NOT_FOUND`; rate limit 10/60 c → 429 `RATE_LIMITED`.

**Почему очистка, а не 403.** Гибридный publish/fork переносит сессии проекта **токеном
пользователя** (`forkProjectToLocal` → `remoteClient.exportSession` по каждой сессии проекта):
запрет 403 сломал бы перенос проекта для обычного участника. Очистка сохраняет фичу и не
выпускает секреты — карта не покидает инстанс. Очищенный экспорт остаётся валидным payload'ом
переноса: `POST /api/v2/sessions/import` его принимает (карты в импортированной сессии не
будет, разговор переносится полностью).

**Контекст хранения инстанса.** Экспорт и импорт проекта (`GET /api/v2/projects/:id/export`,
`POST /api/v2/projects/import`) идут через `StorageContext` инстанса (ADR-096), а не через
собственный файловый контекст: на `storage.backend=postgres` скачивание архива раньше отдавало
404 для всех БД-проектов, а импорт уходил в файловое хранилище (split-brain).

## Миграции схемы

**Цель:** привести данные к текущей версии схемы; ожидаемый результат — `meta.json` с актуальным
`schemaVersion`, `synth doctor` без `fail`/`warn` по `schema`.

1. **Автоматика на старте.** При запуске инстанса, если `{dataDir}/meta.json` отстаёт, автоматически
   создаётся **страховочная копия** в `{dataDir}/backups/synth-pre-migrate-<stamp>.tar.gz`, затем
   pending-миграции применяются под межпроцессным локом. Без копии миграции **не выполняются**
   (fail-closed).
2. **Вручную:** `synth migrate --dry-run` (план), затем `synth migrate --yes` (применение). Без
   `--dry-run` и без `--yes` — отказ.
3. **Данные новее версии.** Если `meta.schemaVersion` **больше** ожидаемого — старт и `synth migrate`
   отказываются («обновите Synth»): понижение версии не мигрирует данные назад. **Обновите пакет**, а не
   данные (см. «Обновление и откат»).
4. Идемпотентность: повторный запуск ничего не ломает (миграции с маркером — no-op).
5. *Ожидаемо:* печать текущей/ожидаемой версии, списка применённых миграций и числа обновлённых записей.

## PostgreSQL как backend хранения (`storage.backend=postgres`)

**Цель:** эксплуатировать инстанс с БД-backend'ом ([ADR-096](./arch_decisions/adr-096-storage-layer.md),
[ADR-097](./arch_decisions/adr-097-storage-provider-class.md), [ADR-097](./arch_decisions/adr-097-storage-provider-class.md));
ожидаемый результат — `synth doctor` без `fail` по `db-connection`/`db-schema`, сервис отвечает на `GET /health`
со `status: healthy`. Конфиг — [CONFIGURATION.md](./CONFIGURATION.md) («PostgreSQL»); драйвер и схема БД —
`packages/storage-postgres/AGENTS.md`.

Включается значением `storage.backend: postgres` (env `SYNTH_STORAGE_BACKEND`); параметры — секция
`storage.postgres` + env `SYNTH_POSTGRES_*`, пароль — env `SYNTH_POSTGRES_PASSWORD` или файл
`{dataDir}/secrets/postgres-password` (в `config.yaml` не хранится). Драйвер подключается core динамически;
драйвер `pg` и пакет `@itphx/synth-storage-postgres` входят в комплект `@itphx/synth`.

1. **Схема БД — отдельно от `meta.json`.** У драйвера **свой** контур версионирования: таблица
   `synth_schema_migrations` в схеме драйвера, миграции — инлайн-SQL. Это не `meta.json`/`synth migrate`
   из ADR-092 (тот контур — про файловый периметр). Схема применяется при сборке контекста (режим `apply`);
   режим DBA — `assert` (только проверка, без применения); `skip` — только подключение (диагностика/CLI,
   управляющие миграциями сами).
2. **`synth migrate`.** На `backend=postgres` команда применяет/выравнивает **SQL-схему драйвера**
   (создание схемы, применение миграций по возрастанию версии под advisory-локом). **Fail-closed**, если
   версия схемы в БД **новее** ожидаемой (`STORAGE_POSTGRES_SCHEMA_TOO_NEW`) — старт/миграция отказываются
   («обновите Synth»), назад данные не мигрируются. Если схема **отстаёт** — `STORAGE_POSTGRES_SCHEMA_OUTDATED`
   (лечится применением миграций). *Ожидаемо:* схема на актуальной версии; повторный прогон — no-op.
3. **`synth doctor`.** При `backend=postgres` файловые проверки данных помечаются `skipped`
   («неприменимо (backend=postgres)»), добавляются `db-connection` (реальная проба: latency/ошибка) и
   `db-schema` (текущая vs ожидаемая версия). Ошибка/исключение пробы → `fail`. Прочие проверки
   (`master-key`, `secrets-permissions`, `locks` — файлового периметра) сохраняются.
4. **`synth backup`.** Архив снимает **каталог данных** (файловый периметр); **данных БД в нём нет** —
   в манифест пишется `storageBackend: postgres` и выводится предупреждение о неполноте архива. Данные БД
   бэкапьте средствами СУБД: `pg_dump`/`pg_basebackup`/pgBackRest, PITR по WAL. Для согласованного среза
   останавливайте сервис (или используйте снапшот тома); `--live` полноты БД не гарантирует.
   **Полный бэкап БД-режима — две процедуры:** (1) дамп/снапшот БД и (2) архив тома (`synth backup` или
   снапшот PVC). В том входят и байты blob-хранилища (`{dataDir}/blobs`: вложения сообщений, артефакты
   прогонов, содержимое instance-скиллов, логи процессов) — без них восстановленные сообщения и прогоны
   потеряют файлы (ссылки в БД останутся, объектов не будет).
5. **`synth restore`.** Восстанавливает каталог данных (файловый периметр) — БД это **не** трогает.
   Порядок: остановить сервис → восстановить БД (`pg_restore`/PITR) → при необходимости `synth restore` для
   файлового периметра (**включая `blobs`**) → `synth doctor`. Оба периметра — к одному моменту времени;
   если схема БД отстаёт — `synth migrate`.
6. **`synth uninstall --purge-db`.** По умолчанию данные **БД не удаляются** (команда об этом сообщает).
   Удаление схемы БД — только явным `--purge-db`, который осмыслен **только** при `storage.backend=postgres`
   (иначе — ошибка, fail-closed) и требует `--purge` и `--yes`; выполняется `DROP SCHEMA … CASCADE`
   (необратимо).
7. **Том и блобы.** По умолчанию блобы лежат на основном томе — `{dataDir}/blobs` (`backend.persistence`,
   `ReadWriteOnce` при одной реплике). Отдельный блоб-том — опция чарта `backend.blobs.enabled`
   (второй PVC `synth-backend-blobs` или `blobs.existingClaim`, свой `accessMode`; по умолчанию `false`),
   монтируется в `<dataDir>/blobs`. При
   `backend.replicaCount > 1` том с блобами обязан быть **`ReadWriteMany`** (как общий workspace
   исполнителя, ADR-077): иначе реплики видят разные вложения и артефакты; чарт в этом случае падает
   на рендере, если `accessMode` тому не `ReadWriteMany`
   ([ADR-116](./arch_decisions/adr-116-instance-state-and-blob-ports.md)). Байты **не** переносятся
   `synth storage migrate` — при смене backend'а том остаётся тем же.

### Недоступная БД (старт и работа)

**Цель:** понять, что сервису нужна БД, и вернуть его в норму
([ADR-098](./arch_decisions/adr-098-storage-degraded-recovery.md), A1).

- **На старте.** Если выбран `postgres`, а БД недоступна, сервис **ждёт** её с backoff
  (`500 → 8000` мс) в бюджете `storage.postgres.startupWaitMs` (env
  `SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS`, дефолт 60 с, `0` — без ожидания) и затем **падает** с кодом
  **69** (`EX_UNAVAILABLE`). В логе — строка на попытку и итог `[storage] БД недоступна после X с (K попыток): …`.
  Неявного файлового фоллбека больше нет — UI не откроется на «пустом инстансе».
- **Кто поднимает.** Супервизор: `synth service install` (`Restart=on-failure`, `StartLimitIntervalSec=0`,
  `RestartSec=10`), `dev.sh` (перезапуск на 69 и 75), docker (`restart: unless-stopped` + healthcheck),
  k8s (CrashLoopBackOff). Когда БД появляется, очередной заход стартует нормально — без ручных действий.
- **Что видит пользователь.** Пока процесс падает/перезапускается — экран «сервер не отвечает/запускается»
  с подсказками (журнал, `synth doctor`, `docker compose ps`).
- **Режим восстановления (явный).** `synth serve --recovery` (env `SYNTH_STORAGE_RECOVERY=1`) поднимает
  **read-only** инстанс на `storage.fallbackDir`: мутации → `503 STORAGE_DEGRADED_READONLY`, доступ —
  администраторам, реестр тулов — только безопасные (`skill`, `web_fetch`, `web_search`). Диагностика:
  `GET /health` (`status: degraded`, `storage.recovery: true`), `GET /api/v2/storage/status` (проба исходной БД
  + подсказка). Выход — поднять БД и перезапустить **без** `--recovery`.
- **Данные восстановления не переносятся** в БД автоматически: каталог `storage.fallbackDir` —
  диагностический, его содержимое не сливается с боевыми данными.
- **Fail-closed.** Ошибки конфигурации/кред, отсутствие зависимости (`pg`), незагружаемый драйвер и «схема
  новее» не ретраятся и не маскируются фоллбеком — старт останавливается сразу.
- **Скилл `synth-storage-recovery`.** Встроенный скилл-рунбук (`$synth-storage-recovery`): диагностика, классификация
  причины, лечение, что доступно в деградации, возврат в норму. Доступен и в норме, и в аварийном режиме.

### БД пропала у работающего инстанса (A2)

**Цель:** быстро понять, что запросы падают не «просто так», а из-за БД, и вернуть связь.

- **Как выглядит.** Первая ошибка соединения переводит инстанс в состояние `disconnected`: запросы отдают
  `503 STORAGE_UNAVAILABLE`, в логе — одна строка `[storage] связь с БД потеряна: <причина>`, в UI — баннер
  «связь с БД потеряна, переподключаемся» (мутации блокированы, чтение в UI остаётся на уже загруженных данных).
- **Как узнаёте вы.** Метрики `synth_storage_state{state="disconnected"}` = 1,
  рост `synth_storage_connection_failures_total`, `synth_storage_last_ok_age_seconds`;
  `/health` → `storage.state='disconnected'`, `storage.since`, `storage.lastOkAt`; событие шины `storage.state`
  (доходит и до обычных пользователей — плашку видит каждый).
- **Как восстанавливается.** Фоновая проба `SELECT 1` раз в 15 с: как только БД отвечает — состояние `ok`,
  событие в UI, таймер рестарта сбрасывается (строка `[storage] связь с БД восстановлена через …`).
- **Если не восстанавливается.** Через `storage.lostConnectionRestartAfterMs` (дефолт 120 с) процесс
  перезапускается с кодом **69** и поднимается супервизором — чистый старт без «полуживого» состояния
  (на старте действует уже ожидание БД в бюджете `storage.postgres.startupWaitMs`). При
  `SYNTH_RESTART_MODE=disabled` рестарта не будет — исправьте причину и перезапустите вручную.
- **Что проверить.** Контейнер/сервис Postgres (`docker compose ps`, `systemctl status`), сеть до БД (TLS/прокси —
  ADR-099), лимиты соединений и `idle_in_transaction_session_timeout`, диск (место под WAL), `synth doctor`.
- **Ошибка пула `pg`** (простаивающее соединение, напр. `57P01`) больше не роняет процесс: она логируется
  (`[pg] ошибка соединения пула …`) и участвует в детекте обрыва.

## Перенос данных между backend'ами (`synth storage migrate`)

**Цель:** перевести инстанс между физическими backend'ами хранения (`file` ↔ `postgres`)
идемпотентно, через доменные порты ([ADR-096](./arch_decisions/adr-096-storage-layer.md)),
не потеряв данные и сохранив возможность отката. Ожидаемый результат — данные перенесены
(счётчики `copied`/`skipped` сходятся с периметром источника), сервис стартует на целевом
backend'е (`GET /health` → `healthy`, `synth doctor` без `fail`), новые записи идут в цель, а
файловые данные остаются **вторым уровнем отката**.

```bash
synth storage migrate --to postgres [--dry-run|--yes]                       # file → postgres
synth storage migrate --to file --target-data-dir <path> [--dry-run|--yes]  # postgres → file (откат)
```

Копирование идёт **только через доменные порты** (`StorageContext`): сущность читается доменным
методом источника и пишется методом цели, перед записью наличие проверяется по стабильному
id/ключу/метке — повторный прогон ничего не дублирует. Без `--dry-run` и без `--yes` — отказ.
Успех/провал пишутся в `{dataDir}/audit/maintenance.jsonl` (`migrate.applied`/`migrate.failed`,
[ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md)); `--dry-run` аудит не пишет.

Описание флагов — в `--help`; параметры БД и `storage.degradedMode` — [CONFIGURATION.md](./CONFIGURATION.md)
(§«Backend хранения», §«PostgreSQL», §«Деградированный режим»); контракт и схема драйвера —
`packages/storage-postgres/AGENTS.md`. Dev-специфика (контейнер PostgreSQL, креды, бэкапы) —
[DEVELOPMENT.md](./DEVELOPMENT.md).

### Предусловия

1. **Целевая БД доступна.** Для `--to postgres` — сервер БД поднят, база и роль созданы,
   драйвер `@itphx/synth-storage-postgres` и `pg` установлены (входят в комплект `@itphx/synth`).
   Схему БД создаёт сама команда (режим `apply`).
2. **Цель адресуется через env, а не через `config.storage`.** Параметры БД-цели задайте
   переменными окружения — `SYNTH_POSTGRES_HOST`/`_PORT`/`_DATABASE`/`_USER`/`_PASSWORD`
   (или `SYNTH_POSTGRES_DSN`); **пароль** — только env `SYNTH_POSTGRES_PASSWORD` либо файл
   `{dataDir}/secrets/postgres-password` (в `config.yaml` не хранится, инвариант 13).
   Пока перенос не завершён, секцию `storage.backend` в конфиге менять **не нужно** — иначе
   изменится и источник.
3. **`SYNTH_STORAGE_BACKEND` при вызове не выставлять.** Источник резолвится из конфига/env
   (`resolveStorageBackend`), цель задаётся **только** флагом `--to`. Если источник и цель
   совпадут, команда откажет: «источник и цель совпадают … цель задаётся `--to`».
4. **Остановить сервис** (offline-перенос): параллельная запись в файлы разъедется с БД.
   Контейнер/сервер PostgreSQL останавливать **не нужно**.
5. **Снять бэкап** файлового периметра (см. «Порядок») — это страховка и второй уровень отката.
6. **Файловые данные не удалять** — до подтверждённой сверки и работы на БД они остаются
   полноценным откатом.

### Порядок переноса

1. **Остановите сервис** и дождитесь освобождения портов. В dev это процессная группа `dev.sh`
   (см. [DEVELOPMENT.md](./DEVELOPMENT.md)); в managed — штатная остановка пода/юнита.
   *Ожидаемо:* сервис не пишет, порты свободны.
2. **Бэкап файлового периметра.** `synth backup --out <dataDir>/backups --data-dir <dataDir>`.
   Архив — с `manifest.json` (в нём `backend: file`), числом записей и `sha256`. Каталог
   `backups/` **не** удаляйте; файлы `sessions/`/`projects/` в `{dataDir}` не трогайте.
   *Ожидаемо:* путь архива, размер, число записей, контрольная сумма.
3. **Dry-run.** `synth storage migrate --to postgres --data-dir <dataDir> --dry-run` — печатает
   счётчики `copied`/`skipped` по сущностям **без записи**. Сверьте ключевые числа (`sessions`,
   `projects`, сообщения) с файловым периметром **до** применения.
4. **Применить.** Тот же вызов с `--yes`: `synth storage migrate --to postgres --data-dir <dataDir> --yes`.
   *Ожидаемо:* отчёт `copied`/`skipped` по сущностям и предупреждения о новых id подписок/расписаний/
   SSH-ключей (см. «Ограничения и fail-closed»). Ключи доступа (`serviceKeys`, `eventApiKeys`)
   переносятся как есть — уже выданные токены продолжают работать.

### Сверка результата (вне отчёта команды)

Проверьте перенос **независимо** от собственного отчёта команды:

```bash
# 1) Объёмы в БД (значения — пример; сверьте со своим периметром).
psql "host=127.0.0.1 port=5432 dbname=<db> user=<user>" -c \
  'select (select count(*) from sessions) sessions, (select count(*) from messages) messages, (select count(*) from projects) projects;'

# 2) Doctor на целевом backend'е: файловые проверки данных помечаются
#    skipped («неприменимо (backend=postgres)»), добавлены db-connection/db-schema.
SYNTH_STORAGE_BACKEND=postgres synth doctor --json
```

*Ожидаемо:* в БД — таблицы схемы драйвера, счётчики совпадают с dry-run/периметром; `doctor` →
`ok: true`, `db-connection: ok`, `db-schema: ok`, файловые проверки `skipped`.

> **Известное наблюдение.** `synth doctor` в режиме `postgres` может печатать предупреждения
> прогрева портов (`прогрев порта '…' не удался: пул недоступен`) при общем `ok: true` и
> `db-connection: ok`. На работоспособность это не влияет — пул поднимается к моменту реальной
> пробы; предупреждение ожидаемо.

### Закрепление режима

1. Пропишите целевой backend в конфиг инстанса (для dev — `packages/backend/config.yaml`, файл
   untracked/gitignored; пароль в нём **не** хранится):

   ```yaml
   storage:
     backend: postgres
     postgres: { host: 127.0.0.1, port: 5432, database: synth, user: synth }
   ```

2. **Рекомендуется `storage.degradedMode: halt`** для БД-режима: при `fallback-file` (дефолт)
   сервис **молча** поднимется на файловом фоллбеке и данные разъедутся (см. ниже). Смена
   режима — стартовая настройка, применяется при рестарте.

### Верификация после старта

1. **Health.** `GET /health` → `healthy` (не `degraded`).
2. **Логи.** В `tmp/backend.log`/`tmp/core.log` (dev) нет блока `[storage] ⚠️ PostgreSQL недоступен …`.
3. **Объёмы по API.** `GET /api/v2/sessions` / `GET /api/v2/projects` отдают ожидаемые числа.
   *Ожидаемо (пример):* список сессий может быть **меньше** числа строк в БД, если часть сессий
   архивирована (`archivedAt`/`expiresAt`) — `listSessions` по умолчанию исключает архив. Это норма,
   а не потеря.
4. **Запись действительно в БД.** Выполните **безопасную мутацию** (например,
   `PUT /api/v2/settings/workspace` с текущим значением) → 2xx; запись видна в БД, а `mtime`
   файлов `{dataDir}/settings.json` и `{dataDir}/sessions/*` **не** меняется.

### Откат

- **Возврат к файлам без переноса БД→файл.** Уберите секцию `storage` (или `storage.backend`)
  из конфига → рестарт → снова файловый backend. Данные в `{dataDir}` не тронуты (перенос их
  **не** удаляет), поэтому файловое состояние остаётся рабочим.
- **Перенос изменений из БД обратно.** Возможен, но в **свежий** каталог, чтобы не смешивать:
  `synth storage migrate --to file --target-data-dir <пустой каталог> --data-dir <dataDir> --yes`.
  Если целевой каталог уже содержит данные, команда предупредит, что существующие записи
  **не перезаписываются** (пропускаются). Затем укажите файловый backend/`--data-dir` и
  перезапустите сервис.
- **Полный откат через бэкап** — `synth restore` (см. «Восстановление»); для БД-режима данные БД
  восстанавливаются средствами СУБД (`pg_restore`/PITR), а `synth restore` — только файловый периметр.

### Ограничения и fail-closed

**Что переносится:** `sessions` (с `messages`/`references`/`checkpoints`/`stickyNotes`), `projects`
(с `members`), `profiles`, `settings`, `defaults`, `providers`/`models`/`agents`, события
(`eventBindings`/`eventRoutes`/`eventApiKeys`/`eventJournal`/`identityClaims`), `schedules`/`jobs`,
`webhooks`/`webhookDeliveries`, `sshKeys`, `serviceKeys`, `mcpRegistry`, `skillBundles`, **`skills`**
(instance-скиллы: заголовок и содержимое — через порт), **`contextFiles`** (пользовательские файлы
контекста/промптов: `user`/`role` и override системных), **`packs`** (реестр установок пакетов
расширений), **`pipelines`** (legacy-пайплайны ADR-100: определения и экземпляры), `maintenanceAudit`
(четыре последних порта переведены в SQL — [ADR-116](./arch_decisions/adr-116-instance-state-and-blob-ports.md)).
Ключи доступа (`serviceKeys`/`eventApiKeys`) переносятся **как есть**: сохраняются `id`, `prefix` и
at-rest sha256-хеш, поэтому токены, выданные до миграции, продолжают работать (регрессия
«401 после миграции» исправлена; см. «Service-key: перенос и легаси-восстановление»).

**Что НЕ переносится (честные ограничения):**

- **signing-секреты `webhooks` перевыпускаются** (шифруются мастер-ключом цели и на запись не
  отдаются): создаётся **новая** подписка с **новым** секретом (метаданные сохраняются), о чём
  выводится предупреждение;
- `schedules`/`webhooks`/`sshKeys`/`mcpRegistry` получают **новые `id`** (порт `create`/`add` их
  генерирует; привязки по id переезжают как есть);
- `identityClaims` и `dedup` — транзиентные/инстанс-локальные (окно идемпотентности событий живёт
  минуты) — не переносятся;
- `blobs` (байты вложений, артефактов прогонов, содержимого скиллов и логов процессов) — **файловый по
  конструкции** в обоих backend'ах: байты живут на томе (`{dataDir}/blobs`), в БД — только `blob_refs`;
  переносить нечего, `synth storage migrate` их не трогает **никогда**
  ([ADR-116](./arch_decisions/adr-116-instance-state-and-blob-ports.md)). Содержимое скиллов
  переезжает **вместе с портом `skills`** (метаданные — в SQL, тело — в тот же blob-стор, который общий
  для обоих backend'ов), отдельной сущности «blobs» в отчёте нет;
- файловый периметр вне портов — `blobs/` (байты: вложения, артефакты, содержимое скиллов, логи
  процессов), `skill-bundles/`, `audit/*.jsonl`, `meta.json`, `workspaces/`, `secrets/` (`master.key`,
  `postgres-password`, `ssh-keys/`), `auth/`, `gateway/`, `security/` — остаётся файловым по конструкции
  (ожидаемо, не потеря данных); копируется/переносится
  отдельно ([ADR-091](./arch_decisions/adr-091-backup-restore-transfer.md)/[ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md)).

**Fail-closed (перенос отменяется с ошибкой — данные не пишутся):**

- **цель недоступна** — сборка целевого контекста ушла в файловый фоллбек (`target.kind ≠ --to`):
  команда откажет, чтобы не записать данные в чужой каталог (`fallbackDir`) с отчётом об успехе;
- **схема БД новее драйвера** (`STORAGE_POSTGRES_SCHEMA_TOO_NEW`) — «обновите Synth», назад данные
  не мигрируются;
- **нет драйвера/`pg`** (`STORAGE_BACKEND_UNAVAILABLE`/`…DEPENDENCY_MISSING`) — команда/старт
  останавливаются (деградация не маскирует отсутствие зависимости);
- ошибка конфигурации/кред (`STORAGE_POSTGRES_CONFIG_INVALID`), в т.ч. TLS-параметры в DSN
  ([CONFIGURATION.md](./CONFIGURATION.md) §«TLS соединения с PostgreSQL»).

### Недоступная БД — ожидание вместо тихого фоллбека (A1)

Неявного файлового фоллбека **больше нет**: если БД после переключения недоступна, сервис ждёт её в
бюджете `storage.postgres.startupWaitMs` (дефолт 60 с) и затем завершается кодом **69** — процесс
поднимает супервизор (systemd/docker/k8s/`dev.sh`). Поэтому сценария «молча поднялся на
`{dataDir}/fallback` и данные разъехались» нет; ключ `storage.degradedMode` устарел (warn + игнор).
Аварийная read-only диагностика — явный `synth serve --recovery` (`SYNTH_STORAGE_RECOVERY=1`); порядок
действий — раздел «Недоступная БД (старт и работа)» выше и встроенный скилл `synth-storage-recovery`.

## Аналитика: пересборка роллапов (`synth analytics rebuild`)

**Цель:** идемпотентно пересобрать суточные роллапы аналитики (`usage`/`activity`)
из уже накопленной истории инстанса — после включения аналитики на существующем
инстансе, восстановления из бэкапа, переноса между backend'ами или расхождения
счётчиков. Роллапы — **производные** данные: регулярная работа команду не требует
(запись идёт на лету), повторный прогон безопасен.

```bash
synth analytics rebuild [--from <YYYY-MM-DD>] [--dry-run] [--yes] [--json] \
  [--data-dir <path>] [--config <path>] [--home <path>]
```

- `--from <date>` — начало окна **включительно** (сутки UTC, `YYYY-MM-DD`);
  по умолчанию — вся история. Конец окна всегда — сегодня (UTC).
- `--dry-run` — только расчёт и сводка, порт не вызывается (ничего не пишется).
- `--yes` — подтверждение перезаписи агрегатов. **Без `--yes` и без `--dry-run` —
  отказ** (код выхода 1), паттерн ADR-091/ADR-092.
- `--json` — сводка в JSON, включая пересчитанные бакеты (`rows`).
- `--data-dir`/`--config`/`--home` — стандартные пути инстанса ([ADR-079](./arch_decisions/adr-079-local-home-independent-instances.md));
  хранилище собирается под выбранный `storage.backend` (file/memory/postgres) и
  закрывается в `finally` (пул PG). Схему БД команда **не** мигрирует — это контур
  `synth migrate`.

**Источники и политика согласования.** «Сообщения — истина, аудит — дополнение»:

- `usage` — сохранённые сообщения: токены, модель, агент, длительность и стоимость
  (`metadata.cost_usd`/`metadata.cost_currency`, ADR-070 §2.6); сутки — UTC-день
  `createdAt`, оси — `user`/`project` сессии и `model`/`agent` сообщения. Сессии
  саб-агентов учитываются своими сообщениями (двойного счёта нет), скрытые
  tool-chain сообщения пропускаются — паритет с точкой записи при сохранении ответа.
- `activity` — история сессий: `sessions_created`/`sessions_archived` (жизненный
  цикл), `messages_user`/`messages_assistant`/`messages_tool` (персист сообщений),
  `tool_calls` (по `toolCalls` сообщений), `turns` (сессии с
  `sessionOrigin='subagent'`), `errors`/`aborts` (по `metadata.status` ответа).
- **Журнал LLM Gateway** (`{dataDir}/audit/llm-gateway.jsonl`, ADR-036) —
  дополнение, не второй независимый итог: журнал не несёт осей `project`/`agent` и
  заполняется не для каждого запроса. На ключ `(day, user, model)` считается только
  **положительная разница** `max(0, аудит − сообщения)` по `input_tokens`,
  `output_tokens` и стоимости в USD; отрицательная не вычитается, добавка пишется
  без осей `project`/`agent` и не увеличивает `requests`/`messages`.
- **`computeSessionStats`** — только диагностика: расхождения фиксируются в сводке
  (`statsMismatched`/`warnings`), но суммы не правятся (stats рекурсивно включает
  саб-агентов и пересчитывает стоимость по текущим ценам).
- **`decision` не пересобирается** (источник — in-memory снимок `decisionMetrics`,
  истории нет), **`prompt`** — проекция `usage` на чтении (пересобирать нечего).

**Идемпотентность.** Бакеты за окно считаются целиком в памяти и записываются портом
через `set` — точная перезапись по ключу `(family, day, dimensions)`; `increment` в
бэкфилле не используется. Повторный прогон даёт те же значения и не удваивает
счётчики. Ключи, у которых больше нет источника (например, удалённые сессии), **не
удаляются** — их убирает retention-прунер (`analytics.retentionDays`).

**Порядок.**

1. **Остановите запись или выберите окно низкой активности.** Пересборка пишет
   бакеты точной перезаписью; параллельные живые инкременты за тот же ключ могут
   быть перетёрты. На файловом backend команда перезаписывает общий JSON-файл
   `{dataDir}/analytics/rollups.json` — параллельная запись нежелательна.
2. **Dry-run:** `synth analytics rebuild --dry-run` (или с `--from`) — сверьте
   `sessions`, `messages`, `auditEntries`, `auditGaps`, `buckets` и предупреждения.
3. **Применить:** тот же вызов с `--yes`.
4. **Проверить идемпотентность:** повторите `--dry-run` — числа `buckets`/`rows`
   должны совпасть; отчёты — `GET /api/v2/analytics/{usage,activity}` ([API_V2.md](./API_V2.md) §5.32).

**Ограничения.**

- Отдельного аудита в журнал обслуживания команда **не пишет** (`maintenance.jsonl`
  не пополняется) — факт прогона фиксируйте в задаче/журнале эксплуатации.
- Пересборка **не восстанавливает** `decision` и не меняет `prompt` (см. выше).
- Ручная правка `rollups.json` запрещена (инвариант 2: только через порт); откат
  данных аналитики — только пересборка из истории или восстановление архива
  (ADR-091), retention удаляет старые сутки по окну.
- В деградированном режиме хранилища команда работать не должна: сначала
  восстановите backend ([ADR-098](./arch_decisions/adr-098-storage-degraded-recovery.md)).

## Миграция хранилища в Kubernetes (K3s/Fleet)

**Цель:** перевести managed-инстанс (Helm-релиз в K3s/Fleet, файловый backend на PVC) на
PostgreSQL, не потеряв данные и сохранив рабочий откат. Общая механика переноса — что копируется,
что перевыпускается, какие ошибки fail-closed — в разделе «Перенос данных между backend'ами
(`synth storage migrate`)» выше; здесь только managed-специфика: как это делается Job'ами на PVC,
как переключается режим в чарте, как чистится PVC и как откатываться. Процесс проверен на
test-инстансе 2026-10-17 (итог: `healthy`, `doctor` без `fail`, счётчики сошлись, освобождено ~14 МБ).

Значения ниже — фактические для test-среды; для другой среды подставьте свои (хост/база/роль,
релиз, PVC, namespace).

| Компонент | Значение (test) |
|---|---|
| Кластер / namespace | K3s (Rancher Fleet), `synth` |
| Релиз / чарт | `synth-test`, чарт `synth` из Helm-реестра Gitea (`git.itphx.ru/api/packages/itphx/helm`, публичный — анонимное чтение) |
| PVC | `synth-backend-data` → `/var/synth/data` (RWO, одна нода) |
| Целевая БД | `box.itphx.loc:5432`, база `synth_test`, роль `synth` (PostgreSQL 15) |
| Секрет с паролем | `synth-secrets` (SealedSecret), ключ `SYNTH_POSTGRES_PASSWORD` |

### Предусловия

1. **Кластер достукивается до БД.** Проверьте TCP из пода, а не «с машины админа»:

   ```bash
   kubectl -n synth exec deploy/synth-backend -- node -e "
   const net = require('node:net');
   const s = net.connect(5432, 'box.itphx.loc', () => { console.log('TCP OK'); s.end(); });
   s.on('error', (e) => { console.error('TCP FAIL', e.message); process.exit(1); });"
   ```

   *Ожидаемо:* `TCP OK`. Если нет — сначала сеть/фаервол/`NetworkPolicy`, миграцию не начинать.
2. **Роль умеет логиниться.** `NOLOGIN` даёт `FATAL: для роли "synth" вход запрещён` — это **не**
   «неверный пароль»: пароль проверяется позже, поэтому сообщения разные. Симптом «неверный пароль»
   при заведомо верном пароле — повод проверить именно `LOGIN`/`pg_hba`, а не перевыпускать пароль.
3. **База создана и пуста** — либо уже содержит схему драйвера нужной версии (`synth_schema_migrations`).
   Схему создаёт сама команда (режим `apply`); «схема новее драйвера» — fail-closed (см. выше).
4. **Пароль — только в Secret** (инвариант 13), не в `values.yaml` и не в аргументах Job'а. Если
   SealedSecret перезапечатывался (добавлялся третий ключ), **после применения сверьте sha256
   остальных ключей** (OIDC-секрет, ключ провайдера) со значениями **до** перезапечатывания:
   утилита не должна была их изменить, иначе сломается вход в UI. Пример сверки:

   ```bash
   kubectl -n synth get secret synth-secrets -o jsonpath='{.data.SYNTH_OIDC_CLIENT_SECRET}' \
     | base64 -d | sha256sum
   ```

5. **Драйвер есть в образе.** Проверяется резолвингом из каталога core (см. «Артефакты и деплой»).
6. **Снят бэкап** (см. «Бэкап») — это страховка и второй уровень отката.

### Артефакты и деплой

Для test-среды используется процедура «X.Y.Z-N»: версия приложения не бампается, перезаписывается
тег образа, версия чарта автоинкрементится (`0.10.3` → `0.10.3-2`). Собирает и публикует
`synth-deploy`:

```bash
cd synth-deploy
GITEA_USER=<user> GITEA_TOKEN=<token> ./scripts/build-and-publish.sh --app-version 0.10.3 --dry-run
GITEA_USER=<user> GITEA_TOKEN=<token> ./scripts/build-and-publish.sh --app-version 0.10.3
```

- Скрипт обновляет **только строки с маркером `# sync:`** в `test/values.yaml` (пиннинги образа и
  версии чарта) — остальной текст файлов не трогается.
- Публикуются **оба** чарта (`synth` и `synth-gateway-telegram`), даже если менялся только `test/`.
- Реестр Gitea регенерирует `index.yaml` с задержкой: если чарта «нет», повторите запрос через
  30–60 с, а не пересобирайте.
- **Без бампа версии откат образа дорогой:** старый digest после перезаписи тега из реестра не
  тянется. Откат — только пересборка из предыдущего коммита `synth` (или re-tag+push из локального
  кэша). Для «настоящих» релизов поэтому и нужен бамп версии.

**Проверка драйвера в образе.** `pnpm deploy` кладёт опциональные зависимости в `.pnpm`, поэтому
`ls /app/node_modules/@itphx/` даёт **ложноотрицательный** результат. Единственная надёжная проверка —
резолвинг из каталога core:

```bash
docker run --rm --entrypoint sh git.itphx.ru/itphx/synth-backend:0.10.3 -c \
  'cd /app/node_modules/@itphx/synth-core && node --input-type=module -e "await import(\"@itphx/synth-storage-postgres\")"'
```

*Ожидаемо:* пустой вывод, код возврата 0. `ERR_MODULE_NOT_FOUND` — драйвера в образе нет,
переключение режима даст fail-closed на старте.

**Обязательный `rollout restart`.** В чарте нет checksum-аннотации пода, поэтому при **неизменном
теге** `helm upgrade` поды не перекатывает. Сверяйте `imageID` до и после:

```bash
kubectl -n synth get pod -l app.kubernetes.io/name=synth-backend -o jsonpath='{..imageID}{"\n"}'
kubectl -n synth rollout restart deploy/synth-backend
kubectl -n synth rollout status deploy/synth-backend
```

### Бэкап

PVC — `ReadWriteOnce`, поэтому архив снимается при **остановленном** backend: иначе получится
несогласованный срез.

1. Остановите backend и дождитесь удаления пода:

   ```bash
   kubectl -n synth scale deploy/synth-backend --replicas=0
   kubectl -n synth wait --for=delete pod -l app.kubernetes.io/name=synth-backend --timeout=120s
   ```

2. Job с образом backend, тем же PVC и `restartPolicy: Never`:

   ```yaml
   ---
   # Бэкап файлового периметра Synth на PVC перед миграцией storage backend file → postgres.
   # Запускается при остановленном backend (deploy/synth-backend --replicas=0), т.к. PVC
   # synth-backend-data — ReadWriteOnce и архив должен быть консистентным.
   # Пароль БД не нужен: команда работает только с файловым dataDir.
   apiVersion: batch/v1
   kind: Job
   metadata:
     name: synth-backup-0-10-3
     namespace: synth
     labels:
       app.kubernetes.io/name: synth
       app.kubernetes.io/component: maintenance
       app.kubernetes.io/instance: synth-test
   spec:
     backoffLimit: 0
     ttlSecondsAfterFinished: 3600
     template:
       metadata:
         labels:
           app.kubernetes.io/name: synth
           app.kubernetes.io/component: maintenance
           app.kubernetes.io/instance: synth-test
       spec:
         restartPolicy: Never
         imagePullSecrets:
           - name: git.itphx.ru
         securityContext:
           runAsUser: 1000
           runAsNonRoot: true
           fsGroup: 1000
         containers:
           - name: backup
             image: git.itphx.ru/itphx/synth-backend:0.10.3
             imagePullPolicy: Always
             command:
               - node
               - /app/node_modules/@itphx/synth-core/dist/main.js
               - backup
               - --out
               - /var/synth/data/backups
               - --data-dir
               - /var/synth/data
             resources:
               requests:
                 cpu: 100m
                 memory: 128Mi
               limits:
                 cpu: "1"
                 memory: 512Mi
             volumeMounts:
               - name: data
                 mountPath: /var/synth/data
         volumes:
           - name: data
             persistentVolumeClaim:
               claimName: synth-backend-data
   ```

3. Запустите и дождитесь завершения:

   ```bash
   kubectl -n synth apply -f job-backup.yaml
   kubectl -n synth wait --for=condition=complete job/synth-backup-0-10-3 --timeout=10m
   kubectl -n synth logs job/synth-backup-0-10-3
   ```

4. Заберите архив и сверьте контрольную сумму. Копию оставьте **и** на PVC (`backups/`), и локально:

   ```bash
   POD="$(kubectl -n synth get pod -l job-name=synth-backup-0-10-3 \
     -o jsonpath='{.items[0].metadata.name}')"
   kubectl -n synth cp "$POD:/var/synth/data/backups/<archive>.tar.gz" ./<archive>.tar.gz
   sha256sum ./<archive>.tar.gz
   ```

*Ожидаемо:* путь архива, размер, число записей и `sha256` в логе совпадают с локальной копией.

### Миграция

Job — тот же образ и PVC, но с env-адресацией **цели** и `SYNTH_STORAGE_BACKEND=file`. Источник
обязательно `file`: цель задаётся **только** флагом `--to`, иначе команда откажет («источник и цель
совпадают»). Пароль — через `valueFrom.secretKeyRef`, в аргументах и логах его нет.

Сначала dry-run (только счётчики `copied`/`skipped`, без записи):

```yaml
---
# Миграция файлового хранилища Synth (PVC synth-backend-data) в PostgreSQL (box.itphx.loc/synth_test).
# Источник — file (SYNTH_STORAGE_BACKEND=file), цель — флаг --to postgres.
# Пароль БД берётся только из Secret synth-secrets/SYNTH_POSTGRES_PASSWORD (valueFrom) —
# в аргументах и логах его нет. Запускать при остановленном backend (PVC ReadWriteOnce).
# Первый прогон — с --dry-run (только счётчики copied/skipped), затем тот же Job с --yes.
apiVersion: batch/v1
kind: Job
metadata:
  name: synth-migrate-pg
  namespace: synth
  labels:
    app.kubernetes.io/name: synth
    app.kubernetes.io/component: maintenance
    app.kubernetes.io/instance: synth-test
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 3600
  template:
    metadata:
      labels:
        app.kubernetes.io/name: synth
        app.kubernetes.io/component: maintenance
        app.kubernetes.io/instance: synth-test
    spec:
      restartPolicy: Never
      imagePullSecrets:
        - name: git.itphx.ru
      securityContext:
        runAsUser: 1000
        runAsNonRoot: true
        fsGroup: 1000
      containers:
        - name: migrate
          image: git.itphx.ru/itphx/synth-backend:0.10.3
          imagePullPolicy: Always
          command:
            - node
            - /app/node_modules/@itphx/synth-core/dist/main.js
            - storage
            - migrate
            - --to
            - postgres
            - --data-dir
            - /var/synth/data
            - --dry-run
          env:
            - name: SYNTH_STORAGE_BACKEND
              value: file
            - name: SYNTH_POSTGRES_HOST
              value: box.itphx.loc
            - name: SYNTH_POSTGRES_PORT
              value: "5432"
            - name: SYNTH_POSTGRES_DATABASE
              value: synth_test
            - name: SYNTH_POSTGRES_USER
              value: synth
            - name: SYNTH_POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: synth-secrets
                  key: SYNTH_POSTGRES_PASSWORD
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: "1"
              memory: 1Gi
          volumeMounts:
            - name: data
              mountPath: /var/synth/data
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: synth-backend-data
```

Запуск и сверка dry-run:

```bash
kubectl -n synth apply -f job-migrate.yaml
kubectl -n synth wait --for=condition=complete job/synth-migrate-pg --timeout=15m
kubectl -n synth logs job/synth-migrate-pg
```

*Ожидаемо (пример test):* `sessions: 18`, `projects: 6`, `providers: 3`, `models: 583`,
`serviceKeys: 2`, `итого: скопировано 650, пропущено 16`; в конце — «изменения не записаны».
Ключевые числа сверьте с файловым периметром **до** применения.

Применение — тот же манифест с двумя отличиями:

```text
metadata.name:  synth-migrate-pg-apply                 (было synth-migrate-pg)
command:        … --data-dir /var/synth/data --yes     (было … --dry-run)
```

Повторный перенос идемпотентен: уже существующие записи пропускаются. **Первый прогон может упасть
по таймауту холодного пула** — см. «Грабли», п. 1; это лечится повтором, а не правкой манифеста.

Сверка результата (независимо от отчёта команды):

```bash
psql "host=box.itphx.loc port=5432 dbname=synth_test user=synth" -c \
  'select (select count(*) from sessions) sessions, (select count(*) from messages) messages, (select count(*) from projects) projects;'
psql "host=box.itphx.loc port=5432 dbname=synth_test user=synth" -c \
  'select version from synth_schema_migrations order by version;'
```

*Ожидаемо (пример test):* `18 / 405 / 6`; таблиц схемы драйвера — 30, `version = 1`.

### Переключение режима

В `synth-deploy/test/values.yaml` добавьте секцию (пароля здесь **нет** — он в Secret):

```yaml
storage:
  backend: postgres
  degradedMode: halt
  postgres:
    host: box.itphx.loc   # пример test-среды — подставьте свой
    port: 5432
    database: synth_test
    user: synth
```

`halt` выбран осознанно (то же решение принято в dev): при `fallback-file` сервис **молча**
поднимется на файловом фоллбеке и данные разъедутся — при БД-режиме честнее остановиться. Смена
значений в `values.yaml` меняет шаблон пода, поэтому Fleet перекатит под автоматически; если
менялся только тег образа — `rollout restart` обязателен (см. выше).

### Верификация

1. **Health.** `GET /health` → `healthy` (не `degraded`).

   ```bash
   kubectl -n synth exec deploy/synth-backend -- \
     node -e "fetch('http://127.0.0.1:5000/health').then(r=>r.text()).then(console.log)"
   ```

2. **Логи.** В логах backend нет блока `[storage] ⚠️ PostgreSQL недоступен …`:

   ```bash
   kubectl -n synth logs deploy/synth-backend | grep -F '[storage]'
   ```

3. **Doctor.** Файловые проверки данных — `skipped` («неприменимо (backend=postgres)»), добавлены
   `db-connection`/`db-schema`:

   ```bash
   kubectl -n synth exec deploy/synth-backend -- \
     node /app/node_modules/@itphx/synth-core/dist/main.js doctor --json --data-dir /var/synth/data
   ```

   *Ожидаемо:* `ok: true`, `db-connection: ok`, `db-schema: ok`.

4. **Соединения реально есть.** `select count(*) from pg_stat_activity where datname='synth_test'` > 0.
5. **Пишет именно в БД.** `mtime` файлов на PVC (`settings.json`, `sessions/*`) **не меняется**, а
   записи видны в БД — например, обновляется `last_used_at` у используемого service-key:

   ```sql
   select label, last_used_at from service_keys order by last_used_at desc nulls last;
   ```

6. **Шлюз.** В логах `synth-gateway-telegram` тенант `test` — `up`, ошибок авторизации нет.

### Service-key: перенос и легаси-восстановление

**Исправлено в коде (ADR-097).** `synth storage migrate` переносит `serviceKeys` и
`eventApiKeys` **как есть** через `importExisting`: сохраняются `id`, `prefix` и at-rest
sha256-хеш (`hash`). Секрет не перевыпускается, plaintext не нужен — токены, выданные до
миграции, продолжают работать. Предупреждение «секреты перевыпущены» и note про перевыпуск
из отчёта удалены. Идемпотентность — по `id`/`label`/`hash`: повторный прогон не дублирует
записи, а уже существующая запись не перезаписывается.

Проверка на цели (после `--yes` и рестарта):

```bash
printf '%s' '<token потребителя>' | sha256sum
curl -s -o /dev/null -w '%{http_code}\n' https://synth.k3s.itphx.loc/api/v2/sessions \
  -H 'Authorization: Bearer <token потребителя>'
```

*Ожидаемо:* sha256 совпадает с `secret_hash` в БД (`select label, secret_hash from service_keys;`),
запрос — `200`, у используемого ключа обновляется `last_used_at`.

**Легаси-путь (только для инстансов, мигрированных старой версией).** Если перенос уже был
выполнен версией с дефектом, ключи в БД имеют новые `hash`/`prefix` — восстановление возможно,
пока цел файловый стор. At-rest хранится sha256, а не plaintext, поэтому достаточно вернуть
исходный `hash`; plaintext потребителя не нужен. Исходные значения лежат в
`/var/synth/data/service-keys.json` (поле `hash`, рядом `prefix`):

```bash
kubectl -n synth exec deploy/synth-backend -- cat /var/synth/data/service-keys.json
```

```sql
update service_keys
   set secret_hash = '<hash из файла>', prefix = '<prefix из файла>'
 where label = '<label>';
```

(`prefix` — информационное поле «первые символы + `…`»; восстанавливается для консистентности
выдачи, на проверку не влияет. Для ключей привязок — аналогично `event_api_keys`.)

Затем перезапустите потребителей:

```bash
kubectl -n synth rollout restart deploy/synth-backend deploy/synth-gateway-telegram
```

> **После чистки PVC легаси-восстановление невозможно** — файлового стора с исходными хешами
> уже нет. Чистку делайте только после того, как убедились, что все потребители работают;
> иначе останется только перевыпуск ключей. Новые миграции (исправленной версией) в этом
> обходном пути не нуждаются.

### Чистка PVC (после подтверждённой работы)

Файловый периметр остаётся вторым уровнем отката, поэтому чистить его можно **только** после
верификации выше (и лучше — после нескольких дней работы на БД).

Удаляются данные, которые теперь живут в БД:

```bash
kubectl -n synth exec deploy/synth-backend -- sh -lc '
  cd /var/synth/data &&
  rm -rf sessions projects models providers mcp events auth/profiles secrets/ssh-keys \
         service-keys.json settings.json audit/maintenance.jsonl'
```

> **До чистки** проверьте потребителей ключей привязок событий и service-key. Легаси-путь
> восстановления (`update … set secret_hash = '<hash из файла>'`) работает только пока цел
> соответствующий файловый стор — `events/api-keys.json`/`service-keys.json`; после удаления
> каталога восстанавливать будет нечем (только перевыпуск). Новые миграции исправленной
> версией переносят хеши сами и в этом не нуждаются.

**Остаются (by design):**

| Путь | Почему |
|---|---|
| `blobs/` | байты blob-хранилища (вложения сообщений, артефакты прогонов, содержимое instance-скиллов, логи процессов) — файловые по конструкции, в БД только `blob_refs` (ADR-116) |
| `workspaces/` | рабочие каталоги проектов, не данные хранилища |
| `backups/` | архивы, в т.ч. снятый перед миграцией |
| `secrets/master.key` | мастер-ключ at-rest (SSH-ключи и пр.) |
| `secrets/postgres-password` | файловый вариант пароля БД (если используется) |
| `meta.json` | версия схемы файлового периметра |

*Ожидаемо (пример test):* каталог данных сокращается с ~16,4 МБ до ~2,2 МБ.

### Откат

Порядок — от дешёвого к дорогому, **до чистки PVC** любой из шагов возвращает рабочее состояние:

1. **Вернуть файловый backend.** Уберите секцию `storage` из `test/values.yaml` → push → Fleet
   применит `file`. Файловые данные целы (миграция их не удаляет), сервис поднимется на них.
2. **Откатить релиз Helm.** Если после переключения менялись и другие параметры:

   ```bash
   helm -n synth history synth-test
   helm -n synth rollback synth-test <rev>
   ```

   Учтите: rollback вернёт и значения (включая отсутствие `storage`), но **не** пересоберёт образ.
3. **Откатить образ.** Только пересборкой из предыдущего коммита `synth` (старый digest после
   перезаписи тега недоступен) — см. «Артефакты и деплой».

После чистки PVC шаг 1 не спасает: остаётся только `synth backup`-архив или `pg_dump` БД.

### Грабли

| Симптом | Причина | Что делать |
|---|---|---|
| `Connection terminated due to connection timeout` на первом прогоне миграции | Холодный старт пула: TCP до БД 8 мс, одиночный `pg.Client` — 101 мс, а первый `connect` пула успевает истечь; повтор проходит за 7–11 с | Повторить Job. Сеть ни при чём — проверяйте её отдельно (п. 1 «Предусловий»). При `degradedMode: halt` такие таймауты дают отказ старта — учитывайте при cold start |
| `ls /app/node_modules/@itphx/` не показывает драйвер | `pnpm deploy` раскладывает опциональные зависимости в `.pnpm` | Проверять импортом из каталога core (см. «Артефакты и деплой») |
| `helm upgrade` «прошёл», поды старые | Нет checksum-аннотации; при неизменном теге шаблон пода не меняется | `rollout restart` + сверка `imageID` до/после |
| Откат образа «не тянется» | Тег перезаписан, старый digest удалён из реестра | Пересборка из предыдущего коммита; для релизов — бамп версии |
| Чарта нет в реестре сразу после публикации | Gitea регенерирует `index.yaml` с задержкой | Повторить запрос через 30–60 с |
| Неожиданно обновился чужой чарт | Скрипт публикует оба чарта (`synth`, `synth-gateway-telegram`) | Ожидаемо; проверяйте оба после публикации |
| `FATAL: для роли "…" вход запрещён` | У роли `NOLOGIN`, пароль ещё не проверялся | `ALTER ROLE … LOGIN`, затем повторить; не путать с неверным паролем |
| После перезапечатывания SealedSecret не работает вход | Утилита изменила посторонние ключи | Сверить sha256 OIDC-секрета и ключа провайдера с значениями **до**, при расхождении — откатить SealedSecret |
| `apply` Job'а падает «field is immutable» | Job с тем же именем уже существует | `kubectl -n synth delete job <name>` перед повтором |
| Внешние потребители получают 401 после переключения **старой версией** | Легаси-дефект `copyServiceKeys`/`copyEventApiKeys` (не переносились `hash`/`prefix`); исправлено в коде | Восстановить `secret_hash` из файлового стора (см. «Service-key»); для новых переносов не требуется |

## Удаление инстанса

**Цель:** осознанно удалить инстанс; по умолчанию данные **сохраняются**.

1. `synth uninstall` — печатает сводку каталога данных (размер, сессии/проекты, `secrets/`/`master.key`,
   версия схемы, число страховочных копий) и **ничего не удаляет**.
2. `synth uninstall --dry-run` — то же, плюс «было бы удалено».
3. `synth uninstall --purge --yes` — удаляет каталог данных рекурсивно (необратимо). Без `--yes` —
   отказ. Перед удалением предупреждает: **мастер-ключ** внутри каталога → зашифрованные SSH-ключи
   невосстановимы; **страховочные копии** в `backups/` тоже будут удалены.
4. **`storage.backend=postgres`.** По умолчанию `--purge` удаляет только файловый периметр — данные БД
   (сессии/проекты/настройки) **не** затрагиваются. Удаление схемы БД — только явным
   `synth uninstall --purge --purge-db --yes` (`DROP SCHEMA … CASCADE`, необратимо). `--purge-db` без
   `--purge`/`--yes` или при `backend≠postgres` — ошибка (fail-closed).
5. **Локальный home** ([ADR-079](./arch_decisions/adr-079-local-home-independent-instances.md)): после
   `--purge` команда перечисляет остающиеся `{home}/config.yaml`, `profiles.json`, `credentials.json` —
   удалите их вручную при необходимости.
6. **Helm/K8s.** `helm uninstall synth -n synth` при `persistence.keepOnUninstall: false` (дефолт чарта)
   **удалит PVC** с данными. Если данные нужны — выставьте `keepOnUninstall: true` заранее (позднее
   `kubectl annotate` живого PVC не помогает: Helm смотрит манифест релиза). Удаление инстанса — это
   также очистка PVC, Secret (`synth-secrets`, signing-ключи), образов и namespace.
7. Аудит-событие `uninstall.purge` фиксируется в `{dataDir}/audit/maintenance.jsonl` (ADR-092); при
   `--purge` запись удаляется вместе с каталогом данных — для сохранности аудита вне инстанса нужен
   внешний audit-sink (остаток [ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md)).

## Обновление и откат

**Цель:** обновить пакет `@itphx/synth` до версии выбранного канала или осознанно откатиться на
более старую; ожидаемый результат — инстанс стартует на целевой версии без ошибок совместимости
схемы, `synth doctor` без `fail`.

Команда работает с **глобально установленным** пакетом (`npm install -g @itphx/synth`); в
dev-репозитории то же доступно как `node packages/core/dist/main.js update …`. Каналы, реестры и
кэш проверки — [CONFIGURATION.md](./CONFIGURATION.md) §«Обновления (ADR-133)».

**Канал.** `auto` (дефолт) — по установленной версии: `-beta.` в версии ⇒ `beta`, иначе `stable`.
`--channel stable|beta` переключает явно; флаг приоритетнее `updates.channel` в конфиге.
Стабильный канал — npmjs (`latest`), бета — npm-реестр Gitea (`beta`); **бета-реестр читается без
токена** (токен нужен только публикации). `--registry <url>` перебивает реестр канала (закрытый
контур с read-токеном в `.npmrc`). Установка идёт `npm install -g @itphx/synth@<version>
--@itphx:registry=<реестр>` — **scoped-ключ** npm, а не `--registry`: иначе из зеркала тянутся и
публичные зависимости (`hono`, `commander`…) и установка падает с 404.

1. **Перед обновлением — бэкап** (см. «Бэкап»): после обновления миграция может изменить данные
   необратимо.
2. **Проверка.** `synth update --check [--channel stable|beta]` — печатает текущую и последнюю
   версию канала, тип операции (обновление/откат/без изменений) и подсказку; кэш проверки
   **игнорируется** (явная проверка работает всегда). `--json` — машиночитаемо. Без `--check`/`--apply`
   команда тоже только проверяет.
3. **Предпросмотр.** `synth update --dry-run [--channel …] [--to <version>]` — печатает план
   (`npm install -g @itphx/synth@<version> --@itphx:registry=<реестр канала>`, «сейчас → станет», тип
   операции) и **ничего не устанавливает** (аудита тоже нет).
4. **Обновление.** `synth update --apply [--channel …]` — установка последней версии канала; без
   `--yes` запрашивается подтверждение `[y/N]`.
5. **Конкретная версия / откат (standalone, npm).** `synth update --to <version> --apply` —
   установка точной версии. `--to` валидируется (semver `X.Y.Z`, префикс `v` допустим) и обязан
   **существовать в реестре выбранного канала**, иначе — ошибка с кодом выхода 1 (dist-tag вроде
   `beta` не принимается). Если целевая версия ниже текущей, операция помечается как **откат**, и в
   приглашении явно пишется «ОТКАТ на более старую версию». `--to` **без** `--apply` ничего не
   устанавливает — только сообщает команду для установки.
6. **Смена канала beta → stable.** `synth update --channel stable --apply` — это **понижение**
   (стабильная версия ниже текущей беты): команда помечает операцию как откат и требует
   подтверждения. Обратный переход (stable → beta) — обычное обновление по каналу `beta`.
7. **Правило понижения:** **понижение версии не мигрирует данные назад.** Откат данных = только
   `synth restore` из бэкапа, снятого до обновления; сама версия пакета откатывается отдельно
   (`synth update --to <prev> --apply`, для K8s — `helm rollback <release> <revision>`).
8. **Порядок «понижение версии + восстановление данных»:** остановить сервис → вернуть версию пакета →
   `synth restore <archive> --yes` → `synth doctor`. Если схема архива старше пакета (`doctor` покажет
   `schema: pending`), примените `synth migrate --yes` (или просто запустите инстанс — авто-миграция на
   старте со страховочной копией).
9. **Цепочка «обновить → перезапустить».** Установка меняет пакет на диске, но работающий процесс
   остаётся на старой версии, пока не перезапустится. Перезапуск — штатный graceful shutdown с кодом
   75 ([ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md), ADR-134):
   `POST /api/v2/maintenance/restart {confirm:true}` (ADMIN), кнопка «Перезапустить» в UI
   (Настройки → «Обслуживание») или `synth service restart` (userspace-сервис systemd). Режим —
   `SYNTH_RESTART_MODE`: без супервизора (`disabled`) авто-перезапуска нет — поднимите процесс
   вручную. `POST /api/v2/updates/apply` с `{restart:true}` делает это сам, если рестарт поддержан.
10. **Проверка после старта.** `synth doctor` — без `fail` (схема данных, целостность хранилища,
    доступность backend'а); `synth --version` и `GET /health` (`version`/`startedAt`) подтверждают,
    что поднялся новый процесс. UI ждёт смены `startedAt` в `/health` (до 90 с), затем перезагружается.
11. **K8s (managed):** обновление — публикуемым Helm-чартом (новый тег образа); откат —
    `helm rollback <release> <revision>`; при необходимости восстановите данные из бэкапа
    ([PUBLISHING.md](./PUBLISHING.md)). Self-update в контейнере запрещён (`409 UPDATE_UNSUPPORTED`).
12. **Аудит** ([ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md)): проверка —
    `update.checked`, успех — `update.applied`/`rollback.applied` (`details: {from, to, channel,
    registry, version}`); провал/ошибка установки или несуществующая версия — `update.failed` с
    `error`.
13. *Ожидаемо:* после обновления — старт без ошибок совместимости схемы, `synth doctor` без `fail`;
    страховочная копия перед авто-миграцией — в `{dataDir}/backups/`.

## Перезапуск инстанса

**Цель:** применить настройки, которые читаются только при старте (TLS/CA и mTLS-профили, прокси и его
профили/правила, пул PostgreSQL, MCP-клиенты), завершить отложенное восстановление или просто поднять
«свежий» процесс — не заходя на хост/в кластер. Ожидаемый результат: процесс завершился штатно, супервизор
поднял его заново, `startedAt` в `/health` изменился, `synth doctor` без `fail`.

Перезапуск **не выполняется «изнутри»** процесса: `POST /api/v2/maintenance/restart {confirm:true}`
(ADMIN) отвечает **202** `{status:'restarting', restartId, mode, startedAt}`, затем процесс делает
graceful shutdown и завершается с кодом **75** (`EX_TEMPFAIL`), а поднимает его внешний супервизор
([ADR-092](./arch_decisions/adr-092-instance-lifecycle-maintenance.md) п. 7). Внутрипроцессная
переинициализация невозможна: undici-dispatcher/TLS, пул PG, MCP-клиенты, шедулер и EventHub —
процесс-глобальные singleton'ы.

1. **Что прерывается.** Активные стримы ответов LLM, выполняющиеся инструменты/ходы агента, in-flight
   HTTP-запросы и WS/SSE-подписки на этом процессе; очередь сообщений и состояние сессий **сохраняются**
   (они в хранилище). Восстановление, запланированное через `POST /maintenance/restore`, применится на
   этом же старте (до миграций); pending-миграции схемы — тоже (со страховочной копией).
   - **LLM-ходы восстанавливаются автоматически** (ADR-149, секция `recovery.*` в
     [CONFIGURATION](./CONFIGURATION.md)): **основные** сессии — прежним путём (процессор очереди +
     resume-сообщение), **дочерние** (саб-агенты) — resume-путём саб-агента, итог уходит родителю.
     Бюджет — попытки на ход (`recovery.maxAttempts`) и детект crash-loop
     (`recovery.crashLoop.windowMinutes`/`maxRestarts`); при отказе ход терминализируется,
     в историю пишется durable-запись `execution_stopped` (`reason='orphaned'`), ручной повтор —
     `POST /api/v2/sessions/:id/recovery/retry` (сбрасывает счётчик). При нескольких репликах
     авто-резюм выключен (fail-closed): поведение деградирует до `orphaned` + снятие маркеров хода.
   - **Фоновые прогоны сами не перезапускаются**
     ([ADR-111](./arch_decisions/adr-111-background-subagent-sessions.md),
     [ADR-113](./arch_decisions/adr-113-background-processes.md)): записи реестра `running` при старте
     переводятся в `orphaned` («interrupted by restart»), а в историю **сессии-владельца** пишется
     durable-запись `execution_stopped` (`reason='restart'`; потерянный прогон — `reason='orphaned'`,
     ADR-150); записи реестра при этом обновляются (вкладка «Процессы» показывает причину).
     Незавершённые вопросы — в `cancelled` с причиной `interrupted`
     ([ADR-112](./arch_decisions/adr-112-user-questions-mid-turn.md)); у удалённых процессов реестр
     исполнителя живёт в памяти, поэтому перезапуск исполнителя их тоже теряет.
   - **Побочные эффекты инструментов могут повториться.** Восстановление возобновляет **ход**, но не
     откатывает уже выполненные инструменты (at-least-once; тот же контракт, что у рестарта,
     ADR-092 п. 7): команда/запись, успевшая выполниться до падения, может выполниться ещё раз.
   - Терминальные записи и логи в `BlobStore` остаются — их видно во вкладке «Процессы».
2. **Режим.** `GET /api/v2/maintenance/restart` → `{supported, mode, reason?, startedAt, version}`.
   Режим задаётся `SYNTH_RESTART_MODE` (CLI `synth serve --restart-mode` приоритетнее env):
   `disabled` (default — `supported:false`, `POST` → 409 `RESTART_UNSUPPORTED`), `process`
   (выход 75; поднимает супервизор), `supervisor` (то же, но локальный `scripts/dev.sh`).
   Неизвестное значение → `disabled` + предупреждение в лог (fail-safe).
3. **Площадки:**
   - **K8s (Helm-чарт):** `backend.restartMode: process` (дефолт чарта) → env `SYNTH_RESTART_MODE`;
     Deployment имеет `restartPolicy: Always`, поэтому pod перезапускается сам. Проверка:
     `kubectl -n synth get pods` (новый возраст pod'а), `kubectl -n synth logs deploy/synth-backend`.
   - **Docker Compose:** `restart: unless-stopped` + `SYNTH_RESTART_MODE=process` (в compose-файле).
     Без restart policy (`docker run`) контейнер **не** поднимется — используйте `--restart` или
     оставьте `disabled`.
   - **systemd:** штатно — `synth service install` (см. «Сервис инстанса (systemd --user)»,
     [ADR-134](./arch_decisions/adr-134-instance-service-systemd-user.md)): unit уже несёт
     `SYNTH_RESTART_MODE=process` и `RestartForceExitStatus=75`. Ручной вариант (фоллбек):
     `ExecStart=/usr/bin/synth serve --restart-mode process`, `Restart=on-failure` (код 75 —
     «временно не могу», unit поднимается), `RestartSec=3`; проверка — `synth service status`
     (или `systemctl --user status synth`), `journalctl --user -u synth -n 50`.
   - **pm2:** `autorestart: true` + `SYNTH_RESTART_MODE=process`; проверка — `pm2 status`, `pm2 logs`.
   - **dev:** `./scripts/dev.sh` ставит `SYNTH_RESTART_MODE=supervisor` и сам перезапускает процесс
     (в `tmp/backend.log` — строка `[supervisor] … restart requested (exit 75)`).
   - **Bare `synth serve`:** по умолчанию `disabled` — кнопка в UI недоступна; либо `--restart-mode
     process` под своим супервизором, либо обычный `systemctl restart`.
4. **Multi-replica.** Endpoint перезапускает **только** тот pod/процесс, который обработал запрос:
   остальные реплики продолжают работать, соединения, попавшие на перезапускаемый pod, прерываются.
   Перезапуск всего Deployment (например, после правки `config.yaml`/values) — раскатка:
   ```bash
   kubectl -n synth rollout restart deployment/<release>-synth-backend
   kubectl -n synth rollout status  deployment/<release>-synth-backend
   ```
   Для Helm-релиза в целом — `helm rollback <release> <revision>` (см. «Обновление и откат»).
5. **UI.** Настройки → «Обслуживание» → «Перезапуск»: показывает режим и предупреждение, спрашивает
   подтверждение (активные стримы будут прерваны), после 202 показывает оверлей и опрашивает
   `GET /health` до появления **нового** `startedAt` (до 90 с), затем перезагружает страницу. Если
   `supported:false` — кнопки нет, показана причина.
6. **Аудит.** Запрос пишется в `{dataDir}/audit/maintenance.jsonl`: `restart.requested`
   (status `scheduled`, `actor`, `details:{mode, restartId}`) — **до** инициации выхода; повторный
   вызов идемпотентен (тот же `restartId`, 202), поэтому «двойного» рестарта и двух записей нет.
7. **Диагностика.**
   - `409 RESTART_UNSUPPORTED` — режим `disabled`: задайте `SYNTH_RESTART_MODE`/`--restart-mode` и
     перезапустите процесс вручную один раз (дальше — из UI).
   - Ответ 202 есть, но сервис не вернулся — супервизор не настроен/не поднимает контейнер
     (`docker run` без `--restart`, нет `Restart=` в systemd, `autorestart:false` в pm2);
     код выхода в логах — 75.
   - `startedAt` не меняется — health отвечает старый процесс (или балансировщик ведёт на другую
     реплику); проверьте `kubectl get pods`/`systemctl status` и повторите.
   - Изменения TLS/прокси «не применились» — проверьте `restartRequired` в `GET /settings/proxy`/
     `/settings/tls` и что рестарт действительно произошёл (смена `startedAt`), а не был перехвачен
     другим процессом.

## Сервис инстанса (systemd --user)

**Цель:** инстанс работает постоянно и поднимается после перезагрузки без ручного супервизора; перезапуск
из UI/CLI (exit 75, ADR-092) работает «из коробки». Штатный путь — `synth service` (ADR-134): unit пишется
из фиксированного шаблона в `~/.config/systemd/user/synth.service`, env-файл — в
`~/.config/synth/service.env`. Только `--user`-контур (root/`--system` не поддерживается, ADR-079).

### Установка

```bash
# standalone: каталог данных в home-дереве или отдельно
synth service install --port 4300 --home ~/synth-instance
synth service install --port 4301 --data-dir /srv/synth/data

# гибрид: сначала ОДИН раз вручную — вход (device flow), потом установка
synth connect --backend https://synth.example
synth service install --connect https://synth.example --home ~/synth-instance
```

- `--print-unit` — только напечатать unit (для ревью), `--dry-run` — план и unit; оба **ничего не пишут**
  и не вызывают `systemctl`.
- `--no-autostart` (без `systemctl enable`), `--no-start` (не запускать), `--no-linger` (без
  `loginctl enable-linger`).
- `--host` по умолчанию `127.0.0.1`; `0.0.0.0`/`::` — предупреждение «доступен из сети, проверьте
  аутентификацию». `--port` по умолчанию — `core.port` из конфига (4300).
- `--oidc-issuer`/`--oidc-client-id` в unit **не** пишутся (нужны UI-входу): положите их в
  `config.yaml` рядом с home (`remote.auth.*`).
- Чужой unit (без маркера `Managed by synth service install`) не перезаписывается — нужен `--force`.
- После установки команда ждёт `GET http://<host>:<port>/health` до 30 с; итог печатает пути unit/env,
  URL, **путь** к API-ключу (`{dataDir}/secrets/api-key`, без значения), `journalctl --user -u synth -f`
  и режим рестарта.

### Статус и управление

```bash
synth service status            # сводка: unit, активность, PID, autostart, linger, health
synth service status --json     # {unitPath, installed, managed, enabled, active, pid, port, host, home, connect, restartMode, linger, health}
synth service start|stop|restart|enable|disable
synth service logs -n 100       # журнал; -f — следить
```

`status --json` на отсутствующем unit отдаёт `{installed:false}` и код 0. Секреты команда не читает и не
печатает. `start/stop/restart/enable/disable` — тонкие обёртки `systemctl --user <verb> synth.service`,
код выхода `systemctl` пробрасывается; без установленного unit — понятная ошибка.

### Linger (автозапуск после перезагрузки)

`loginctl enable-linger $USER` включается установкой (best-effort): без linger сервис живёт до выхода из
сеанса, а после перезагрузки не стартует. Неудача (нет прав/нет logind) — **предупреждение**, установка
успешна; включите вручную:

```bash
loginctl enable-linger "$USER"
loginctl show-user "$USER" -p Linger     # Linger=yes
```

### Гибрид

Unit не содержит токенов: авторизация — сохранённые credentials после ручного `synth connect --backend
<url>` (device flow, ADR-043/ADR-105). Порядок: `synth connect` → `synth service install --connect <url>`.
Если сервер недоступен, инстанс стартует без гибрида (watcher переподключится), локальные сессии работают.

### Перезапуск через exit 75

Unit фиксирует `Environment=SYNTH_RESTART_MODE=process`, `Restart=on-failure` и
`RestartForceExitStatus=75`: `POST /api/v2/maintenance/restart {confirm:true}` завершает процесс кодом 75,
systemd считает это штатным «временно не могу» и поднимает unit заново (`RestartSec=3`). Проверка —
новый `startedAt` в `/health` и `synth service status --json` (`pid` изменился).

### Удаление

```bash
synth service uninstall --dry-run   # план: stop, disable, rm unit, daemon-reload
synth service uninstall             # удалить unit (env-файл и данные сохраняются)
```

`uninstall` останавливает и выключает сервис, удаляет unit (чужой — только с `--force`) и делает
`daemon-reload`; **env-файл не удаляется** (в нём могут быть настройки) — путь печатается. Данные инстанса
не трогаются: удаление данных — `synth uninstall` (ADR-092).

### Диагностика

- `systemd не найден в PATH` / `systemctl --user недоступен` — не Linux/нет userspace-systemd или не
  задан `XDG_RUNTIME_DIR` (`export XDG_RUNTIME_DIR=/run/user/$(id -u)`); в контейнерах используйте
  Docker/Helm (ADR-077).
- Установка прошла, но `/health` не отвечает — команда печатает `systemctl --user status synth` и
  последние 50 строк `journalctl` (частые причины: занятый порт, неверный `--home`, сломанный
  `config.yaml`).
- `synth service status` показывает `active: inactive` — `synth service logs -n 100`, затем
  `synth service restart`.
- unit помечен «без маркера synth» — файл создан вручную; команда не будет его перезаписывать/удалять
  без `--force`.

## PID 1 и зомби (контейнеры)

**Цель:** в контейнере не накапливаются процессы-зомби (`stat` = `Z`) и «Стоп» в чате не оставляет
после себя живой хвост процессов; проверка — `ps -o pid,ppid,stat,comm` внутри контейнера не содержит
строк со `stat = Z`, а `docker inspect -f '{{.State.ExitCode}}'` показывает код приложения
(например, `75` после рестарта из UI).

**Почему это нужно.** Приложение, запущенное как PID 1 (`node dist/main.js`), не пожинает
**осиротевших** детей: когда убивают родителя (shell команды), его потомки переподвешиваются к PID 1 и
после завершения остаются зомби. Зомби занимают слоты PID и ломают проверку «процесс ещё жив»
(`kill(pid, 0)` для зомби успешен) — из-за этого в среде аудита 0.13.4 (§5.2) детерминированно падали
abort-тесты исполнения. Node/libuv этого не решает: libuv вызывает `waitpid` **только** для pid'ов
своих child-handle'ов, усыновлённых сирот он не жнёт (проверено на Node 22 / libuv 1.51).

**Как сделано (две ступени, пакеты в runtime-стадию не добавляются):**

1. **PID 1 — `synth-init`** (`docker/init.sh`, ставится в образ как `/usr/local/bin/synth-init`).
   POSIX-шелл в обработчике `SIGCHLD` вызывает `waitpid(-1)` и жнёт всех детей, включая
   усыновлённых; он же пробрасывает `SIGTERM`/`SIGINT`/`SIGHUP` дочернему процессу и выходит с его
   кодом. `sh` уже есть в базовых образах, поэтому `tini`/`docker-init` в образ не нужны (runtime-стадия
   `slim` вообще не имеет `RUN` — multi-arch без QEMU).
2. **`dist/init.js`** (`packages/backend/src/init.ts`, `packages/executor/src/init.ts`) — запускает
   приложение (`dist/main.js`) в отдельной process group, пробрасывает сигнал **всей группе**
   (вместе с потомками команды) и сохраняет код выхода (в т.ч. `75` — рестарт, ADR-092; `128+N` —
   гибель от сигнала).

`CMD` образов backend/executor: `["/bin/sh", "/usr/local/bin/synth-init", "node", "dist/init.js"]`.

**Площадки:**

- **Docker Compose** — у `synth`, `synth-backend`, `synth-backend-split`, `synth-executor`, `synth-ui`
  включён `init: true` (Docker поднимает `docker-init` как PID 1) — страховка для случая, когда
  команда образа переопределена (`docker compose run`).
- **Kubernetes (Helm-чарт)** — настроек не требует: reaping делает `synth-init` внутри образа.
  `terminationGracePeriodSeconds` в чарте не задаётся → действует дефолт Kubernetes (30 с, не ноль);
  `backend.restartMode: process` (`SYNTH_RESTART_MODE=process`) работает как раньше: `synth-init`
  возвращает `75`, pod перезапускается по `restartPolicy: Always`.
- **Standalone/дев** — `synth serve`/`tsx src/main.ts` запускаются под shell/systemd/dev.sh; reaping —
  забота супервизора, обёртка не нужна.

**Диагностика:**

```bash
# Docker: есть ли зомби в контейнере
docker compose exec synth-backend ps -o pid,ppid,stat,comm
# K8s: то же через pod (образы alpine/debian-slim, ps есть)
kubectl -n synth exec deploy/synth-backend -- ps -o pid,ppid,stat,comm
# Код выхода контейнера (75 после рестарта из UI — норма)
docker inspect -f '{{.State.ExitCode}}' synth-backend
```

Если после прогона сценария «Стоп» в списке остались строки `Z` — проверьте, что запущен образ с
`synth-init` (а не старый `CMD ["node","dist/main.js"]`) и что команда контейнера не переопределена
в обход `synth-init`.

## Переход на non-root (ADR-137)

**Цель:** инстанс после обновления на версию с non-root образами (ADR-137 Ф1) стартует и пишет
данные; проверка — `docker compose exec synth-backend id` показывает `uid=1000`, а `synth doctor`
не даёт `fail` по `data-dir`.

**Что изменилось.** Все runtime-образы Synth работают от **uid 1000** (`USER 1000`; в `node:22-*`
это уже существующий пользователь `node`, отдельная учётная запись не создаётся), UI — образ
`nginxinc/nginx-unprivileged:alpine` (**uid 101**, `pid`/temp/cache в `/tmp`, порт **8080**).
`HOME=/home/synth`, каталог данных `/var/synth/data` в образе принадлежат `1000:1000`. Root
допустим только на этапе сборки образа. В `docker-compose.yml` uid зафиксирован полем
`user: "1000:1000"` у `synth`, `synth-backend`, `synth-backend-split`, `synth-executor`.

**Кого это касается.** Только **существующие** тома/каталоги данных, созданные образом, который
работал от root:

- `named volume` (`synth-data`, `synth-workspace`) — Docker копирует ownership **из образа** только
  при **первом** создании тома, поэтому новый том сразу принадлежит `1000:1000`; старый остаётся
  root-овым;
- `bind-mount`/`hostPath`/NFS — владельца задаёт хост, образ на него не влияет;
- Kubernetes (Helm-чарт) — `podSecurityContext.fsGroup: 1000` уже применяется kubelet'ом, поэтому
  PVC обычно правится автоматически; ручной `chown` нужен только для `hostPath`/NFS, где `fsGroup`
  не действует (для них в 137b появится отключаемый initContainer).

**Шаг 1. Остановить инстанс** (обязательно: иначе старый процесс продолжит писать и `chown`
перезапишется).

```bash
docker compose down            # или: kubectl -n synth scale deploy/synth-backend --replicas=0
```

**Шаг 2. Один раз исправить владельца.**

```bash
# named volume (docker compose)
docker run --rm -u 0 -v synth-data:/var/synth/data alpine chown -R 1000:1000 /var/synth/data
docker run --rm -u 0 -v synth-workspace:/var/synth/data/workspaces \
  alpine chown -R 1000:1000 /var/synth/data/workspaces

# bind-mount / локальный каталог данных (SYNTH_DATA_DIR, --data-dir)
sudo chown -R 1000:1000 /srv/synth/data

# Kubernetes: только hostPath/NFS (PVC с fsGroup правится сам).
# В namespace с Pod Security Standards `restricted` root-под запрещён — операция
# выполняется в отдельном namespace/с ослабленной политикой (это разовая акция).
kubectl -n synth run chown-once --rm -it --restart=Never --image=alpine \
  --overrides='{"spec":{"securityContext":{"runAsUser":0},"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"<pvc>"}}],"containers":[{"name":"chown-once","image":"alpine","command":["chown","-R","1000:1000","/data"],"volumeMounts":[{"name":"d","mountPath":"/data"}]}]}}'
```

**Шаг 3. Поднять и проверить.**

```bash
docker compose --profile all-in-one up -d --build
docker compose exec synth-backend id                      # uid=1000(node) gid=1000(node)
# запись в каталог данных от лица процесса (и альтернатива, если контейнер не стартует)
docker compose exec synth-backend sh -c 'touch /var/synth/data/.rw && rm /var/synth/data/.rw && echo read-write-ok'
docker run --rm -u 1000 -v synth-data:/var/synth/data alpine \
  sh -c 'touch /var/synth/data/.rw && rm /var/synth/data/.rw && echo read-write-ok'
docker compose logs --tail=50 synth-backend | grep -iE 'eacces|permission denied' || echo 'ошибок прав нет'
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5000/health
```

**Что ломается, если пропустить `chown`.** Процесс под uid 1000 не может писать в `{dataDir}`:
в логах — `EACCES`/`permission denied` на `{dataDir}/secrets/master.key`, `sessions/`, `blobs/`;
`synth doctor` даёт `fail` проверки `data-dir`; контейнер перезапускается по `restart: unless-stopped`
без прогресса. UI при этом отвечает 200 (nginx не трогает данные) — то есть «сайт открывается, а
данные не сохраняются» — это тот же симптом.

**Откат.** Запустить образ **предыдущей** версии (root): он читает данные, принадлежащие
`1000:1000`, без проблем — root игнорирует права. Данные, созданные под uid 1000, при возврате на
root-образ остаются рабочими; обратный `chown -R 0:0` нужен только если вы хотите прежние права.
Пин образа: `SYNTH_IMAGE_BACKEND_TAG=<прежняя-версия>` (и `SYNTH_IMAGE_EXECUTOR_TAG`,
`SYNTH_IMAGE_UI_TAG`, `SYNTH_IMAGE_UI` для UI).

**Ограничения.** Смена uid не переносит уже существующие файлы: `chown` — единственная операция,
которую нельзя сделать «на горячую» из non-root контейнера (нет `CAP_CHOWN`). `readOnlyRootFilesystem`,
NetworkPolicy и initContainer для `hostPath`/NFS — слайс **137b** (чарт), в образах их нет.

## Read-only rootfs и права (ADR-137 Ф2)

**Цель:** в Kubernetes-развёртывании (Helm-чарт `charts/synth`) процессы стартуют
с **read-only корневой ФС**: изменить образ/контейнер нельзя, писать можно только
в примонтированные тома. Разделы: что это даёт, что делать при `EACCES`, как
отключить.

**Что включено по умолчанию.**

| Компонент | `readOnlyRootFilesystem` | Writable-тома |
|---|---|---|
| backend | `true` | `emptyDir` на `/tmp` и `/home/synth` + PVC данных (и blobs) |
| исполнитель (`executor`) | `true` | `emptyDir` на `/tmp` и `/home/synth` + PVC workspace |
| provisioner | `true` | `emptyDir` на `/tmp` |
| UI | `false` (исключение) | — |

`emptyDir` на `/tmp` и `/home/synth` обязательны при read-only rootfs: `/tmp` —
временные каталоги (staging плагинов, SSH-материал, логи фоновых процессов),
`/home/synth` — `HOME` (кэши `pnpm`/`corepack`/`pip`, `PYTHONUSERBASE`). Оба
**эфемерны**: содержимое не переживает перезапуск пода. Постоянные данные
(сессии, проекты, секреты, блобы) лежат на PVC — он монтируется отдельно и
остаётся записываемым.

**UI — исключение.** У UI read-only rootfs не включается: образ
`nginxinc/nginx-unprivileged` генерирует конфиг nginx из шаблонов при старте
(`/etc/nginx/templates/*.template` → `/etc/nginx/conf.d/default.conf`) — на
read-only корневой ФС nginx не поднимется. Изоляция UI — non-root (uid 101) и
`allowPrivilegeEscalation: false`.

### Проверка записи в `dataDir` — fail-closed на старте

Backend (и managed-вариант) при старте **до** инициализации хранилища проверяет,
что в каталог данных **можно записать**: создаёт и удаляет временный файл
(проверка `access(W_OK)` на NFS недостаточна — бит записи может не совпадать с
фактической возможностью создать файл). При отказе процесс **не стартует**, в
логе — сообщение с точным владельцем и командой починки:

```
data directory "/var/synth/data" is not writable by uid 1000 (chown -R 1000:1000 "/var/synth/data")
```

Проверка касается и `storage.backend: postgres`: каталог данных нужен в любом
режиме (секреты, мастер-ключ, blob-хранилище — ADR-116).

### Симптом: «сайт открывается, данные не сохраняются»

Если права на том неверны, типичная картина:

- **UI отвечает 200** (nginx данные не трогает) — «сайт открыт»;
- в логах backend'а — `EACCES` / `permission denied` на `{dataDir}/secrets/master.key`,
  `{dataDir}/sessions/`, `{dataDir}/blobs/`;
- под backend'а **уходит в рестарт** (`CrashLoopBackOff` / `restart: unless-stopped`),
  состояние не меняется;
- `synth doctor` даёт `fail` по проверке `data-dir`.

С read-only rootfs (137b) тот же дефект проявляется **на старте**: fail-closed
проверка останавливает процесс с текстом выше — видно сразу, без «сайт открыт,
данные не пишутся».

### Что делать при `EACCES`

**Шаг 1 — разово сменить владельца (вне кластера, от root).** Для обычных PVC
это делает kubelet сам (`fsGroup: 1000` + `fsGroupChangePolicy: OnRootMismatch`),
поэтому ручной `chown` нужен только там, где `fsGroup` не действует —
`hostPath` и NFS-тома:

```bash
# Kubernetes: PVC (или hostPath/NFS) с данными инстанса
kubectl -n synth run chown-once --rm -it --restart=Never --image=alpine \
  --overrides='{"spec":{"securityContext":{"runAsUser":0},"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"<pvc>"}}],"containers":[{"name":"chown-once","image":"alpine","command":["chown","-R","1000:1000","/data"],"volumeMounts":[{"name":"d","mountPath":"/data"}]}]}}'

# то же для общего тома workspace (исполнители)
kubectl -n synth run chown-once --rm -it --restart=Never --image=alpine \
  --overrides='{"spec":{"securityContext":{"runAsUser":0},"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"<workspace-pvc>"}}],"containers":[{"name":"chown-once","image":"alpine","command":["chown","-R","1000:1000","/data"],"volumeMounts":[{"name":"d","mountPath":"/data"}]}]}}'
```

> В namespace с Pod Security Standards `restricted` root-под запрещён — операция
> выполняется в отдельном namespace или с ослабленной политикой (это разовая
> акция).

**Шаг 2 — включить ownership-initContainer** (для hostPath/NFS, где `chown`
нужен на каждом старте пода). В чарте:

```yaml
backend:
  ownershipInitContainer:
    enabled: true      # chown -R 1000:1000 на том данных
executor:
  ownershipInitContainer:
    enabled: true      # chown -R 1000:1000 на общий том workspace
```

⚠️ Init-контейнер работает **от root** → несовместим с PSS `restricted`
(admission-контроллер отклонит под). И он **не идемпотентен по времени**: на
NFS-томе workspace (десятки тысяч файлов) рекурсивный `chown` занимает минуты,
и процесс пода стартует столько же. Для больших томов оставьте `fsGroup` +
`OnRootMismatch` и разово выполните `chown` вручную (шаг 1).

### Как отключить read-only rootfs

Флагов два, и **любой** из них выключает режим (итог = И обоих):

```yaml
backend:
  readOnlyRootFilesystem: false              # верхний переключатель чарта
  containerSecurityContext:
    readOnlyRootFilesystem: false            # узкий переключатель контейнера
executor:
  readOnlyRootFilesystem: false
provisioner:
  readOnlyRootFilesystem: false
```

При `false` writable-`emptyDir`-тома **не монтируются** — процесс пишет в слой
контейнера (режим 137a). Отключайте, если процесс пишет куда-то ещё в корневой
ФС (сторонний MCP-сервер, старая версия образа с `npm -g` вне `HOME`), в
кластере read-only rootfs не поддерживается, либо нужен режим «как было в 137a»
при миграции.

### Откат

- **Read-only rootfs** — снять флаги (`*.readOnlyRootFilesystem: false`) и
  передеплоить: это смена pod-шаблона, данные не затрагиваются.
- **Ownership-initContainer** — выключить `*.ownershipInitContainer.enabled` и
  передеплоить: чарт просто перестанет добавлять init-контейнер.
- **Данные** — `chown` их не меняет по содержанию, только по владельцу; откат
  владельца (`chown -R 0:0`) нужен, только если вы хотите прежние права.

## Метрики исполнителя и диагностика split-режима

**Цель:** в split-топологии (`execution.mode: remote`, ADR-077) понять, жив ли пул
исполнителей, не копится ли очередь и не деградировали ли команды — без захода в
UI. Каталог серий и контракт — [OBSERVABILITY.md](./OBSERVABILITY.md)
§«Исполнитель (split-режим)»; топология — [EXECUTION.md](./EXECUTION.md).

1. **Включить экспорт.** У control plane — `metrics.enabled` (или
   `SYNTH_METRICS_ENABLED=true`); у исполнителя — `SYNTH_EXECUTOR_METRICS_ENABLED=true`
   (в чарте: `executor.metrics.enabled: true`). Оба **выключены по умолчанию**.

   | Сторона | Эндпоинт | Что видно |
   |---|---|---|
   | control plane (backend) | `GET /metrics` (порт backend'а) | `synth_executor_queue_depth`, `synth_executor_workers_busy`, `synth_executor_wait_seconds`, `synth_executor_commands_total{outcome}` (доставленные вызовы) |
   | исполнитель (pod пула) | `GET /metrics` (порт исполнителя) | `synth_executor_commands_total{outcome}` (исполненные команды), `synth_executor_exec_duration_seconds`, `synth_executor_inflight`, `synth_executor_mcp_servers{status}` |

2. **Проверить вручную.** Токен исполнителя — тот же bearer, что у остальных его
   эндпоинтов (`SYNTH_EXECUTOR_TOKEN`; в кластере — Secret
   `executor.token.existingSecret` / `executor.token.secretKey`). Значение токена
   не печатаем — подставляем его в заголовок из файла:

   ```bash
   # control plane
   curl -s localhost:5000/metrics | grep '^synth_executor_'

   # исполнитель (из pod'а пула; 404 — экспорт выключен, 401 — нет токена)
   kubectl exec -n synth deploy/synth-executor -- \
     sh -c 'wget -qO- --header="Authorization: Bearer $SYNTH_EXECUTOR_TOKEN" http://127.0.0.1:5100/metrics' \
     | grep '^synth_executor_'
   ```

   *Ожидаемо:* на стороне control plane — `synth_executor_queue_depth 0`,
   `synth_executor_workers_busy` (0, если команд нет), нули гистограммы ожидания;
   на стороне исполнителя — `synth_executor_inflight 0`,
   `synth_executor_mcp_servers{status="idle"|"up"|"down"}` (по числу
   MCP-серверов).

   > ⚠️ **`synth_executor_commands_total` есть на обеих сторонах и считает разное:**
   > control plane — доставленные исполнителю вызовы, исполнитель — исполненные
   > команды. **Суммировать серии нельзя** (двойной счёт одной команды) —
   > различайте стороны по лейблу `job` Prometheus (`synth-backend` vs
   > `synth-executor`).

3. **Скрейп пула.** Отдельный `job` Prometheus; токен — файлом
   (`credentials_file`), значение в `scrape_config` не пишется; доступ из сети —
   `executor.networkPolicy.metricsIngress` (дополнительное ingress-правило **в
   дополнение** к правилу от control plane). Пример — README чарта
   (§«Метрики исполнителя») и [OBSERVABILITY.md](./OBSERVABILITY.md)
   §«Пул исполнителей (split-режим)».

4. **Отличить «пул недоступен» от «медленные команды».**

   | Симптом | Диагноз | Что делать |
   |---|---|---|
   | `synth_executor_queue_depth` растёт, `synth_executor_workers_busy == 0` | **Пул недоступен**: ни один исполнитель не берёт команды (при `execution.remote.failMode: fail` вызовы падают с `EUNREACHABLE`) | проверьте pod'ы пула и их логи, Secret с токеном доверия, NetworkPolicy; в K3s — `kubectl get pods -l app.kubernetes.io/component=executor` |
   | `synth_executor_workers_busy` на пределе, `synth_executor_wait_seconds` растёт | **Пул занят**: слоты кончились (лимит `SYNTH_EXECUTOR_MAX_CONCURRENCY` × число реплик), команды ждут | расширьте пул (`executor.replicaCount`) или поднимите лимит одновременных команд |
   | `synth_executor_exec_duration_seconds` растёт на стороне исполнителя | **Медленные команды**: сами команды идут долго (долгая сборка/тест) | смотрите журнал исполнителя; при необходимости поднимите `execution.remote.timeoutMs`/`SYNTH_EXECUTOR_MAX_TIMEOUT_MS` |
   | `synth_executor_commands_total{outcome="error"}` растёт на стороне control plane | команды **не доставлены** (ошибка соединения/адреса) | проверьте адреса пула (`SYNTH_EXECUTION_REMOTE_URL`) и токен |
   | `synth_executor_commands_total{outcome="error"}` растёт на стороне исполнителя | команды **доставлены, но упали** (ненулевой код выхода, обрезка вывода, лимиты) | журнал исполнителя; уточните, не превышен ли `maxOutputBytes` |

5. **Алерты.** Группа `synth-executor` в
   `charts/synth/files/alerts/synth-rules.yaml`: `ExecutorPoolStalled` (пул
   недоступен), `ExecutorCommandErrorRate` (доля ошибок),
   `ExecutorQueueWaitHigh` (p95 ожидания в очереди). В `inline`-режиме правила
   молчат: пула нет.

6. **Проверка в кластере.**

   ```bash
   # экспорт исполнителя включён?
   kubectl get deploy synth-executor -n synth \
     -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="SYNTH_EXECUTOR_METRICS_ENABLED")].value}'
   # → "true" (пусто — экспорт выключен: /metrics отдаёт 404)

   # пул жив? (инвентарь и toolchain — тот же /capabilities, что и для control plane)
   kubectl exec -n synth deploy/synth-backend -- printenv SYNTH_EXECUTION_MODE SYNTH_EXECUTION_REMOTE_URL
   ```

## Плагины: установка, проверка, снятие

Слой плагинов (ADR-090, Extension API v1) — расширения, исполняемые **в процессе** Synth (`inline`):
блоки системного промпта, фильтры LLM-вызовов, инструменты. Бандл — self-contained ESM-каталог
(`synth.pack` + `dist/index.js`); npm-зависимости не резолвятся, `@itphx/*` — external.

> **Руководство автора плагина** — [PLUGINS.md](./PLUGINS.md): что писать в `synth.pack`, контракты
> трёх точек расширения с примерами, доверие/install-policy, тестирование, публикация в каталог.

**Удалённое исполнение (`out-of-process`, Ф4б-1).** Плагин с `mode: 'remote'` или `'both'` может
исполняться **отдельным процессом**: транспорт — HTTP/1.1 + JSON только на loopback
(`127.0.0.1`/`::1`/`localhost`), Bearer-токен из файла. Адрес и токен задаёт **установка**
(`PluginActivationDescriptor.remote`; файл токена — `{dataDir}/secrets/plugin-token`, Ф4б-2) —
вручную в конфиг их не прописывают, загрузчик не поднимает процесс сам (fail-closed). По протоколу
передаются все три точки: `promptBlocks`, `llmFilters` и `tools` (Ф4б-3) — инструменты удалённого
плагина описываются в его `capabilities`, а не кодом `apply()`.

**Исполнение кода выключено по умолчанию** (`plugins.executionEnabled: false`): установка, скан и
снятие работают, активация останавливается на шаге `import` (`plugin.execution_disabled`). Включается
в `config.yaml` (или `PUT /api/v2/settings/plugins`) и **применяется после перезапуска** (инвариант 24).

### Установка и проверка (CLI, standalone)

```bash
# 1. Проверить бандл без установки (ничего не пишет): вердикт сканера, находки, content-hash
synth plugin scan ./synth-plugin-memory

# 2. Установить из каталога (скан → trust-floor → install-policy). trust по умолчанию community
synth plugin install ./synth-plugin-memory --trust trusted

# 2а. Из локального архива — вид источника выводится по расширению (.tgz/.tar.gz)
synth plugin install ./dist/synth-plugin-memory-1.0.0.tgz --trust trusted

# 2б. Из npm: имя пакета и точная версия (в lock пишется точная, «всегда latest» нет)
synth plugin install @itphx/synth-plugin-memory --version 1.0.0 --trust trusted

# 2в. По https-URL архива — обязателен pin sha256 (произвольный адрес не ставится)
synth plugin install https://example.com/synth-plugin-memory-1.0.0.tgz \
  --sha256 <64-hex> --trust trusted

# 3. Список установленного и статус активации
synth plugin list          # или --json

# 4. Включить (исполняет код плагина; при executionEnabled=false — отказ с подсказкой)
synth plugin enable synth-plugin-memory

# 5. Выключить / снять
synth plugin disable synth-plugin-memory
synth plugin remove synth-plugin-memory --yes          # --keep-files — оставить каталог бандла

# 6. Обновить из источника записи lock и откатить на предыдущую версию
synth plugin update synth-plugin-memory                # npm: latest; --version — точная
synth plugin update synth-plugin-memory --sha256 <64-hex>   # url: обязателен новый pin
synth plugin rollback synth-plugin-memory              # обратно — ещё раз rollback
```

**Источники `install <ref>`:** путь (каталог), `.tgz`/`.tar.gz`, npm-имя (`name`/`@scope/name`) или
`https:`-URL. Вид источника определяется по `<ref>` или задаётся `--source dir|archive|npm|url`.
**Целостность:** npm — обязательный SRI `sha512` из реестра (`dist.integrity`; `shasum` — доп.
проверка), нет SRI → отказ; URL — **обязательный** `--sha256` (pin), несовпадение → отказ; архив —
`ref = sha256:<hash>` считается сам. Сеть — через общий egress-слой (прокси/TLS, ADR-099), редиректы
проверяются на `https:` (переход на `http:` отклоняется). Отказ источника — код
`plugin.source_unavailable` (путь/архив/реестр/целостность).

`install` — **офлайн-операция оператора**: политика `plugins.runtimeInstall` к ней не применяется
(передаётся `installKind: 'deploy'`), изменения вступают в силу после перезапуска инстанса.
`enable`/`disable` в CLI работают в одноразовом процессе: они проверяют, что пайплайн активации
проходит, но не переключают живой инстанс — для этого используйте API/UI.

### Установка и управление (API, managed и standalone)

| Действие | Запрос |
|---|---|
| Список | `GET /api/v2/plugins` |
| Журнал действий плагинов | `GET /api/v2/plugins/audit` (`limit` — по умолчанию 50, максимум 500; `plugin` — фильтр по имени) → `{entries: [...]}` |
| Детали (манифест, integrity) | `GET /api/v2/plugins/:name` |
| Установка из каталога (локально; только standalone) | `POST /api/v2/plugins/install` `{path}` |
| Установка из архива (локально; только standalone) | `POST /api/v2/plugins/install` `{source:'archive', path}` |
| Установка из npm (любой режим) | `POST /api/v2/plugins/install` `{source:'npm', name, version?}` |
| Установка по URL (любой режим; `sha256` обязателен) | `POST /api/v2/plugins/install` `{source:'url', url, sha256}` |
| Подтверждение карантина (`202`) | `POST /api/v2/plugins/:name/approve` |
| Включить / выключить | `POST /api/v2/plugins/:name/enable` / `.../disable` |
| Снять | `DELETE /api/v2/plugins/:name` (идемпотентно) |
| Обновить из источника lock | `POST /api/v2/plugins/update` `{name, version?, sha256?, activate?}` → `{outcome:'unchanged'\|'updated'}` |
| Откатить на предыдущую версию | `POST /api/v2/plugins/:name/rollback` → `{outcome:'rolled_back', version, previousVersion}` |
| Политика слоя | `GET/PUT/DELETE /api/v2/settings/plugins` (`restartRequired: true`) |

**Обновление** — только явная операция (`«всегда latest» нет`): источник берётся из записи lock
(`local`/`npm`/`url`), для `url` обязателен новый `sha256`. Если бандл источника совпал по
content-hash — `unchanged` (ничего не пишется). Иначе версия ставится теми же гейтами, что
установка (доверие — из lock), каталог прежней версии **сохраняется**, а в lock пишется `previous` —
одна ступень отката. `rollback` меняет текущую и предыдущую версии местами (обратим).

RBAC managed: чтение и настройки — `ADMIN`; установка/активация — `ADMIN` или service-key со scope
`addons:install`; подтверждение карантина и снятие — **только `ADMIN`**. Локальные источники
(`path`/архив) в managed запрещены (`403 LOCAL_INSTALL_DISABLED`), сетевые (`npm`/`url`) разрешены.
Отказ источника: `400` (локальный) / `502` (сетевой) `plugin.source_unavailable`. Спецификация —
[API_V2.md](./API_V2.md) §5.36.

**Журнал действий плагинов** (append-only: `{dataDir}/audit/plugins.jsonl`, в PostgreSQL — таблица
`plugin_audit`) читается в UI: **Настройки → «Плагины» → блок «Журнал плагинов»** — время,
плагин, действие, итог (`ok`/`rejected`) и код причины отказа, кнопка «Обновить». То же отдаёт
`GET /api/v2/plugins/audit` (хвост журнала). Чтение журнала — **не действие над плагином**: записи
при чтении не создаются, состояние плагинов не меняется.

### Удалённый плагин (`out-of-process`)

Плагин в режиме `remote`/`both` исполняется **отдельным процессом** на loopback: хост поднимает
`node dist/server.js` внутри каталога установки, плагин печатает `SYNTH_PLUGIN_READY port=<n>`, дальше
идут вызовы по HTTP/JSON (`/capabilities`, `/invoke`). Аутентификация — bearer-токен инстанца из файла
`{dataDir}/secrets/plugin-token` (права `0600`, создаётся при первом запуске; **не** меняйте его вручную —
процесс плагина получит другой токен и начнёт отвечать `401`). Процесс гасится при остановке
инстанса; при падении — следующий вызов точки вернёт ошибку (для фильтра действует `failMode`, для
блока — деградация: блок пуст, ход не падает). Логи процесса — в stdout/stderr процесса плагина
(в логах хоста сохраняется только факт падения).

**Инструменты удалённого плагина (Ф4б-3).** Плагин объявляет их в `GET /capabilities` —
`points.tools[]`: локальное имя, описание, **обязательные** capabilities и (необязательно)
JSON-Schema параметров. Хост регистрирует тул в общем реестре под именем `plugin_<плагин>_<тул>`
(permission-слой видит его как плагинный, группа `plugin`), вызов уходит в `POST /invoke` с
`{parameters, context}` и возвращает `{content, isError?}` — как у MCP-инструментов.
**Схема аргументов для модели — только JSON Schema из `capabilities`:** zod-схему через провод не
передать, локальной валидации нет (валидирует сам плагин); если `parameters` не задана, модель
получит минимальную `{type: 'object', properties: {}, additionalProperties: true}`. Объявленные в
манифесте `provides.tools[]` обязаны совпасть с `points.tools[]` по локальным именам — иначе
`plugin.provides_mismatch`; capabilities обязательны (иначе тул невидим permission-слою и
admin-отключению), `mcp`/`runtime` зарезервированы. `isError: true` — ошибка тула (контент уходит
модели как есть), сетевой сбой/таймаут — исключение, которое обрабатывает вызывающий.

### Фильтры LLM-вызовов и LLM-шлюз

Фильтры плагинов (`llmFilters`) исполняются **внутри LLM-шлюза** (`GatewayProvider`), поэтому
работают только при включённом шлюзе (по умолчанию он включён — ADR-147; явное отключение
выключает и фильтры): при выключенном шлюзе вызов провайдера идёт мимо gateway-контура, и
фильтры не применяются — это не ошибка плагина. Блоки промпта (`promptBlocks`) от шлюза не
зависят.

Фильтр фазы `pre_request` видит **весь** запрос сессии — системный промпт и **всю историю**
сообщений, а не только последнее сообщение: срабатывание DLP-фильтра может произойти на тексте из
более ранней реплики.

Отказ фильтра виден в журнале плагинов (`{dataDir}/audit/plugins.jsonl`, действие `filter`, код
`plugin_filter.denied`; в UI — блок «Журнал плагинов», по API — `GET /api/v2/plugins/audit`) и в
аудите шлюза (`{dataDir}/audit/llm-gateway.jsonl`, событие
`plugin_filter`); пользователю возвращается «LLM request denied by an extension filter (…)».

### Плагины из образа (managed deploy-time, Ф5в)

Плагины можно поставлять **вместе с инстансом** — образом или томом, — а не ставить вручную.
Каталог задаётся `plugins.deployDir` (дефолт — `/opt/synth/plugins`, конвенциональный путь образа;
**образ путь не задаёт через ENV** — env перебивает `config.yaml` по ADR-023, поэтому путь из
конфига должен оставаться применяемым; переопределяется `config.yaml` или env
`SYNTH_PLUGINS_DEPLOY_DIR`), каждый
подкаталог — обычный бандл (`synth.pack` + `dist/`):

```text
/opt/synth/plugins/
├── analytics/synth.pack + dist/index.js
└── notes/synth.pack + dist/index.js
```

**Как положить бандл в образ.** Соберите каталоги бандлов в `docker/plugins/` репозитория (или
`docker/deploy-plugins/`) — Dockerfile backend скопирует их в `/opt/synth/plugins` и выставит
`SYNTH_PLUGINS_DEPLOY_DIR`; если каталога в контексте сборки нет, образ собирается как раньше
(каталог пуст, deploy-установка — no-op). В Helm-чарте: `backend.plugins.deployDir` (путь внутри
контейнера), `backend.plugins.deployTrust` (доверие бандлов, по умолчанию `verified`) и
`backend.plugins.deployVolume.*` — монтирование каталога из **существующего PVC** (плагины
обновляются без пересборки образа).

**Что происходит при старте.** Backend сначала **ставит** бандлы из каталога и только потом
активирует установленное из `plugins.lock.json`. Установка идёт тем же конвейером, что ручная:
манифест → fail-closed (скан выключен + исполнение включено) → trust-floor → скан содержимого →
runtime-install (не применяется, `installKind: 'deploy'`) → install-policy. **Образ — доверенный
источник кода, но не повод отключать проверку содержимого:** скан и `allowlist`/`denylist`
применяются к deploy-бандлам так же, как к остальным. Доверие ниже `plugins.trustFloor` —
штатный отказ `plugin.trust_below_floor`.

- **Идемпотентность.** Совпадение версии **и** `content_hash` с записью lock — бандл не
  переустанавливается; ошибка одного бандла (битый манифест, скан, доверие) **не мешает** остальным
  и не роняет старт: причина — в логе (`[plugins]`), в журнале плагинов и в аудите установки.
- **«Неприкосновенность» management-плагина.** Плагин, поставленный развёртыванием
  (`plugins.deployDir`; lock `source: 'deploy'`), при `plugins.managedReadonly: true` (дефолт)
  нельзя снять (`DELETE /api/v2/plugins/:name`, `synth plugin remove`) или переустановить
  (`POST /api/v2/plugins/update`, `synth plugin update`) — `403`/код `1` с причиной
  `plugin.managed_readonly`. Это защита от «тихого» расхождения: снятый вручную плагин вернулся бы
  при следующем старте, а `update` подменил бы поставку образа. Изменение такого плагина —
  **новый образ или переразвёртывание каталога**. Ключ действует независимо от режима инстанса;
  `managedReadonly: false` разрешает ручное управление (осознанный выбор оператора).

### Где что лежит

```text
<home>/plugin/  (или {dataDir}/plugin/)
├── installed/<name>@<version>/   # бандл + synth.pack + PLUGIN_INTEGRITY.json
├── quarantine/<name>@<version>/  # ожидают подтверждения (install-policy ask)
├── plugins.lock.json             # провенанс: доверие, вердикт скана, content-hash, entry
└── plugins.json                  # runtime-override включения/настроек
```

Журнал решений и операций — `{dataDir}/audit/plugins.jsonl` (действия `install`/`activate`/
`deactivate`/`uninstall`/`scan`/`filter`, исход и код причины; **без** текстов промптов/ответов).

### Диагностика

| Симптом | Что смотреть |
|---|---|
| `plugin.execution_disabled` при `enable` | `plugins.executionEnabled` (по умолчанию `false`) + перезапуск |
| `plugin.trust_below_floor` | доверие установки ниже `plugins.trustFloor` (по умолчанию `trusted`); переустановите с `--trust` или понизьте порог осознанно |
| `plugin.approval_required` / статус `approval_required` | бандл в `quarantine/` — подтвердите `approve` (после проверки находок скана) |
| `plugin.integrity_mismatch` | содержимое `installed/…` изменилось после установки — переустановите бандл |
| `plugin.provides_mismatch` | манифест обещает вклад, которого плагин не регистрирует (или наоборот) — ошибка сборки плагина |
| `plugin.scan_disabled_with_execution` | `plugins.scan=disabled` вместе с `executionEnabled=true` — включите скан (fail-closed) |
| `plugin.source_unavailable` | источник не отдал бандл: нет пути/каталога, архив отклонён (симлинк, `..`, лимиты), npm-пакет без SRI или недоступен, URL без `--sha256`/несовпадение хеша; деталь — в сообщении отказа |
| Плагин активен, но блока нет в промпте | блок объявлен и зарегистрирован? `GET /api/v2/plugins/:name` → `provides.promptBlocks`; бюджет `plugins.promptBlockMaxChars` (обрезка) |

Полный сброс слоя (осторожно, деструктивно): `synth plugin remove <name> --yes` для каждого плагина
или остановка инстанса + удаление `<home>/plugin/` — **вместе** с `plugins.lock.json`.


## Память: индексы и факты (`synth memory`)

**Цель:** обслуживание портала памяти (ADR-107) из CLI — состояние, индексы, пересборка и снятие.
CLI — тонкий клиент HTTP API v2 (`/api/v2/memory/*`), поэтому нужен **запущенный инстанс** и токен;
логики памяти в CLI нет (она в плагине). Устройство подсистемы — [MEMORY.md](./MEMORY.md) §4.4.

```bash
# 1. Состояние: готовность, провайдер, факты и индексы по состояниям
synth memory status

# 2. Индексы проекта (фильтр состояния: building | ready | stale | failed | all)
synth memory list --project <projectId> --state stale

# 3. Пересобрать индекс (после смены модели эмбеддинга индекс становится stale)
synth memory rebuild <indexId> --wait --timeout 600

# 4. Снять индекс (деструктивно — только с --yes)
synth memory drop <indexId> --yes
```

**Область индекса.** У индекса есть область видимости: `project` (по умолчанию — виден только своему
проекту) и `instance` (общий корпус инстанса). Флаг `--scope project|instance` есть у `index` и
`list`; у `list` это фильтр выборки, в таблице — колонка `SCOPE`.

```bash
# Общий индекс инстанса по фактам памяти — проект не нужен
synth memory index --scope instance --source facts --name facts --wait

# Общий индекс инстанса по файлам — projectId = источник корпуса (чей workspace)
synth memory index <projectId> --scope instance --name workspace --wait

# Только общие индексы в списке
synth memory list --scope instance
```

⚠️ **Инстансный индекс создаётся только ADMIN** — через портал (UI) или CLI с ключом роли ADMIN
(в managed — `ADMIN`; в standalone-core — локальный владелец). Пользовательский ключ получит отказ
на границе, а не «тихий» проектный индекс. Значение `--scope` и обязательность `projectId`
проверяются локально: неверное значение — `VALIDATION_ERROR` и код выхода 1 (запрос не уходит).

**Подключение.** Адрес: `--url` → `remote.backendUrl` (если `remote.enabled`) →
`http://127.0.0.1:<port>`; ключ: `--token` → `SYNTH_API_KEY` → `core.apiKey` → файл
`{dataDir}/secrets/api-key`. Пустой ключ — понятная ошибка «не задан API-ключ» (код выхода 1), а не
401 от сервера.

**Диагностика по коду.** Отказ инстанса печатается как `<КОД>: <текст>` (тело
`{error:{code,message}}`): `MEMORY_PROVIDER_UNAVAILABLE` — плагин памяти не активен (мутации
индексов недоступны, чтение работает), `MEMORY_INDEX_NOT_FOUND` — индекса нет, `PROJECT_NOT_FOUND` —
нет проекта. Сборка индекса асинхронна (`202`): `--wait` дожидается состояния `ready`/`failed`,
по таймауту — код выхода 1.


## CLI `synth mcp` (реестр MCP-серверов)

**Цель:** посмотреть и обслужить реестр MCP-серверов (ADR-071) из CLI без UI. Команда — тонкий
клиент HTTP API v2 **локального** инстанса: нужен запущенный `synth serve` и его API-ключ
(`--api-key` → `SYNTH_API_KEY` → `core.apiKey` → файл `{dataDir}/secrets/api-key`; ключ никогда
не печатается). Адрес — `http://127.0.0.1:${SYNTH_CORE_PORT:-core.port}`.

```bash
# 1. Реестр (таблица: имя/тип/origin/trust/enabled); --json — сырой ответ
synth mcp list

# 2. HTTP/SSE-сервер (по умолчанию — instance-запись: общая, политикой не проверяется)
synth mcp add --name search --type http --url https://mcp.example/mcp --description "Поиск"

# 2а. Проектная запись (ADR-152) — нужен проект; сервер проходит проверку сетевой политики MCP
synth mcp add --name search --type http --url https://mcp.example/mcp --origin project --project <projectId>

# 3. stdio-сервер: команда, аргументы и переменные окружения (флаги можно повторять)
synth mcp add --name fs --type stdio --command npx \
  --arg -y --arg @modelcontextprotocol/server-filesystem --arg /workspace \
  --env TOKEN=... --enabled-by-default

# 4. Временное подключение: toolCount/tools или error
synth mcp test search

# 5. Переподключение после рестарта MCP-сервера (без рестарта Synth)
synth mcp reconnect search

# 6. Удаление записи реестра
synth mcp remove search
```

**Скоуп записи (ADR-152).** `--origin instance|project`; без флага — `instance` (CLI ходит
ключом инстанса, а в standalone это ADMIN — паритет с HTTP-роутом реестра). `--origin project`
или просто `--project <projectId>` (флаг сам включает проектный скоуп) создаёт запись проекта:
её видят участники этого проекта, а меняет — участник с правом редактирования. Проектная запись
проходит проверку сетевой политики MCP (loopback/private/SSRF-диапазоны по умолчанию запрещены),
поэтому удалённый HTTP/SSE-сервер — только проектная запись. `--origin instance` — **только** для
локальных/доверенных сервисов (ADMIN, или installer-ключ со scope `addons:install`): instance-записи
политикой не проверяются, поэтому пометить удалённый HTTP/SSE-сервер как `instance` — значит обойти
`mcpNetworkPolicy` и получить SSRF-риск. Ошибки скоупа отдаются локально, не запросом:
`--origin project` без `--project` и `--project` вместе с `--origin instance` — `VALIDATION_ERROR`
(код выхода 1). `stdio` в проектной записи сервер запрещает (`MCP_PROJECT_STDIO_FORBIDDEN`):
запуск процесса — произвольный код на инстансе. Личного `user`-скоупа в модели больше нет (legacy
`origin:'user'` читается как `instance` — см. ADR-152).

`add` не включает сервер в сессии/проекты — это делает инструмент `synth_mcp_enable`
(у CLI нет контекста сессии). **Секреты:** заголовки (`headers`) CLI не поддерживает — токены
коннекторов заводите через UI и слой внешних доступов (ADR-105), а не plaintext-заголовком.
Ошибки API печатаются как `<КОД>: <текст>` с кодом выхода 1; недоступный инстанс — «сервер не
отвечает на 127.0.0.1:<port>; запустите synth serve».


## Обслуживание из UI

**Цель:** выполнить эксплуатационные операции без CLI; доступно только роли ADMIN.

Раздел живёт в **Настройки → «Обслуживание»** (админ-категория `maintenance`, видна только
роли `ADMIN`; компонент —
`packages/ui/src/components/settings/MaintenanceSettings.tsx`). UI лишь прячет раздел —
**защита на сервере**: в managed роуты под `requirePermission('ADMIN')`, в standalone-core —
`requireAuth`. Ожидаемый результат — статус/бэкапы/восстановление управляются мышью, а сама
операция восстановления требует перезапуска инстанса.

1. **Состояние инстанса.** Показывает версию Synth, каталог данных, версию схемы и сводку
   `synth doctor` (`ok`/`fail`/`warn`). Кнопка «Проверить» перезапускает `synth doctor` и
   перечитывает статус; ниже — список проверок с подсказками. *Ожидаемо:* зелёная сводка при
   отсутствии `fail`; проверки `warn` — повод разобраться, но не блокер.
2. **Схема данных.** Текущая/ожидаемая версия, применённые миграции, список pending. Кнопка
   «Применить миграции» (с подтверждением) вызывает `POST /maintenance/migrations/apply`
   `{confirm:true}`; перед записью создаётся **обязательная страховочная копия** (fail-closed).
   *Ожидаемо:* тост «применено N», в списке больше нет pending. Если данные новее пакета —
   ошибка 409 `SCHEMA_TOO_NEW` («обновите Synth»), а не откат.
3. **Бэкапы.** Чекбоксы `secrets`/`workspace`/`live` и кнопка «Создать» — снятие архива каталога
   данных (см. «Бэкап»). Список архивов: имя, бейджи `secrets`/`workspace`, дата/размер/версия
   схемы/версия инстанса/число записей; на карточке — **скачивание** (`*.tar.gz`) и **удаление**
   (с подтверждением). Из UI создаётся **только незашифрованный** архив (ключ шифрования живёт у
   оператора и серверу недоступен); зашифрованные архивы (`encrypted: true`) показываются с бейджем
   **«зашифрован»**, а их скачивание и восстановление в UI **отключены** («доступно только через
   CLI») — удаление при этом доступно. *Ожидаемо:* созданный архив появляется в списке; скачивание
   отдаёт gzip.
4. **Восстановление.** Выберите архив из списка **или** загрузите файл `*.tar.gz` с устройства →
   «Проверить» (валидация: манифест/формат/версия схемы/контрольные суммы; при успехе показывается
   манифест) → «Запланировать» (с подтверждением). **Восстановление применится при следующем
   запуске инстанса, а не сейчас.** Пока запрос отложен, показывается плашка с архивом/датой и
   кнопкой «Отменить». *Ожидаемо:* плашка «запланировано» и признак «применится при следующем
   старте»; после перезапуска инстанса — данные из архива.
5. **Журнал обслуживания.** История операций жизненного цикла (бэкап/восстановление/миграции):
   время, операция, статус-бейдж (`ok`/`failed`/`scheduled`), автор и краткая сводка деталей.
   Записи «свежие первыми»; кнопка «Обновить» перечитывает журнал, «Очистить журнал» (с
   подтверждением) удаляет все записи. *Ожидаемо:* после создания бэкапа в журнале появляется
   запись `backup.created`; журнал помогает разобрать «что, когда и кем» менялось на инстансе.
6. **Перезапуск.** Блок «Перезапуск» показывает режим (`process`/`supervisor`/`disabled`) и причину
   недоступности; кнопка с подтверждением вызывает `POST /maintenance/restart {confirm:true}` (202),
   затем оверлей и опрос `GET /health` до нового `startedAt` (до 90 с) и перезагрузка страницы.
   *Ожидаемо:* страница возвращается сама; в журнале — `restart.requested`; процедура и площадки —
   раздел «Перезапуск инстанса» выше.

## Обслуживание по API

**Цель:** те же операции из скриптов/пайплайнов. Полная спека — [API_V2.md](./API_V2.md) §5.31.
RBAC: managed (backend) — только `ADMIN`; core (standalone) — `requireAuth`. Токен в примерах —
плейсхолдер `<ADMIN_TOKEN>`; сами секреты в документации не приводятся.

| Метод/путь | Назначение |
|---|---|
| `GET /api/v2/maintenance/status` | Сводный статус (схема/бэкапы/pending/doctor) |
| `GET /api/v2/maintenance/doctor` | Полный `synth doctor` |
| `GET /api/v2/maintenance/migrations` | Состояние схемы данных |
| `POST /api/v2/maintenance/migrations/apply` | Применить миграции (`{confirm:true}`) |
| `GET /api/v2/maintenance/backups` | Список архивов |
| `POST /api/v2/maintenance/backups` | Создать архив |
| `GET /api/v2/maintenance/backups/:name/download` | Скачать архив |
| `DELETE /api/v2/maintenance/backups/:name` | Удалить архив |
| `POST /api/v2/maintenance/restore/validate` | Проверить архив (JSON или multipart) |
| `GET /api/v2/maintenance/restore` | Отложенный запрос на восстановление |
| `POST /api/v2/maintenance/restore` | Запланировать восстановление (`{confirm:true}`) |
| `DELETE /api/v2/maintenance/restore` | Отменить отложенный запрос |
| `GET /api/v2/maintenance/restart` | Статус рестарта (`supported`/`mode`/`reason`/`startedAt`) |
| `POST /api/v2/maintenance/restart` | Перезапуск (`{confirm:true}` → 202; `disabled` → 409) |
| `GET /api/v2/maintenance/audit` | Журнал обслуживания (`limit`, `op`) |
| `DELETE /api/v2/maintenance/audit` | Очистить журнал (`{confirm:true}`) |

Примеры:

```bash
# Статус и полный synth doctor.
curl http://localhost:5000/api/v2/maintenance/status -H 'Authorization: Bearer <ADMIN_TOKEN>'
curl http://localhost:5000/api/v2/maintenance/doctor  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Создать архив (без секретов/workspaces) и скачать.
curl -X POST http://localhost:5000/api/v2/maintenance/backups \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"withSecrets":false,"withWorkspace":false,"live":false}'
curl -OJ http://localhost:5000/api/v2/maintenance/backups/<name>.tar.gz/download \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Проверить архив из backups/ и запланировать восстановление (применится при следующем старте).
curl -X POST http://localhost:5000/api/v2/maintenance/restore/validate \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"archive":"synth-backup-<instanceVersion>-<stamp>.tar.gz"}'
curl -X POST http://localhost:5000/api/v2/maintenance/restore \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"archive":"synth-backup-<instanceVersion>-<stamp>.tar.gz","confirm":true}'

# Загрузить архив из файла и проверить (multipart).
curl -X POST http://localhost:5000/api/v2/maintenance/restore/validate \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' -F 'file=@./synth-backup.tar.gz'

# Отменить отложенное восстановление.
curl -X DELETE http://localhost:5000/api/v2/maintenance/restore \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'

# Прочитать журнал обслуживания (последние 5 записей; «свежие первыми»).
curl 'http://localhost:5000/api/v2/maintenance/audit?limit=5' \
  -H 'Authorization: Bearer <ADMIN_TOKEN>'
```

**Правила безопасности.**

- **Восстановление — офлайн-операция.** `POST /restore` только планирует его; применение — при
  следующем старте инстанса (`appliesOnNextStart: true`, `applyPendingRestore` до миграций). Под
  живым процессом каталог данных не вычищается — не ждите немедленного эффекта.
- **Managed — только ADMIN.** И чтение, и мутации под `requirePermission('ADMIN')`; в
  standalone-core — `requireAuth`. Токены/ключи — секреты, в примерах только плейсхолдеры.
- **Архив с секретами — сам секрет.** `--with-secrets`/`withSecrets:true` включает `secrets/`
  (в т.ч. `master.key`); такой архив храните `0600` вне публичных мест. Без мастер-ключа
  зашифрованные SSH-ключи из архива невосстановимы. То же правило — для портативного экспорта
  проекта: `--with-secrets`/`?withSecrets=true` оставляет в архиве карту обфускации Gateway
  (реальные секреты участников проекта), поэтому такой архив тоже **сам секрет** — и выдаётся
  только `ADMIN`/`LEAD` (в standalone/core — локальному владельцу).
- **Шифрование — только CLI.** `POST /backups` опцию `encrypt` **не поддерживает** (ключ серверу
  недоступен); зашифрованные `*.tar.gz.enc` видны в `GET /backups` и скачиваются/удаляются по API,
  но `POST /restore` по ним отвечает 400 `VALIDATION_ERROR` («расшифровка доступна только через
  CLI»).
- **Деструктивность.** Применение миграций и планирование восстановления требуют `confirm: true`;
  восстановление возвращает каталог к снимку (`backups/` и `workspaces/` без `--with-workspace`
  сохраняются); страховочная копия создаётся автоматически (`safetyCopy:false`/`--no-safety-copy`
  отключают — рискованно).

## История

- 2026-11-12 — добавлен раздел «Read-only rootfs и права (ADR-137 Ф2)»: read-only корневая ФС в
  Kubernetes-развёртывании (backend/исполнитель/provisioner — `true`, UI — исключение), writable-
  `emptyDir` на `/tmp` и `/home/synth`, fail-closed проверка записи в `{dataDir}` на старте (текст
  ошибки с uid и командой `chown`), разбор `EACCES` (разовый `chown -R 1000:1000` вручную либо
  opt-in `*.ownershipInitContainer.enabled` — работает от root, несовместим с PSS `restricted`, нужен
  только для hostPath/NFS), отключение флагов `*.readOnlyRootFilesystem` и откат.
- 2026-10-25 — в runbook «Память: индексы и факты (`synth memory`)» добавлена **область индекса**:
  `--scope project|instance` у `index`/`list` (у `list` — фильтр и колонка `SCOPE` в таблице),
  инстансный индекс по фактам создаётся без проекта, а по файлам — `projectId` = источник корпуса;
  инстансный индекс создаётся только ADMIN (портал или CLI с ADMIN-ключом). Подробности —
  [MEMORY.md](./MEMORY.md) §4.4.
- 2026-10-25 — добавлен раздел «Память: индексы и факты (`synth memory`)» (ADR-107): CLI-клиент
  HTTP API v2 портала памяти — `status`/`list`/`index`/`rebuild`/`drop`, резолвинг подключения
  (`--url`/`--token` → env → `core.apiKey` → файл `{dataDir}/secrets/api-key`), асинхронная сборка
  индекса (`--wait`, таймаут), диагностика по кодам (`MEMORY_PROVIDER_UNAVAILABLE`,
  `MEMORY_INDEX_NOT_FOUND`); подробности — [MEMORY.md](./MEMORY.md) §4.4.
- 2026-10-18 — добавлен runbook «Аналитика: пересборка роллапов» (`synth analytics rebuild`, ADR-102): назначение, флаги (`--from`/`--dry-run`/`--yes`/`--json`), отказ без флагов, идемпотентность через `set`, источники и политика «сообщения — истина, аудит — дополнение», диагностика `computeSessionStats`, ограничения (`decision` не пересобирается, `prompt` — проекция на чтении, аудита в `maintenance.jsonl` нет).
- 2026-10-16 — краткое описание `synth storage migrate` развёрнуто в runbook «Перенос данных между backend'ами»: цель, предусловия (env-адресация цели, запрет `SYNTH_STORAGE_BACKEND` при вызове, останов сервиса), порядок (бэкап → dry-run → apply), независимая сверка (`psql`/`doctor`), закрепление режима, верификация после старта (в т.ч. проверка записи в БД), откат, ограничения/fail-closed и предупреждение о `storage.degradedMode`; проверено на живом dev-переносе (2026-10-16).
- 2026-10-16 — добавлен раздел «PostgreSQL как backend хранения» ([ADR-097](./arch_decisions/adr-097-storage-provider-class.md)/[ADR-098](./arch_decisions/adr-098-storage-degraded-recovery.md)): схема драйвера и `synth migrate`, db-проверки `doctor`, бэкап/restore (данных БД в архиве нет — `pg_dump`/PITR), `uninstall --purge-db`, деградированный режим и скилл `synth-storage-recovery`, перенос данных `synth storage migrate` с честными ограничениями.
- 2026-10-16 — runbook создан (первичная настройка, диагностика, бэкап/восстановление, миграции, удаление, обновление/откат).
- 2026-10-16 — добавлены разделы «Обслуживание из UI» (Настройки → «Обслуживание», ADMIN) и «Обслуживание по API» (admin-API `/api/v2/maintenance/*`, [API_V2.md](./API_V2.md) §5.31); восстановление — офлайн (`appliesOnNextStart`, отложенный запрос применяется при старте).
- 2026-10-16 — добавлен журнал обслуживания (`GET/DELETE /api/v2/maintenance/audit`, ADR-092): история операций жизненного цикла, видна в разделе «Обслуживание» и по API.
- 2026-10-16 — добавлено шифрование архива бэкапа (ADR-091): `synth backup --encrypt` (внешний ключ `--key-file`/`SYNTH_BACKUP_KEY[_FILE]`, формат `<archive>.tar.gz.enc` + sidecar `.enc.meta.json`), восстановление `.enc` только через CLI (`synth restore <archive>.enc`); в UI зашифрованные архивы помечаются и исключены из скачивания/восстановления.
- 2026-10-16 — добавлен раздел «Перенос проекта между инстансами» (`synth project export|import`, ADR-091 §6): архив без секретов, materialization с новыми id, `--merge-into`/`--dry-run`/`--yes`/`--with-workspace`, маппинг id.
- 2026-10-16 — перенос проекта доступен по HTTP API (роуты `GET /api/v2/projects/:id/export` и `POST /api/v2/projects/import`, [API_V2.md](./API_V2.md) §5.8.1): скачивание архива и импорт multipart; `confirm` не требуется.
- 2026-10-17 — добавлен раздел «Миграция хранилища в Kubernetes (K3s/Fleet)»: предусловия (TCP из namespace, `NOLOGIN` ≠ неверный пароль, сверка sha256 ключей SealedSecret), артефакты/деплой без бампа версии (проверка драйвера в образе резолвингом, обязательный `rollout restart`), бэкап и миграция Job'ами на PVC (`job-backup`/`job-migrate`/`job-migrate-apply`), переключение режима в `values.yaml` с `degradedMode: halt`, верификация, дефект `copyServiceKeys`/`copyEventApiKeys` (не переносятся `hash`/`prefix`) и восстановление из файлового стора, чистка PVC, откат и грабли; проверено на test-инстансе (2026-10-17).
- 2026-10-18 — добавлен runbook «Перезапуск инстанса» (ADR-092 п. 7): graceful shutdown с exit 75, режимы `disabled|process|supervisor`, площадки (K8s/Helm, Docker Compose, systemd, pm2, `dev.sh`, bare `synth serve`), multi-replica и `kubectl rollout restart`, аудит `restart.requested`, диагностика; в «Обслуживание из UI»/«по API» добавлен блок «Перезапуск».
- 2026-10-20 — исправлено правило о секретах в портативном архиве проекта: прежняя формулировка «без секретов» была неверна — в архив попадала **карта обфускации LLM Gateway** (`obfuscation_map` сессии и `messages[].metadata.secrets` сообщений), то есть реальные секреты других участников проекта. Теперь карта **вырезается** при упаковке session-payload'ов; opt-in `--with-secrets`/`?withSecrets=true` — только `ADMIN`/`LEAD` (в standalone/core — локальный владелец), выдача пишется в аудит `export.created` (деталь `withSecrets: true`), архив с секретами — **сам секрет**. Экспорт сессии `GET /api/v2/sessions/:id/export`: доступ — по праву на чтение сессии, карта обфускации — привилегия владельца|`ADMIN`|`AUDITOR`, прочим читателям (участник проекта, `LEAD`) — 200 с очищенным телом (гибридный publish/fork переносит сессии токеном пользователя — 403 сломал бы перенос), без доступа на чтение — 403 `FORBIDDEN`. Экспорт/импорт проекта переведены на `StorageContext` инстанса (на `storage.backend=postgres` экспорт отдавал 404, а импорт уходил в файловое хранилище).
- 2026-10-20 — добавлены **лимиты распакованного объёма** при импорте портативного архива проекта (`DEFAULT_PROJECT_IMPORT_LIMITS`: 100 000 записей / 128 МиБ на запись / 2 ГиБ суммарно; проверка — в момент чтения архива, по заголовку записи ДО буферизации содержимого): защита от archive-«бомб», ранее лимитирован только размер загруженного файла (100 МиБ). Превышение → `invalid-archive` (HTTP 400 `VALIDATION_ERROR`), переопределение — `ImportProjectOptions.limits`. Зафиксирована асимметрия: экспорт не ограничен (потоковая запись на диск), ограничен импорт; путь `synth restore` (бэкап инстанса) — другой артефакт и этими лимитами **не** ограничен. Уточнено правило вырезания карты обфускации в портативном архиве: `metadata.secrets` вырезается **рекурсивно, во всех носителях сообщений сессии** (`messages[]`, `pendingMessages[]`, `checkpoints[].messages[]`), а не только в `messages[]`.
- 2026-11-26 — `synth doctor --fix` покрывает не только SSH-ключи, но и **signing-секреты подписок webhooks** (ADR-151 фаза 5b/5c): добавлены проверки `webhooks-vault` (подписки без `secretRef` → `warn`) и `secrets-inventory` (раскладка `{dataDir}/secrets`: покрыто vault / осознанные исключения / «должны переехать» — только имена файлов, содержимое не читается); `--purge-legacy` сверяет материал с vault перед удалением, файловые токены переносит bootstrap при старте.
