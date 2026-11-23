# Диагностика и решение проблем

> 🌐 [English](./en/TROUBLESHOOTING.md) · **Русский**

> [!NOTE]
> Пользовательская диагностика — в портале документации:
> https://docs.synth.itphx.ru/help/troubleshooting/. Здесь остаются инженерные
> проблемы: публикация, CI, `dev.sh`, WS-фикс.

Проверенные симптомы, причины и решения из реального опыта. Если ваша проблема здесь не описана — проверьте логи (`tmp/*.log`) и откройте задачу.

## 1. GitVerse npm: 403 «no permission» при публикации `@itphx/synth`

**Симптом:** публикация `@itphx/synth` в `https://gitverse.ru/api/packages/itphx/npm/` завершается ошибкой 403 «no permission», при этом остальные шесть пакетов публикуются нормально.

**Причина (исторический случай, ранние 0.x — до переименования пакетов в 0.2.0):** в `packages/synth/package.json` тогда было поле `repository` (`{"type": "git", "url": "https://gitverse.ru/itphx/synth"}`). GitVerse при привязке пакета к репозиторию по `repository.url` проверяет права и отдаёт 403 — поэтому `@itphx/synth` не публиковался, хотя остальные пакеты проходили.

**Решение (тогда):** удалить поле `repository` из `package.json` — у остальных пакетов его уже не было. Проверка: публикация с `repository` → 403, без `repository` → 200.

**Сейчас:** поле отсутствует **во всех 8 пакетах** — не добавляйте его обратно (см. [PUBLISHING.md](./PUBLISHING.md) §«Важно: поле `repository` в package.json»). Тот же симптом (403/404 при публикации) вернётся, если поле появится снова.

## 2. npm unpublish: 403 «Granular access tokens that bypass two-factor authentication may not perform this action»

**Симптом:** попытка удалить опубликованную версию через `npm unpublish` отклоняется с 403.

**Причина:** политика npm 2026 — токены GAT с `bypass 2FA` больше не могут выполнять unpublish (см. [changelog](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/)).

**Решение:** вместо удаления использовать deprecate — потребители увидят предупреждение при установке:

```bash
npm deprecate @itphx/synth@<version> "Используйте более новую версию"
```

## 3. Docker-образ не тянется из реестра

**Симптом:** `docker pull git.itphx.ru/itphx/synth:<version>` падает: `MANIFEST_UNKNOWN`/404, ошибка резолвинга или 401.

**Причина:** образы публикуются только в реестр Gitea `git.itphx.ru/itphx`, версионными тегами (`latest` нет). Тег без версии, несуществующая версия или устаревший адрес (`gitverse.ru`, `registry.gitverse.ru` — эти реестры для образов больше не используются) дают 404. 401 — если в `DOCKER_CONFIG` лежат чужие/просроченные креды.

**Решение:** использовать `git.itphx.ru/itphx/synth:<version>`. Реестр **публичный**: pull анонимный, `docker login` не нужен (креды — только для push).

## 4. `dev.sh` не выживает в фоне/CI (убивает потомков)

**Симптом:** `./scripts/dev.sh` запущенный из bash-инструмента/CI-скрипта завершается сразу или убивает дочерние процессы; `trap cleanup` срабатывает неожиданно.

**Причина:** `dev.sh` привязан к управляющему терминалу и при выходе родительской сессии завершает группу процессов (`kill -TERM -$pgid`). Для фонового запуска это не предназначенный режим.

**Решение:** запускать сервисы напрямую пакетными командами через `setsid`:

```bash
setsid pnpm --filter @itphx/synth-backend dev > tmp/backend.log 2>&1 &
setsid pnpm --filter @itphx/synth-ui dev > tmp/ui.log 2>&1 &
```

## 5. WS `/ws/events` и cookie-вход (standalone) — исправлено

**Было (устаревшее ограничение):** в standalone-режиме (`synth serve`) WebSocket `/ws/events` не подключался после входа через UI: обработчик upgrade принимал только `Authorization: Bearer <api-key>` и не читал cookie-сессию.

**Сейчас:** обработчик upgrade в `packages/core/src/server/app.ts` (метод `server.on('upgrade')` для `/ws/events`) принимает и валидный Bearer API-ключ (CLI/API-клиенты), и cookie-сессию через `auth.getCurrentUser` — браузерный UI подключается по cookie без отдельного заголовка. Вопрос закрыт.

## 6. 403 «Permission denied» для защищённых путей

**Симптом:** агент не может прочитать/изменить файл, доступ к которому должен быть разрешён; в ответе `Permission denied` с текстом из системного контекстного файла.

**Причина:** работает защита защищённых путей (`packages/core/src/engine/security/protected-paths.ts`): системный список `definitions/protected-paths.json` + override-политика (роут `GET/PUT/DELETE /api/v2/settings/protected-paths`, `packages/core/src/server/routes/settings.ts`). По умолчанию защита включена (`security.protectedPaths.enabled: true`). Проверка идёт для всех файловых тулов и shell-команд; жёсткий deny выше `permission.rules`.

**Решение:** настроить политику защищённых путей:

- **Через API** (если доступен): `GET/PUT/DELETE /api/v2/settings/protected-paths` — override формата `{version: 1, add: [...], remove: [...]}`
- **Файлом:** `{dataDir}/security/protected-paths.json` (формат add/remove, version: 1)
- **Отключить защиту:** тумблер `security.protectedPaths.enabled` в секции «Безопасность» UI или `false` в `config.yaml`

## 7. TLS/сертификаты (исходящие соединения и PostgreSQL)

Единый источник доверия TLS/CA в Synth — секция `security.tls` (ADR-099). Все исходящие соединения (LLM-провайдеры, MCP, webhooks, гибрид, OIDC/JWKS, загрузка иконок/обновлений, `web_fetch`) и TLS к PostgreSQL берут CA/клиентские сертификаты оттуда. Базовое доверие процесса — **встроенные корни Node + системное хранилище ОС + `NODE_EXTRA_CA_CERTS`**; `security.tls` **дополняет** его.

### Гибрид: «Сервер недоступен: не удалось получить OIDC-параметры (…)»

**Симптом:** подключение к внешнему/тестовому инстансу не проходит, UI/CLI показывает это сообщение, хотя `curl` к тому же адресу отвечает 200. В конце сообщения — код причины (например `: SELF_SIGNED_CERT_IN_CHAIN — TLS: …`), в логе `synth serve` — строка с префиксом `[hybrid]`.

**Причина:** Node по умолчанию доверяет **только встроенным корням**, а не системному хранилищу ОС. Внутренний CA (`ITPHX SRV CA` и подобные) или корень Let's Encrypt есть в системе, но не в bundled-наборе Node — `fetch` падает с `SELF_SIGNED_CERT_IN_CHAIN`/`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`. Synth объединяет встроенные корни Node + системный стор ОС + `security.tls` CA; `caFile`/`caPem` **дополняют** доверие, а не заменяют его (иначе отрезались бы публичные сайты).

**Решение:**

- обновите Node до **≥ 22.19** (API `tls.getCACertificates`); на старых Node Linux подхватывается первый читаемый системный бандл (`SSL_CERT_FILE`, `/etc/ssl/certs/ca-certificates.crt`, …), для macOS/Windows задайте CA через `security.tls`;
- либо добавьте CA явно: UI «Настройки → Сеть → Доверенные CA (TLS)» (`{dataDir}/security-tls.json`) или `security.tls.caFile`/`caPem`; применение — после рестарта;
- как читать код причины: TLS — `SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_HAS_EXPIRED`, `ERR_TLS_CERT_ALTNAME_INVALID`, `ERR_SSL_*` (проверьте CA и имя хоста); DNS — `ENOTFOUND`/`EAI_AGAIN`; отказ соединения — `ECONNREFUSED` (сеть/файрвол/порт); таймаут — `ETIMEDOUT`/`UND_ERR_CONNECT_TIMEOUT`.

### `self-signed certificate in certificate chain` / `DEPTH_ZERO_SELF_SIGNED_CERT`

**Симптом:** запрос к LLM/MCP/OIDC/вебхуку падает с ошибкой проверки сертификата (`self-signed certificate in certificate chain`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `unable to verify the first certificate`).

**Причина:** сервер (корпоративный прокси/шлюз, self-host IdP) подписан внутренним CA, которого нет в системном хранилище, а `security.tls` не задан.

**Решение:** задайте доверенный CA (для git-канала нужен именно файл):

```yaml
security:
  tls:
    caFile: /etc/synth/tls/ca.crt      # или caPem — сам PEM (взаимоисключающ с caFile)
```

или env `SYNTH_TLS_CA_FILE=/etc/synth/tls/ca.crt` (`caPem` — `SYNTH_TLS_CA_PEM`). Для mTLS добавьте `certFile`/`keyFile` (`SYNTH_TLS_CERT_FILE`/`SYNTH_TLS_KEY_FILE`). Битый/отсутствующий файл — fail-closed (понятная ошибка на старте, не тихий фоллбэк).

**Про `NODE_EXTRA_CA_CERTS`:** переменная теперь входит в **базовый** набор доверия (`getCACertificates('extra')` на Node ≥ 22.19, иначе читается файлом), но остаётся лишь совместимостью для дочерних процессов и **не** является конфигурацией Synth: пользовательский CA задавайте через `security.tls` (или UI), он дополнит системный набор.

### `The server does not support SSL connections`

**Симптом:** PostgreSQL-драйвер при старте падает с `The server does not support SSL connections`.

**Причина:** задан `storage.postgres.sslmode` (`require`/`verify-full`), а сервер БД TLS не поддерживает (или `pg_hba.conf` его не разрешает).

**Решение:** включите TLS на сервере БД либо уберите `sslmode` (или `sslmode: disable`) — но помните, что `disable` отключает и проверку сертификата.

### «TLS-параметры в DSN запрещены (обнаружено: …)»

**Симптом:** драйвер отвергает `storage.postgres.dsn` с сообщением про запрещённые TLS-параметры.

**Причина:** в DSN есть `sslmode`/`sslrootcert`/`sslcert`/`sslkey`/… — `pg` накладывает DSN поверх конфига (`Object.assign`) и молча перекрывает `ssl`-опции (вплоть до отключения TLS), поэтому они запрещены.

**Решение:** уберите TLS-параметры из DSN и задайте их там, где им место:

```yaml
storage:
  postgres:
    dsn: postgres://synth@db.internal:5432/synth   # без ?sslmode=…
    sslmode: verify-full                             # disable | require | verify-full
security:
  tls:
    caFile: /etc/synth/tls/ca.crt                    # CA для verify-full
```

### Проблемы git-over-https (клон/фетч с корпоративным CA)

**Симптом:** `project_repo_clone`/`git fetch` по https падает с ошибкой проверки сертификата.

**Причина:** git не доверяет CA сервера. Env-канал (`GIT_SSL_CAINFO`) недоступен: `git-service.ts` санитайзит окружение (`sanitizeGitEnv`/`allowEnvironment`).

**Решение:** задайте CA **файлом** через `security.tls.caFile` — git-канал передаёт его пер-вызовом (`git -c http.sslCAInfo=<path>`). `caPem` (PEM без файла) git-каналу недоступен — нужен именно `caFile`.

## 8. Исполнитель недоступен (split-топология)

**Симптомы:**

- control plane (backend) не стартует: в логе `remote execution is unavailable: …` или `исполнитель недоступен: fetch failed`; либо агентские команды падают с `EUNREACHABLE`;
- `docker compose --profile split up` — backend вrestart'ится, `synth-executor` не стартует: `[executor] обязательная переменная SYNTH_EXECUTOR_TOKEN не задана — исполнитель не стартует (fail-closed)`;
- исполнитель жив, но команды падают с `EWORKSPACE` / `cwd_outside_workspace`.

**Диагностика (по порядку):**

1. **Жив ли исполнитель и что он сообщает о себе:**

   ```bash
   docker compose --profile split exec synth-executor wget -qO- http://127.0.0.1:5100/health
   docker compose --profile split exec synth-executor wget -qO- \
     --header="Authorization: Bearer $SYNTH_EXECUTOR_TOKEN" http://127.0.0.1:5100/capabilities
   ```

   `/capabilities` отдаёт версию протокола и состав toolchain'а (`git`, `rg`, `python3`) — по нему видно, какой образ исполнителя запущен.

2. **Токен.** Без корректного bearer-токена исполнитель отвечает `401` (это нормально). Проверить пару «файл ↔ значение»:

   ```bash
   # значение, которое видит исполнитель (должно совпадать с содержимым файла)
   docker compose --profile split exec synth-executor printenv SYNTH_EXECUTOR_TOKEN
   # файл, который читает control plane
   docker compose --profile split exec synth-backend-split cat /etc/synth/executor/token
   ```

   Значения обязаны совпадать посимвольно. Control plane читает токен **только из файла** (`SYNTH_EXECUTION_TOKEN` — это путь, а не значение; инвариант 13).

3. **Режим и адрес.** `SYNTH_EXECUTION_MODE=remote` — переключатель запуска (инвариант 24): смена режима требует рестарта процесса, а не runtime-настройки. `SYNTH_EXECUTION_REMOTE_URL` должен указывать на **адрес исполнителя** (`http://synth-executor:5100` в compose, `http://<pod>:5100` в K3s), а не на control plane.

4. **Файл токена существует.** Если `.executor-token` не создан, Docker создал на его месте **каталог** — control plane читает его как файл и падает. Проверка: `docker compose --profile split exec synth-backend-split ls -l /etc/synth/executor/token` (ожидается regular file).

5. **Workspace совпадает.** Путь workspace у control plane и исполнителя должен быть одинаковым (`/var/synth/data/workspaces` в обоих). Иначе `cwd` не попадает в workspace исполнителя → `EWORKSPACE`.

6. **Поведение при недоступности.** По умолчанию `SYNTH_EXECUTION_FAIL_MODE=fail` — команда **не** выполняется локально (fail-closed). `inline-fallback` — осознанный обход изоляции (команда уйдёт в control plane); в managed-контуре его включать не стоит.

**Сквозная проверка:** `./scripts/e2e-executor.sh` поднимает настоящие control plane и исполнитель и проверяет маршрутизацию, fail-closed и 401 — см. [DEVELOPMENT.md](./DEVELOPMENT.md#сквозной-тест-control-plane--исполнитель).

## 9. 413 при загрузке вложения

`413 PAYLOAD_TOO_LARGE` (или `Request Entity Too Large`) при загрузке файла/вложения — сработал
**самый маленький** из лимитов на пути запроса. Проверять по порядку:

1. **Приложение** — `attachments.maxBytesPerFile` (по умолчанию 100 МиБ) и `maxBytesPerSession`
   (1 ГиБ): `config.yaml`, env `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE`, runtime
   `/api/v2/settings/attachments` (UI «Вложения»). Превышение даёт `413` с телом JSON и
   `error.details.maxBytesPerFile` (фактический предел) — значит, ответил backend. Эффективный
   серверный лимит UI берёт из `GET /api/v2/meta` (поле `attachments.maxBytesPerFile`): если он
   отличается от заданного в UI — значение зафиксировано env/деплоем и runtime-настройкой не
   переопределяется.
2. **nginx UI-пода** — `client_max_body_size` **вычисляется** entrypoint-скриптом образа
   (`docker/ui-entrypoint.d/15-synth-body-size.envsh`) из `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE` и
   `SYNTH_MAX_UPLOAD_BYTES`: `max(…, 100 МиБ) + 1 МиБ` (для 100 МиБ — `101m`). Явный
   `SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` (Helm — `ui.clientMaxBodySize`) — override. Симптом в логе —
   `client intended to send too large body`. Проверка: `kubectl -n <ns> logs deploy/synth-ui`.
   Значение читается nginx при старте ⇒ правка лимитов/override требует рестарта/передеплоя UI-пода.
3. **Ingress** — nginx-ingress: аннотация `nginx.ingress.kubernetes.io/proxy-body-size` (чарт ставит
   **то же вычисленное значение** — по умолчанию `101m`; override — `ui.clientMaxBodySize` /
   `ingress.annotations`); у Traefik лимита тела нет — искать другой прокси.
4. **Внешний Apache2** — `LimitRequestBody` (дефолт `0` — без лимита) и, если включён `mod_security`,
   `SecRequestBodyLimit` (его дефолт 12.5 МБ режет загрузки) / `SecRequestBodyNoFilesLimit`.
   Готовый блок конфигурации — [CONFIGURATION.md](./CONFIGURATION.md#лимиты-загрузки-и-обратный-прокси).

Проверка в обход UI (мимо браузера):

```bash
# подставьте свой хост/токен; файл ~100 МБ
head -c 104857600 /dev/urandom > /tmp/big.bin
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" \
  -F file=@/tmp/big.bin -F path=uploads/big.bin -F project_id=<id> \
  "https://<host>/api/v2/fs/upload"
```

- `201`/`200` — лимиты достаточны; `413` — смотреть, **кто** ответил (тело JSON от backend vs
  HTML от nginx/Apache), и поднимать соответствующий уровень.
- Транспортный лимит должен быть **не меньше** прикладного + запас на multipart-обвязку.

## 10. Расписания и таймеры молчат после раскатки (K3s/multi-replica)

**Симптом.** После `rollout`/`helm upgrade` cron-расписания не срабатывают, а таймеры и
будильники остаются в статусе `active` с прошедшим `fires_at` (`fired_at: null`, история
срабатываний не растёт). В логе пода — строки вида:

```text
[scheduler] не удалось стать лидером — тикер не запущен
[timers] не удалось стать лидером — тикер не запущен
```

При этом advisory-лок свободен:

```sql
select locktype, objid, pid, mode from pg_locks where locktype = 'advisory';  -- 0 строк
```

**Причина.** Гонка за лок при rolling update: старый под ещё держит advisory-лок, новый
стартует первым и `acquire()` проигрывает. До исправления (ADR-051, дополнение) выбор лидера
был **однократным** (`acquire()` в `start()`): проигравший процесс не создавал тикер вовсе и
не ретраил, поэтому оставался не-лидером навсегда — даже когда старый под умирал и лок
освобождался.

**Что делать.**

- **Версия с исправлением:** вмешательство не нужно — выбор лидера идёт периодически
  (`[leader] стал лидером (postgres)` в логе), тикеры живут всегда, потеря лидерства
  обнаруживается и перевыбирается. Проверить: `kubectl -n <ns> logs deploy/synth-backend | grep '\[leader\]'`.
- **Версия без исправления:** перезапустить под, который должен быть лидером
  (`kubectl -n <ns> rollout restart deploy/synth-backend`) — но только когда старый держатель
  лока уже завершил работу, иначе гонка повторится. Надёжнее — обновиться.

**Как проверить после исправления.**

1. В логе пода — ровно один переход `стал лидером` при старте (а не warn про
   «не удалось стать лидером»).
2. Лок занят одной репликой: `select pid, classid, objid from pg_locks where locktype='advisory';`
   — одна строка, `pid` = соединение лидера (пул лидера держит один постоянный клиент).
3. Просроченный таймер догоняется один раз: в истории (`GET /api/v2/timers/:id/firings`)
   одна запись с `scheduled_for` = исходное `fires_at`, статус таймера — `fired`.
4. Остановка лидера (`kubectl delete pod …`) переводит лидерство на живую реплику в течение
   интервала обслуживания (по умолчанию 5 с, не реже `scheduler.tickSec`).

**Отдельно.** При `scheduler.leaderElection: file` файловый лок обязан продлеваться (heartbeat):
раньше его продлевал только шедулер, а движок таймеров — нет; теперь heartbeat ведёт
координатор лидерства — общий для шедулера и таймеров.

## 11. Исполнитель недоступен: пул числится `ready`, пода нет

**Симптом.** Команды агента и чтение файлов падают с ошибкой вида:

```text
исполнитель профиля «default» не ответил за 27 с (пул project:<id>:exec:default):
исполнители не ответили на /capabilities. Пул мог не успеть запуститься —
повторите запрос через несколько секунд; если повторяется — проверьте provisioner и образ профиля.
```

Повтор не помогает, ошибка возвращается после паузы ~27 с (это окно прогрева
ленивого порта — сумма задержек `WARMUP_DELAYS_MS`), иногда «вспышками» по
нескольку сессий сразу.

**Причина (до фикса).** Запись пула в реестре provision'ера оставалась `ready`, а
пода уже не было:

1. reaper снял пул по `idleTimeoutMs` → `draining` → провайдер удалил под (grace
   30 с), запись живёт ещё `drainGraceMs`;
2. `ensure` в это окно возвращал **тот же** url и переводил запись обратно в
   `ready` — под не пересоздавался и release уже не происходил;
3. внешняя потеря пода (eviction, `kubectl delete pod`, node drain) вообще не
   проверялась: `ensure` не спрашивал провайдера, жив ли ресурс, а ретраи
   обновляли `lastUsedAt` — запись не проиделивалась никогда.

**Диагностика.**

1. Что думает provisioner о пуле:

   ```bash
   curl -sS -H "Authorization: Bearer $PROVISIONER_TOKEN" \
     http://<provisioner>:5200/v1/pools | jq '.pools[] | select(.key=="project:<id>:exec:default")'
   ```

   `state: "ready"` + `lastUsedAt` свежий ⇒ реестр уверен, что пул жив.

2. Есть ли под на самом деле:

   ```bash
   kubectl -n <ns> get pods -l synth.io/pool-hash=$(printf '%s' \
     'project:<id>:exec:default' | sha256sum | cut -c1-16) -o wide
   kubectl -n <ns> get pods | grep synth-pool     # то же без селектора
   ```

   Пусто (или под `Terminating`) при `state: "ready"` — это и есть «мёртвый» пул.

3. Метрики provisioner'а (`GET /metrics`, нужен bearer):

   - `synth_provisioner_pool_stale_total` — сколько раз обнаружен мёртвый пул и
     пересоздан (после фикса; до фикса счётчика нет);
   - `synth_provisioner_pool_recreated_total{reason="drain"|"stale"}` — по каким
     причинам пул пересоздавался;
   - `synth_provisioner_release_total{outcome=…}` — удаления (в т.ч. уборщиком);
     рост `outcome="error"` означает, что провайдер не смог удалить ресурс (права
     RBAC/недоступность API).

4. Логи provisioner'а: строки `[provisioner] создан пул …`, `… снятие пула …
   причина idle`, `… мёртвый пул … (stale)`, `… пересоздание пула …: причина
   drain|stale`. Токенов в них нет.

**Лечение (версия без фикса).** Заставить provisioner пересоздать ресурс:

```bash
curl -sS -X DELETE -H "Authorization: Bearer $PROVISIONER_TOKEN" \
  "http://<provisioner>:5200/v1/pools/$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' 'project:<id>:exec:default')"
```

Следующий вызов пула (любая команда агента) получит новый адрес и создастся под.
Если `DELETE` отвечает `404`/`500` — перезапустить provisioner
(`kubectl -n <ns> rollout restart deploy/<release>-provisioner`): запись реестра
живёт в памяти процесса, после рестарта `ensure` усыновит под по label либо
создаст новый.

**Что изменилось после фикса** (`packages/provisioner/src/pool-service.ts`,
`packages/core/src/execution/pooled-port.ts`):

- `ensure` не возвращает `draining`-запись: снятие доводится, ресурс создаётся
  заново;
- живость `ready`-пула подтверждается провайдером не чаще `verifyTtlMs`
  (дефолт 15 с): ресурса нет → пул пересоздаётся сам (метрика
  `pool_stale_total`), ошибка API мёртвым пулом не считается;
- клиент после ~27 с прогрева делает одну попытку лечения (`release` у
  provisioner'а + свежий адрес); вторая неудача в тексте ошибки помечена
  «Пул пересоздан принудительно» — значит provisioner выдал адрес, но
  исполнитель так и не ответил: смотреть образ профиля, `startTimeoutMs` и
  ресурсы пода.

Ручной `DELETE /v1/pools/<key>` остаётся рабочим и после фикса (ручное снятие
пула), но уже не требуется для восстановления.

## Где смотреть логи

| Сервис | Лог |
|--------|-----|
| backend | `tmp/backend.log` |
| UI | `tmp/ui.log` |
| core standalone | `tmp/core.log` |
| аудит LLM Gateway | `{dataDir}/audit/llm-gateway.jsonl` |
