# Чарт `synth`

Helm-чарт для развёртывания AI-платформы **Synth** для командной работы в Kubernetes:
**backend** (API Hub: OIDC/RBAC + встроенный движок, хранилище: JSON-файлы в PVC или
PostgreSQL) и
**ui** (React SPA под nginx, проксирует `/api /ws /auth /admin /health` на backend).

Чарт универсален: подходит для self-host у заказчиков. Self-hosted, enterprise-ready.
Все значения по умолчанию нейтральны — окружение задаётся своим `values`-файлом или `--set`/`--set-file`.
Канонический набор значений с комментариями — [`values.yaml`](./values.yaml);
примеры переопределений и плейсхолдеров (`<...>`) — ниже в этом README.

## Архитектура

| Сервис | Образ (по умолчанию) | Порт | Роль |
|---|---|---|---|
| `backend` | `git.itphx.ru/itphx/synth-backend` | 5000 | API Hub: OIDC + RBAC + движок; данные — JSON в PVC (по умолчанию) или PostgreSQL (`storage.backend: postgres`) |
| `ui` | `git.itphx.ru/itphx/synth-ui` | 8080 | React SPA под nginx; проксирует API на backend |
| `executor` | `git.itphx.ru/itphx/synth-executor` | 5100 | Опционально (ADR-077, split-режим): пул исполнителей с toolchain'ом; включается `executor.enabled: true` + `execution.mode: remote` |

Backend самодостаточен (встроенный движок + хранилище), поэтому отдельный runner
не разворачивается. Backend всегда 1 реплика (`backend.replicaCount`), чарт не
разворачивает HA: файловое хранилище не масштабируется, а PostgreSQL-бэкенд в
этом чарте — смена носителя данных, не переход на мультирепличный режим.
Если реплик несколько — нужны sticky-сессии (`backend.service.sessionAffinity`),
иначе теряются события чата (шина событий in-process): см. «Sticky-сессии при
нескольких репликах backend». При нескольких репликах UI привязка нужна и на
Service UI (`ui.service.sessionAffinity`) — иначе цепочка «клиент → UI-под →
backend-под» рвётся: см. «Привязка клиента к UI-поду».

## Требования

- Kubernetes ≥ 1.24, Helm 3.
- StorageClass для PVC backend (по умолчанию — класс кластера).
- (Опционально) Ingress-контроллер: nginx (по умолчанию) или Traefik — для
  авто-редиректа HTTP→HTTPS. Без контроллера чарт тоже работает
  (`ingress.controller: none`).
- Secret с секретами (см. ниже).
- (Опционально) PostgreSQL, если выбран `storage.backend: postgres`, и Secret с
  паролем БД — см. раздел «PostgreSQL как backend хранения».
- (Опционально, split-режим) RWX-том под общий workspace, образ
  `synth-executor` и Secret с токеном доверия — см. раздел «Исполнитель
  (split-режим, ADR-077)».

## Установка

```bash
helm repo add synth https://git.itphx.ru/api/packages/itphx/helm
helm repo update

# Минимальная установка (публичные образы, ingress выключен)
helm install synth synth/synth --namespace synth --create-namespace

# С values-файлом окружения
helm install synth ./charts/synth -f my-values.yaml --namespace synth --create-namespace
```

Из исходников репозитория:

```bash
helm lint charts/synth
helm template synth charts/synth
```

## Пример values-файла окружения

Компактный пример переопределений под конкретную инсталляцию (замените
плейсхолдеры `<...>`). Полный список ключей с комментариями — в `values.yaml`.

```yaml
# my-values.yaml
backend:
  image:
    tag: ""                     # пусто → .Chart.AppVersion
  persistence:
    size: 10Gi
    storageClass: "<class>"     # "" = storageClass по умолчанию кластера
  oidc:
    enabled: true
    issuer: "https://keycloak.example.com/realms/<realm>"
    clientId: "synth"
    redirectUri: "https://synth.example.com/auth/callback"
  resources:                    # подберите под нагрузку
    limits:   { cpu: 1000m, memory: 1Gi }
    requests: { cpu: 200m, memory: 256Mi }

ingress:
  enabled: true
  controller: nginx
  className: "nginx"            # "" = IngressClass по умолчанию
  redirectHttpToHttps: true     # нужен настроенный TLS (см. ingress.tls)
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
  hosts:
    - host: synth.example.com
      paths:
        - { path: /, pathType: Prefix }
  tls:
    - secretName: synth-tls     # существующий TLS-secret
      hosts: [synth.example.com]

# CA внутренней инфраструктуры удобно передавать файлом, а не встраивать PEM:
#   helm install synth ./charts/synth --set-file caCert=./my-ca.crt -f my-values.yaml
```

## Ключевые values

| Ключ | По умолчанию | Назначение |
|---|---|---|
| `backend.image.repository` | `git.itphx.ru/itphx/synth-backend` | Образ backend |
| `backend.image.tag` | `""` | Тег; пусто → `.Chart.AppVersion` |
| `backend.imagePullSecrets` | `[]` | Секреты для pull из реестра с авторизацией; для `git.itphx.ru/itphx` не нужны (публичный) |
| `backend.oidc.enabled` | `false` | Включить OIDC-вход |
| `backend.oidc.issuer` | `""` | Issuer IdP |
| `backend.oidc.clientId` | `""` | Client ID |
| `backend.oidc.redirectUri` | `""` | Redirect URI (callback) |
| `backend.auth.apiKey.enabled` | `false` | API-key режим без OIDC: env `SYNTH_API_KEY` (роль `ADMIN`) из Secret; взаимоисключает с `backend.oidc.enabled` |
| `backend.auth.apiKey.existingSecret` | `""` | Secret с ключом API (пусто → `secrets.existingSecret`) |
| `backend.auth.apiKey.secretKey` | `SYNTH_API_KEY` | Ключ внутри Secret, значение → env `SYNTH_API_KEY` (`optional: false`) |
| `backend.providers` | `[]` | Список LLM-провайдеров (`name/type/url/model/apiKey`) |
| `backend.persistence.*` | `enabled: true`, `10Gi` | PVC для JSON-данных |
| `backend.persistence.keepOnUninstall` | `false` | Не удалять PVC при `helm uninstall` (аннотация `helm.sh/resource-policy: keep` в манифесте релиза); для окружений, где данные нельзя терять |
| `backend.blobs.enabled` | `false` | Отдельный PVC под блобы (`{dataDir}/blobs`, ADR-116): `false` — блобы внутри тома `data` (см. «Блобы и несколько реплик») |
| `backend.blobs.size` / `.storageClass` | `20Gi` / `""` | Размер и класс тома блобов (пусто → класс по умолчанию кластера); при `backend.replicaCount > 1` класс должен уметь `ReadWriteMany` |
| `backend.blobs.accessMode` | `ReadWriteMany` | Режим доступа тома блобов; при `backend.replicaCount > 1` не-RWX режим → ошибка рендера (fail-closed) |
| `backend.blobs.existingClaim` | `""` | Готовый claim блобов (чарт PVC не создаёт, `accessMode` не проверяет) |
| `backend.blobs.keepOnUninstall` | `false` | Не удалять PVC блобов при `helm uninstall` (аннотация `helm.sh/resource-policy: keep`) |
| `backend.extraEnv` | `{}` | Доп. env для backend |
| `backend.podSecurityContext` | `fsGroup: 1000`, `fsGroupChangePolicy: OnRootMismatch` | Группа файлов томов и политика смены владельца: рекурсивный `chown` только при несовпадении корня (см. «NFS-том и смена владельца»). От `fsGroup` же зависит режим Secret-томов: задан → `0440`, `null` → `0444` (см. «Права файлов в Secret-томах») |
| `backend.progressDeadlineSeconds` | `1200` | Дедлайн прогресса rollout (`Deployment.spec.progressDeadlineSeconds`): медленный первый старт (chown тома, pull) не роняет релиз |
| `backend.restartMode` | `process` | Restart из UI: `process` \| `supervisor` \| `disabled` (env `SYNTH_RESTART_MODE`, см. «Перезапуск инстанса из UI») |
| `backend.readOnlyRootFilesystem` | `true` | Read-only корневая ФС контейнера backend'а (PROP-137 Ф2): `true` — только чтение + writable `emptyDir` на `/tmp` и `/home/synth`; `false` — записываемая корневая ФС (как в 137a). Итог = этот флаг **И** `backend.containerSecurityContext.readOnlyRootFilesystem` — выключить можно любым из двух (см. «Read-only rootfs и ownership-initContainer») |
| `backend.ownershipInitContainer.enabled` | `false` | Init-контейнер смены владельца тома данных (`chown -R 1000:1000`) перед стартом backend'а. Нужен только там, где `fsGroup` kubelet'а не действует (hostPath/NFS); для обычного PVC не нужен. Работает от root → несовместим с PSS `restricted` |
| `backend.ownershipInitContainer.image` | `""` | Образ init-контейнера; пусто → образ самого backend'а (в нём есть `sh` и `chown` busybox) |
| `backend.ownershipInitContainer.resources` | limits `100m`/128Mi, requests `10m`/32Mi | Ресурсы init-контейнера (одноразовая операция `chown`) |
| `backend.config` | `{}` | Декларативный `config.yaml` backend (монтируется в `/etc/synth`); сюда же домерживается секция `storage` из значений ниже |
| `backend.service.sessionAffinity` | `None` | Sticky-сессии Service backend'а: `None` \| `ClientIP`. Нужно при `backend.replicaCount > 1` — шина событий in-process (см. «Sticky-сессии при нескольких репликах backend») |
| `storage.backend` | `file` | Backend хранения (ADR-097): `file` \| `memory` \| `postgres` |
| `storage.postgres.host` | `""` | Хост БД (при `backend: postgres`) |
| `storage.postgres.port` | `5432` | Порт БД |
| `storage.postgres.database` | `""` | Имя БД |
| `storage.postgres.user` | `""` | Пользователь БД |
| `storage.postgres.schema` | `""` | Схема БД (namespace таблиц; пусто → схема драйвера) |
| `storage.postgres.ssl` | `false` | Legacy-флаг: `true` → `ssl: true` в конфиге (эквивалент `sslmode=require`); тонкий `sslmode` (`disable`\|`require`\|`verify-full`) задаётся через `backend.config.storage.postgres.sslmode` |
| `storage.postgres.poolMax` | `10` | Максимальный размер пула соединений |
| `storage.postgres.existingSecret` | `""` | Secret с паролем БД (пусто → `secrets.existingSecret`) |
| `storage.postgres.secretPasswordKey` | `SYNTH_POSTGRES_PASSWORD` | Ключ внутри Secret с паролем БД |
| `storage.degradedMode` | `""` | Задел деградации: `fallback-file` \| `halt` (пусто → дефолт core) |
| `storage.fallbackDir` | `""` | Каталог файлового фоллбека (пусто → `{dataDir}/fallback`) |
| `storage.maxUploadBytes` | `null` | Лимит файла для `POST /api/v2/fs/upload` (байт, env `SYNTH_MAX_UPLOAD_BYTES`); `null` → дефолт приложения 100 МиБ. Учитывается в транспортном лимите nginx/ingress |
| `attachments.maxBytesPerFile` | `null` | Предел размера одного вложения (байт, ADR-115) — **единый параметр деплоя**: backend + nginx UI-пода + ingress. `null` → дефолт 100 МиБ и runtime-настройка из админки; задан → фиксируется env |
| `execution.mode` | `inline` | Топология исполнения (ADR-077): `inline` (в процессе backend'а) \| `remote` (пул исполнителей); переключатель — параметр запуска, смена — рестарт |
| `execution.remote.url` | `[]` | Адреса исполнителей (список); пусто + `executor.enabled: true` → адрес Service пула |
| `execution.remote.timeoutMs` | `30000` | Таймаут exec-вызова (env `SYNTH_EXECUTION_TIMEOUT_MS`) |
| `execution.remote.concurrency` | `0` | Лимит одновременных exec-вызовов; `0` → env не выставляется (дефолт — число CPU) |
| `execution.remote.failMode` | `fail` | `fail` (fail-closed) \| `inline-fallback` (backend исполняет сам — обход изоляции) |
| `executor.enabled` | `false` | Включить split-режим: Deployment + Service + PVC пула исполнителей |
| `executor.replicaCount` | `1` | Размер пула исполнителей |
| `executor.podSecurityContext` | `fsGroup: 1000`, `fsGroupChangePolicy: OnRootMismatch` | Группа файлов общего тома и политика смены владельца: NFS-том workspace — десятки тысяч файлов, рекурсивный `chown` на каждом старте недопустим (см. «NFS-том и смена владельца»). От `fsGroup` зависит режим Secret-тома `executor-tls`: задан → `0440`, `null` → `0444` |
| `executor.progressDeadlineSeconds` | `1200` | Дедлайн прогресса rollout (`Deployment.spec.progressDeadlineSeconds`): медленный первый старт не роняет релиз |
| `executor.podAnnotations` / `executor.podLabels` | `{}` | Аннотации/метки пода исполнителя (`metadata.annotations`/`metadata.labels` шаблона Deployment'а) — например, подписи внешнего агрегатора (`prometheus.io/scrape`). Служебные ключи (`synth.io/build`, `synth.io/network`, `app.kubernetes.io/*`) приоритетнее: пользовательский ключ с тем же именем отбрасывается |
| `executor.readOnlyRootFilesystem` | `true` | Read-only корневая ФС контейнера исполнителя (PROP-137 Ф2): `true` — только чтение + writable `emptyDir` на `/tmp` (SSH-материал, логи фоновых процессов) и `/home/synth` (кэши pnpm/pip/corepack); `false` — записываемая корневая ФС. Итог = этот флаг **И** `executor.containerSecurityContext.readOnlyRootFilesystem` |
| `executor.ownershipInitContainer.enabled` | `false` | Init-контейнер смены владельца общего тома workspace (`chown -R 1000:1000`) перед стартом исполнителя. Нужен только для hostPath/NFS; для обычного PVC достаточно `fsGroup` + `OnRootMismatch`. Работает от root → несовместим с PSS `restricted` |
| `executor.ownershipInitContainer.image` | `""` | Образ init-контейнера; пусто → образ самого исполнителя (в нём есть `sh` и `chown` busybox) |
| `executor.ownershipInitContainer.resources` | limits `100m`/128Mi, requests `10m`/32Mi | Ресурсы init-контейнера (одноразовая операция `chown`) |
| `executor.image.repository` | `git.itphx.ru/itphx/synth-executor` | Образ исполнителя |
| `executor.image.tag` | `""` | Тег; пусто → `.Chart.AppVersion` |
| `executor.imagePullSecrets` | `[]` | Секреты для pull из реестра с авторизацией; для `git.itphx.ru/itphx` не нужны (публичный) |
| `executor.service.port` / `.targetPort` | `5100` / `5100` | Service исполнителя (его адрес — `SYNTH_EXECUTION_REMOTE_URL`) |
| `executor.service.sessionAffinity` | `None` | Привязка клиента к поду пула: `None` \| `ClientIP`. Нужна при `executor.replicaCount > 1` — браузерные MCP-сессии живут внутри под'а (см. «Привязка клиента к поду пула исполнителей») |
| `executor.resources` | limits `4`/8Gi, requests `1`/2Gi | Ресурсы исполнителя — **рабочее место агента**: сборка монорепо (`pnpm install`/`build`/`typecheck`) идёт минутами и требует CPU и памяти; прежние дефолты (200m/256Mi) для неё малы. Переопределяется своими значениями (`executor.resources.*`) |
| `executor.limits.maxConcurrency` / `.maxTimeoutMs` / `.maxOutputBytes` | `4` / `86400000` / `33554432` | Лимиты исполнителя (env `SYNTH_EXECUTOR_MAX_*`): таймаут сутки (потолок фонового режима, PROP-141), буфер вывода 32 МиБ (лог vite/tsc большой) |
| `executor.metrics.enabled` | `false` | Метрики исполнителя (ADR-077 шаг 7d; ADR-094): env `SYNTH_EXECUTOR_METRICS_ENABLED=true` → свой `GET /metrics`; выключено по умолчанию (404). См. «Метрики исполнителя» |
| `executor.mcp.enabled` | `true` | MCP-хостинг в исполнителе; `false` → env `SYNTH_EXECUTOR_MCP_SERVERS=""` (серверов нет, дефолт образа отключён) |
| `executor.mcp.servers` | `[]` | MCP-серверы, которые хостит исполнитель (stdio, ADR-077 шаг B1): `[{name, command, args, env}]` → env `SYNTH_EXECUTOR_MCP_SERVERS` (JSON). Пусто → env не выставляется, действует дефолт образа (у flavor'ов с браузером — Playwright MCP) |
| `executor.workspace.enabled` | `true` | Чарт управляет общим томом workspace (действует при `executor.enabled: true`) |
| `executor.workspace.existingClaim` / `.claimName` | `""` | Существующий claim (например, при отсутствии RWX-класса); пусто → claim создаёт чарт |
| `executor.workspace.accessMode` | `ReadWriteMany` | RWX обязателен: том общий для control plane и всех реплик исполнителя |
| `executor.workspace.size` / `.storageClass` | `10Gi` / `""` | Размер тома workspace (для тестовых стендов 5–10 ГБ достаточно) и класс хранилища — **должен поддерживать RWX** (в тестовом окружении: `nfs-rwx`); пусто → класс по умолчанию кластера |
| `executor.workspace.keepOnUninstall` | `false` | Не удалять PVC общего тома при `helm uninstall` (аннотация `helm.sh/resource-policy: keep` в манифесте релиза); включать, когда общий workspace нельзя терять — иначе PV класса с `reclaimPolicy: Retain` остаётся осиротевшим (вне релизов, без управления) |
| `executor.workspace.mountPath` | `/var/synth/data/workspaces` | Точка монтирования общего тома (одинаковая в backend и исполнителе) |
| `executor.workspace.backendWorkspacesRoot` | `""` | `storage.workspacesRoot` backend'а (env `SYNTH_WORKSPACES_ROOT`); пусто → дефолт `{dataDir}/workspaces` |
| `executor.networkClass` | `restricted` | Сетевой класс **статического** пула (`none`\|`restricted`\|`full`) — подпись `synth.io/network` пода исполнителя; селектор политики класса. Неизвестное значение — ошибка рендера (fail-closed). Для динамических пулов класс берётся из профиля provisioner'а |
| `executor.networkClasses.enabled` | `false` | `true` — рендерить NetworkPolicy на каждый класс (`none`/`restricted`/`full`); старая `executor.networkPolicy` при этом **не** рендерится (union правил ослабил бы `none`/`restricted`) |
| `executor.networkClasses.restrictedEgress` | `[]` | Allowlist egress для класса `restricted` (правила `networking.k8s.io/v1`); пусто → у `restricted` разрешён только DNS |
| `executor.networkPolicy.enabled` | `false` | NetworkPolicy пула: ingress — только от control plane, egress — по умолчанию только DNS. **Не рендерится**, если включён `executor.networkClasses.enabled` |
| `executor.networkPolicy.allowedEgress` | `[]` | Доп. egress-правила (формат `networking.k8s.io/v1`) |
| `executor.networkPolicy.metricsIngress` | `[]` | Доп. ingress-правила (формат `networking.k8s.io/v1`) — например, для скрейпа `/metrics` исполнителя Prometheus'ом из другого namespace. Добавляются **в дополнение** к правилу от control plane |
| `executor.token.existingSecret` | `""` | Secret с токеном доверия `synth_exec_…` (пусто → `secrets.existingSecret`) |
| `executor.token.secretKey` | `SYNTH_EXECUTION_TOKEN` | Ключ внутри Secret: backend читает файл, исполнитель — значение из `secretKeyRef` |
| `executor.tls.caSecret` | `""` | Secret с CA доверия git у исполнителя (пусто — выключено): монтируется в `/etc/synth/tls` (read-only), env `SYNTH_EXECUTOR_TLS_CA_FILE` |
| `executor.tls.caKey` | `ca.pem` | Ключ (имя файла CA) внутри `executor.tls.caSecret` |
| `executor.commandPolicy.enabled` | `false` | Внешний чекер команд (PROP-136b): env `SYNTH_EXECUTOR_COMMAND_POLICY_*` и Secret-том токена; выключено — поведение прежнее |
| `executor.commandPolicy.provider` | `http` | `http` \| `opa` (`http` — `POST {url}/v1/check`, `opa` — `POST {url}{opaPath}`); иное — ошибка рендера |
| `executor.commandPolicy.url` | `""` | Адрес чекера; **обязателен** при `enabled: true` (без него рендер падает — исполнитель не стартует, fail-closed) |
| `executor.commandPolicy.failMode` | `closed` | Недоступность чекера: `closed` → `deny`, `open` → `allow` + warning |
| `executor.commandPolicy.timeoutMs` / `.cacheTtlMs` | `2000` / `60000` | Таймаут запроса и TTL кэша вердиктов (`0` — без кэша) |
| `executor.commandPolicy.opaPath` | `/v1/data/synth/exec/decision` | Путь OPA-решения (`provider: opa`) |
| `executor.commandPolicy.token.existingSecret` | `""` | Secret с bearer-токеном чекера (пусто — без авторизации); монтируется файлом read-only, значение в values не хранится |
| `executor.commandPolicy.token.key` / `.mountPath` | `token` / `/etc/synth/command-policy/token` | Ключ внутри Secret и путь файла в контейнере (env `SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE`) |
| `provisioner.enabled` | `false` | Включить provisioner пулов (PROP-135 Ф4b-2b): Deployment + Service + RBAC; backend получает `SYNTH_EXECUTION_PROVIDER=http`. Требует `execution.mode: remote` |
| `provisioner.provider` | `static` | Провайдер пулов: `static` (адреса из конфигурации) \| `kubernetes` (под + Secret на пул) |
| `provisioner.image.repository` / `.tag` / `.pullPolicy` | `git.itphx.ru/itphx/synth-provisioner` / `""` / `IfNotPresent` | Образ provisioner'а (пусто → `.Chart.AppVersion`) |
| `provisioner.replicaCount` | `1` | Реплики provisioner'а (1 — нет распределённой блокировки выдачи пулов) |
| `provisioner.service.port` / `.targetPort` | `5200` / `5200` | Service provisioner'а (адрес → `SYNTH_EXECUTION_PROVISIONER_URL`) |
| `provisioner.token.existingSecret` / `.secretKey` | `""` / `SYNTH_PROVISIONER_TOKEN` | Secret с токеном (пусто → `secrets.existingSecret`): provisioner — значение в env, backend — файл `/etc/synth/provisioner-token/token` |
| `provisioner.serviceAccount.create` / `.name` | `true` / `""` | ServiceAccount provisioner'а (пусто → `<fullname>`); ему выдаётся Role на поды/секреты в namespace релиза |
| `provisioner.profiles` | `{}` | Профили исполнения: `{имя: {image, url, network, resources, annotations, labels, nodeSelector, tolerations, affinity, mcpServers, …}}` → env `SYNTH_PROVISIONER_PROFILES` (JSON). `static` — обязателен `url`, `kubernetes` — `image`; `network` — класс сети пула (`none`\|`restricted`\|`full`, дефолт `full`), см. §«Сетевые классы пулов»; `mcpServers` — MCP-серверы пула (`SYNTH_EXECUTOR_MCP_SERVERS` в поде), см. §«Браузерный профиль с MCP»; scheduling-поля и GPU-ресурсы — §«Scheduling-поля профиля» |
| `provisioner.staticPools` | `{}` | Точные пулы (static): ключ пула → адрес исполнителя → env `SYNTH_PROVISIONER_STATIC_POOLS` |
| `provisioner.kubernetes.workspacePvc` | `""` | PVC с рабочими каталогами проектов (обязателен при `provider: kubernetes`) |
| `provisioner.kubernetes.workspaceMount` | `/var/synth/data/workspaces` | Точка монтирования PVC в поде пула (должна совпадать с `executor.workspace.mountPath`) |
| `provisioner.kubernetes.serviceAccount` | `""` | ServiceAccount **подов пулов** (без прав на API; не путать с `provisioner.serviceAccount`) |
| `provisioner.kubernetes.imagePullSecrets` | `[]` | imagePullSecret'и подов пулов |
| `provisioner.kubernetes.apiServer` | `https://kubernetes.default.svc` | Адрес API Kubernetes для provisioner'а |
| `provisioner.kubernetes.startTimeoutMs` / `.pollIntervalMs` | `120000` / `1000` | Ожидание Running/Ready пода пула и период опроса |
| `provisioner.kubernetes.executorPort` / `.terminationGraceSeconds` | `5100` / `30` | Порт исполнителя в поде пула и grace-период удаления |
| `provisioner.kubernetes.fsGroup` | `1000` | `fsGroup` подов пулов → env `SYNTH_PROVISIONER_KUBERNETES_FS_GROUP`. `null` — не выставлять в pod spec: на NFS (общий `nfs-rwx`) kubelet иначе рекурсивно `chown`'ит весь том при старте пода (`VolumePermissionChangeInProgress`); uid 1000 и read-only root FS сохраняются. Ключ не задан — дефолт приложения `1000` |
| `provisioner.executorCommandPolicy.enabled` | `false` | Внешний чекер команд в подах динамических пулов (PROP-136b-2b): env в pod spec; только при `provider: kubernetes` |
| `provisioner.executorCommandPolicy.provider` / `.url` | `http` / `""` | Провайдер (`http`\|`opa`) и адрес чекера; `url` обязателен при `enabled: true` (ошибка рендера) |
| `provisioner.executorCommandPolicy.failMode` / `.timeoutMs` / `.cacheTtlMs` / `.opaPath` | `closed` / `2000` / `60000` / `/v1/data/synth/exec/decision` | Параметры политики, передаются в env пода пула |
| `provisioner.executorCommandPolicy.token.existingSecret` / `.key` | `""` / `token` | Secret с bearer-токеном чекера: значение идёт в env provisioner'а, затем в Secret пула (файл в поде); в values не хранится |
| `provisioner.idleTimeoutMs` / `.sessionIdleTimeoutMs` / `.maxLifetimeMs` | `900000` / `300000` / `43200000` | Idle-таймауты проектного/сессионного пула и предельное время жизни |
| `provisioner.drainGraceMs` / `.maxPools` / `.reaperIntervalMs` | `30000` / `50` / `30000` | Пауза drain→release, лимит живых пулов (сверх — 429), период уборщика |
| `provisioner.timeoutMs` | `150000` | Таймаут обращения backend'а к provisioner'у (env `SYNTH_EXECUTION_PROVISIONER_TIMEOUT_MS`); должен быть больше `provisioner.kubernetes.startTimeoutMs` |
| `provisioner.networkPolicy.enabled` | `false` | NetworkPolicy provisioner'а: ingress только от backend, egress — DNS (+ API при `kubernetes`) |
| `provisioner.networkPolicy.apiServerCidrs` | `[]` | CIDR'ы API Kubernetes для egress (обязательны при `provider: kubernetes` и включённой политике) |
| `provisioner.resources` | limits `500m`/256Mi, requests `50m`/64Mi | Ресурсы provisioner'а (пулы он не исполняет) |
| `provisioner.podSecurityContext` / `.containerSecurityContext` | uid 1000, drop ALL, read-only root FS | Изоляция процесса provisioner'а |
| `provisioner.readOnlyRootFilesystem` | `true` | Read-only корневая ФС контейнера provisioner'а (PROP-137 Ф2): `true` — только чтение + writable `emptyDir` на `/tmp`; `false` — записываемая корневая ФС. Итог = этот флаг **И** `provisioner.containerSecurityContext.readOnlyRootFilesystem` |
| `networkPolicy.enabled` | `false` | NetworkPolicy для **backend и UI** (аудит S6/F19): ingress закрывается (default-deny + точечные разрешения), egress backend'а по умолчанию не ограничивается. Нужен CNI с поддержкой NetworkPolicy; семантику `executor.networkPolicy`/`provisioner.networkPolicy` не меняет |
| `networkPolicy.ingressController.namespace` / `.podLabels` | `""` / `{}` | Namespace (label `kubernetes.io/metadata.name`) и, необязательно, лейблы подов ingress-контроллера/LB. Пусто → правило не рендерится, и ingress разрешается только собственными правилами (без них — запрещён полностью) |
| `networkPolicy.backend.enabled` / `networkPolicy.ui.enabled` | `true` / `true` | Тумблеры политик backend и UI при включённом `networkPolicy.enabled` |
| `networkPolicy.backend.egress.mode` | `allow-all` | `allow-all` — egress backend'а не ограничивается (LLM/MCP/IdP/SMTP/прокси — произвольные адреса); `restricted` — DNS + поды своего namespace + PostgreSQL (`storage.backend: postgres`) + `externalPorts` + `allowed`. Неизвестное значение — ошибка рендера (fail-closed) |
| `networkPolicy.backend.egress.postgresCidrs` / `.externalExceptCidrs` / `.externalPorts` / `.allowed` | `[]` / `[]` / `[443, 80]` / `[]` | Настройка `restricted`: CIDR'ы PostgreSQL (пусто → `0.0.0.0/0`), исключения из внешнего egress, внешние порты и доп. правила `networking.k8s.io/v1` |
| `networkPolicy.backend.ingress.metricsRules` / `.extraRules`, `networkPolicy.ui.ingress.extraRules`, `networkPolicy.ui.egress.allowed` | `[]` | Доп. правила (формат `networking.k8s.io/v1`): скрейп `/metrics`, прямой доступ к Service, доп. egress UI |
| `security.tls.existingSecret` | `""` | Secret с CA/клиентскими сертификатами → mount в `/etc/synth/tls` (ADR-099) |
| `security.tls.caKey` / `certKey` / `keyKey` | `""` | Ключи внутри Secret → `security.tls.{caFile,certFile,keyFile}` (путь `/etc/synth/tls/<key>`) |
| `security.tls.caFile` / `certFile` / `keyFile` | `""` | Явные пути внутри контейнера (когда файлы смонтированы вами) |
| `security.tls.rejectUnauthorized` | `""` | `""` (дефолт `true`) \| `"true"` \| `"false"` → `security.tls.rejectUnauthorized` |
| `metrics.enabled` | `false` | `GET /metrics` (ADR-094): env `SYNTH_METRICS_ENABLED=true`; выключено по умолчанию |
| `metrics.existingSecret` / `tokenKey` | `""` / `SYNTH_METRICS_TOKEN` | Bearer-токен `/metrics` из Secret (env `SYNTH_METRICS_TOKEN`, `optional` — см. `metrics.tokenOptional`) |
| `metrics.tokenOptional` | `true` | `optional` у `secretKeyRef` токена: `true` — отсутствие ключа не блокирует старт; `false` — pod ждёт Secret |
| `metrics.ingress.enabled` | `false` | Отдельный Ingress напрямую на backend Service для внешнего Prometheus (только вместе с `metrics.enabled`) |
| `metrics.ingress.className` | `""` | `ingressClassName` метрик-Ingress |
| `metrics.ingress.annotations` | `{}` | Аннотации метрик-Ingress |
| `metrics.ingress.hosts` | `[]` | Список `[{host, paths: [{path, pathType}]}]`; `pathType` по умолчанию `Prefix` |
| `metrics.ingress.tls` | `[]` | `tls`-блок метрик-Ingress |
| `metrics.prometheus.annotations` | `false` | Аннотации `prometheus.io/scrape`, `prometheus.io/port`, `prometheus.io/path` на pod (vanilla Prometheus) |
| `metrics.serviceMonitor.enabled` | `false` | Объект `ServiceMonitor` (Prometheus Operator; нужны CRD) |
| `metrics.serviceMonitor.interval` / `scrapeTimeout` | `30s` / `10s` | Параметры скрейпа ServiceMonitor |
| `metrics.serviceMonitor.labels` | `{}` | Доп. labels ServiceMonitor (например `release: kube-prometheus-stack`) |
| `metrics.serviceMonitor.namespaceSelector` | `{}` | `namespaceSelector` (пусто → namespace релиза) |
| `metrics.serviceMonitor.bearerTokenSecret.name` / `key` | `""` / `""` | Bearer для скрейпа при включённом токене |
| `grafana.dashboards.enabled` | `false` | ConfigMap с дашбордами и label `grafana_dashboard=1` (sidecar) |
| `grafana.dashboards.folder` | `""` | Аннотация `grafana_folder` (папка в Grafana) |
| `alerts.enabled` | `false` | `PrometheusRule` с правилами из `files/alerts/synth-rules.yaml` |
| `ui.image.repository` | `git.itphx.ru/itphx/synth-ui` | Образ UI |
| `ui.image.tag` | `""` | Тег; пусто → `.Chart.AppVersion` |
| `ui.imagePullSecrets` | `[]` | Секреты для pull из реестра с авторизацией; для `git.itphx.ru/itphx` не нужны (публичный) |
| `ui.extraEnv` | `{}` | Доп. env для контейнера UI (словарь имя → значение). `SYNTH_BACKEND_URL` — адрес backend'а, на который nginx проксирует `/api /ws /auth /admin /health`; по умолчанию — Service backend'а **текущего** релиза (см. «Адрес backend'а для UI») |
| `ui.clientMaxBodySize` | `""` | **Необязательный** override транспортного лимита (`client_max_body_size` nginx UI-пода, env `SYNTH_NGINX_CLIENT_MAX_BODY_SIZE`, и аннотация `proxy-body-size` nginx-ingress). Пусто → вычисляется из `attachments.maxBytesPerFile` и `storage.maxUploadBytes`: `max(…, 100 МиБ) + 1 МиБ` (для 100 МиБ — `101m`). См. «Лимит загрузки файлов (вложения)» |
| `ui.service.sessionAffinity` | `None` | Привязка клиента к UI-поду: `None` \| `ClientIP`. Нужна при `ui.replicaCount > 1` — стабильная цепочка «клиент → UI-под → backend-под» (см. «Привязка клиента к UI-поду») |
| `ingress.enabled` | `false` | Включить Ingress |
| `ingress.controller` | `nginx` | Ingress-контроллер: `nginx` \| `traefik` \| `none` |
| `ingress.className` | `""` | IngressClass |
| `ingress.annotations` | `{}` | Произвольные аннотации Ingress (мержатся с авто-аннотациями) |
| `ingress.redirectHttpToHttps` | `true` | HTTP→HTTPS-редирект (nginx: аннотация; traefik: CRD) |
| `ingress.entrypoints` | `""` | Traefik entrypoints (**только Traefik**; аннотация при непустом значении) |
| `ingress.hosts` | `[]` | Список хостов |
| `ingress.tls` | `[]` | TLS-секция Ingress |
| `secrets.existingSecret` | `synth-secrets` | Имя Secret с секретами |
| `installerKey.enabled` | `false` | Создать installer service-key (Secret + env `SYNTH_BOOTSTRAP_SERVICE_KEYS`) |
| `installerKey.label` | `addon-installer` | Метка installer-ключа |
| `installerKey.scopes` | `["addons:install"]` | Scope installer-ключа |
| `installerKey.roles` | `[]` | Роли синтетического пользователя (пусто → дефолт хранилища) |
| `installerKey.secretName` | `synth-installer-key` | Secret, создаваемый чартом (при пустом `existingSecret`) |
| `installerKey.existingSecret` | `""` | Готовый Secret с JSON для `SYNTH_BOOTSTRAP_SERVICE_KEYS` (тогда чарт Secret не создаёт) |
| `installerKey.bootstrapKey` | `bootstrap.json` | Ключ внутри Secret с JSON-массивом (для бутстрапа backend) |
| `installerKey.tokenKey` | `token` | Ключ внутри Secret с plaintext-токеном (для аддонов) |
| `caCert` | `""` | PEM внутреннего CA (опционально) |
| `extraObjects` | `[]` | Произвольные дополнительные манифесты (рендерятся как есть) |

## Адрес backend'а для UI (`SYNTH_BACKEND_URL`)

UI — это nginx, который проксирует `/api /ws /auth /admin /health` на backend.
Адрес backend'а задаётся **окружением**, а не зашит в образ:

| Что | Значение |
|---|---|
| Переменная | `SYNTH_BACKEND_URL` (значение целиком, с портом) |
| Дефолт в образе | `http://synth-backend:5000` (прежнее поведение) |
| Дефолт в чарте | `http://<имя Service backend'а этого релиза>:<порт Service>` |
| Переопределение | `ui.extraEnv.SYNTH_BACKEND_URL` |

В образе nginx-конфиг — **шаблон** (`/etc/nginx/templates/default.conf.template`),
entrypoint официального образа `nginx:alpine` подставляет в него переменные
окружения (`envsubst`). Подстановка ограничена фильтром
`NGINX_ENVSUBST_FILTER=SYNTH_BACKEND_URL|SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` — переменные самого nginx
(`$host`, `$remote_addr`, `$proxy_add_x_forwarded_for`, `$scheme`) не подменяются.

**Зачем это нужно.** Имя Service backend'а (`synth-backend`) — общее для всех
релизов чарта в namespace. Если в одном namespace развернуть **второй** инстанс
Synth, его UI (с зашитым адресом) молча проксировал бы на backend **основного**
инстанса: `/health` отдавал чужой `startedAt`, а OIDC-редирект уходил на чужой хост.
Сейчас адрес берётся из окружения, поэтому UI второго инстанса смотрит на свой
backend — при условии, что Service backend'а переименован (иначе имя в namespace
занято):

```yaml
# Второй инстанс в том же namespace: переименовываем Service backend'а —
# UI сам подхватит новое имя (SYNTH_BACKEND_URL = http://<имя>:5000).
backend:
  nameOverride: synth-backend-2   # → SYNTH_BACKEND_URL=http://synth-backend-2:5000
```

Переопределение адреса напрямую (например, backend вне кластера или за
балансировщиком):

```yaml
ui:
  extraEnv:
    SYNTH_BACKEND_URL: "http://backend.example.com:5000"
```

**Оговорка про отдельный namespace.** Разнесение инстансов по **разным
namespace'ам** — тоже рабочий вариант (имя `synth-backend` тогда не конфликтует);
дополнительный namespace ничего не требует от чарта. Значение `SYNTH_BACKEND_URL`
нужно, когда инстансы **в одном namespace** (или когда Service backend'а
переименован). Имя Service backend'а задаётся `backend.nameOverride` /
`backend.fullnameOverride`; корневой `nameOverride` на имя Service не влияет
(он меняет только labels).

## Sticky-сессии при нескольких репликах backend

Шина событий Synth — **in-process** (`packages/core/src/events/bus.ts`, ADR-077): событие,
опубликованное в реплике A, не доходит до WS/SSE-клиента, подключённого к реплике B. Поэтому при
`backend.replicaCount > 1` клиент (браузер) и его WS-соединение должны попадать на один под —
это и даёт `backend.service.sessionAffinity: ClientIP` на Service backend'а:

```yaml
backend:
  replicaCount: 2
  service:
    sessionAffinity: ClientIP
  persistence:
    accessMode: ReadWriteMany   # блобы общие для всех реплик (ADR-116), нужен RWX-класс
```

При `backend.replicaCount > 1` нужен ещё и **RWX-том под блобы** (вложения,
артефакты, логи): иначе рендер чарта падает — см. «Блобы и несколько реплик». В
примере выше режим тома данных задан явно; без RWX-класса
(`backend.persistence.accessMode: ReadWriteMany`) или отдельного
`backend.blobs.enabled: true` с RWX-классом `helm template` завершится ошибкой.

По умолчанию `None` — обычная балансировка, поле в манифест Service не попадает (дефолтный рендер
чарта не меняется побайтово).

**Оговорки — sticky по IP это компромисс:**

- пользователи за одним NAT делят один под;
- смена IP клиента (сеть оператора, VPN, мобильный интернет) перебрасывает его на другой под —
  события текущей сессии могут «потеряться» до переподключения WS;
- в типовой схеме чарта (ingress → UI nginx → Service backend'а) к backend'у подключается **пода UI**,
  поэтому `ClientIP` сводит весь трафик UI к одной реплике backend'а: события не теряются, но и
  нагрузка не распределяется. Распределение появится, когда источником соединения будет сам клиент
  (прямой доступ к Service backend'а) — либо когда шина событий станет внешней; при нескольких
  репликах UI привязку надо включать и на Service UI (`ui.service.sessionAffinity`), иначе цепочка
  «клиент → UI-под → backend-под» рвётся: см. «Привязка клиента к UI-поду»;
- полноценное решение — **внешний транспорт событий** (общий broker/шина между репликами вместо
  in-process) — это отдельная задача, sticky-сессии её не заменяют.

## Привязка клиента к UI-поду

Запрос идёт по цепочке **браузер → Service `synth-ui` → UI-под (nginx) → Service `synth-backend`
→ backend-под**. Привязка клиента была на Service backend'а (`backend.service.sessionAffinity`) и
на Service пула исполнителей (`executor.service.sessionAffinity`), но **не на Service UI**: клиент
чередовался между UI-под'ами, а для Service backend'а это **разные clientIP** — привязка control
plane держалась лишь в пределах одного UI-пода, и один backend-под обслуживал несколько UI-подов.

Поэтому у Service UI появилась своя привязка — по образцу остальных двух:

```yaml
ui:
  replicaCount: 2
  service:
    sessionAffinity: ClientIP
```

По умолчанию `None` — обычная балансировка, поле в манифест Service не попадает (дефолтный рендер
чарта не меняется побайтово).

**Оговорки:**

- при `ClientIP` клиент закрепляется за одним UI-под'ом, а значит и за одним backend-под'ом ⇒
  цепочка «клиент → UI-под → backend-под» стабильна, но реплики UI перестают быть взаимозаменяемыми
  по трафику (то же, что sticky-сессии backend'а: см. «Sticky-сессии при нескольких репликах
  backend»);
- реплик UI должно быть **не меньше**, чем реплик backend'а — иначе один backend-под обслуживает
  несколько UI-подов и часть трафика всё равно сходится к одному backend'у;
- sticky по IP — компромисс (пользователи за одним NAT, смена IP клиента): те же оговорки, что у
  `backend.service.sessionAffinity`;
- полноценное решение — **внешний транспорт событий** (PROP-104, общая шина между репликами вместо
  in-process) — отдельное предложение; привязка клиента его не заменяет.

## Лимит загрузки файлов (вложения)

Загрузка вложений и файлов в дерево (`POST /api/v2/fs/upload`) проходит через **несколько** лимитов,
и режет её самый маленький. Чтобы не настраивать каждое звено руками, чарт применяет **один
параметр** — `attachments.maxBytesPerFile` — на всех уровнях: backend, nginx UI-пода и
nginx-ingress. Транспортный лимит при этом **вычисляется**: `max(attachments.maxBytesPerFile,
storage.maxUploadBytes, 100 МиБ) + 1 МиБ` (запас на multipart-обвязку: заголовки, boundary).

| Уровень | Где | Значение в чарте |
|---|---|---|
| Приложение (вложения) | `attachments.maxBytesPerFile` — `config.yaml`, env `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE`, runtime-настройка `/api/v2/settings/attachments` | `attachments.maxBytesPerFile`; `null` → дефолт core **100 МиБ** (`104857600`) и управление из админки; задан → фиксируется env (runtime-настройка его не переопределяет) |
| Приложение (`/fs/upload`) | `storage.maxUploadBytes` — env `SYNTH_MAX_UPLOAD_BYTES` | `storage.maxUploadBytes`; `null` → дефолт приложения **100 МиБ** |
| nginx UI-пода (образ `synth-ui`) | `client_max_body_size` ← env `SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` | вычисляется: `max(attachments, storage, 100 МиБ) + 1 МиБ` (для 100 МиБ → `101m`); `ui.clientMaxBodySize` — необязательный override |
| nginx-ingress | аннотация `nginx.ingress.kubernetes.io/proxy-body-size` | то же вычисленное значение (при `ingress.controller: nginx`); переопределяется `ui.clientMaxBodySize` / `ingress.annotations` |
| Traefik | лимита тела нет | — |
| Внешний Apache2 | `LimitRequestBody`, при `mod_security` — `SecRequestBodyLimit` | вне чарта, см. `docs/CONFIGURATION.md` |

Значение ingress/nginx — **потолок** (транспорт), прикладной лимит **строже**: файл сверх
`attachments.maxBytesPerFile` отклоняет backend (JSON-`413`), а транспортный лимит лишь не даёт
запросу дойти до приложения (HTML-`413` от прокси). Нижняя граница 100 МиБ гарантирует, что
понижение лимита вложений не сломает загрузку файлов в дереве: у `/fs/upload` свой лимит
(`storage.maxUploadBytes`), и он тоже участвует в вычислении.

```yaml
attachments:
  # Единый параметр деплоя: backend + nginx UI-пода + ingress.
  # null — дефолт приложения 100 МиБ и runtime-настройка из админки.
  maxBytesPerFile: 104857600
storage:
  # Лимит POST /api/v2/fs/upload (учитывается в транспортном лимите).
  maxUploadBytes: 104857600
# Необязательный override транспортного лимита (обычно не нужен):
# ui:
#   clientMaxBodySize: "105m"
```

**Что важно знать:**

- дефолт nginx (`client_max_body_size 1m`) режет загрузку раньше приложения: без настройки
  `POST /api/v2/sessions/<id>/attachments` падал с `413 client intended to send too large body`;
- значение читается nginx при старте пода ⇒ изменение `attachments.maxBytesPerFile`,
  `storage.maxUploadBytes` или `ui.clientMaxBodySize` применяется после рестарта/передеплоя UI
  (rollout обновляет Deployment автоматически);
- `attachments.maxBytesPerFile` задаётся **и** в ConfigMap (`SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE`
  для backend), и в env UI-пода (`SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` — вычисленное значение), и в
  аннотацию ingress — оба уровня согласованы одним значением;
- `ui.clientMaxBodySize` и `ui.extraEnv.SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` применяются **поверх**
  вычисленного значения — это полный override, не «прибавка»;
- **миграция:** кто задавал `ui.clientMaxBodySize` — значение осталось рабочим override'ом; можно
  оставить как есть либо убрать его и управлять лимитом прикладным
  `attachments.maxBytesPerFile` (транспортный подтянется сам);
- тело multipart **буферизуется в память** и на UI-поде (nginx проксирует поток), и на backend'е:
  100 МБ × одновременные загрузки — это память; при больших значениях поднимайте
  `resources.limits.memory`;
- при явном override без запаса файл размером ровно в прикладной лимит вместе с multipart-обвязкой
  может превысить потолок — закладывайте +1 МиБ (вычисляемое значение уже это делает).

## Наблюдаемость

`GET /metrics` (формат Prometheus exposition 0.0.4) отдаётся на том же порту, что и API
(`backend.service.targetPort`), и **по умолчанию выключен** (ADR-094 п. 4). Кардинальность ограничена
контрактом: лейблы — только `method`, `route`, `status`, `provider`, `model`, `kind`, `outcome`,
`source`, `op`, `currency`, `backend`, `store`; SSE/WS в гистограмму длительности не попадают
(вместо них — gauge активных стримов).

Что включает какой флаг:

| Значение | Эффект |
|---|---|
| `metrics.enabled: true` | env `SYNTH_METRICS_ENABLED=true` → `/metrics` начинает отвечать |
| `metrics.existingSecret` + `metrics.tokenKey` | env `SYNTH_METRICS_TOKEN` из Secret (`optional` — см. `metrics.tokenOptional`) → `/metrics` требует `Authorization: Bearer …` |
| `metrics.prometheus.annotations: true` | аннотации `prometheus.io/scrape`, `prometheus.io/port`, `prometheus.io/path` на pod template |
| `metrics.serviceMonitor.enabled: true` | объект `ServiceMonitor` (Prometheus Operator; CRD обязательны) |
| `metrics.serviceMonitor.bearerTokenSecret` | bearer для скрейпа (обязателен, если включён токен) |
| `metrics.ingress.enabled: true` | отдельный Ingress напрямую на backend Service (внешний Prometheus; требует `metrics.enabled: true`) |
| `grafana.dashboards.enabled: true` | ConfigMap `*-grafana-dashboards` с label `grafana_dashboard=1` (sidecar) |
| `alerts.enabled: true` | `PrometheusRule` с правилами из `files/alerts/synth-rules.yaml` |

### Вариант 1 — vanilla Prometheus по аннотациям (без CRD)

```yaml
metrics:
  enabled: true
  prometheus:
    annotations: true
```

Prometheus должен вести job по `kubernetes_sd_configs` (роль pod), учитывающий `prometheus.io/*` —
это стандартный job `kubernetes-pods` из примеров Prometheus. Значение `prometheus.io/port` берётся из
`backend.service.targetPort` (дефолт `5000`), путь — `/metrics`.

### Вариант 2 — Prometheus Operator (ServiceMonitor)

```yaml
metrics:
  enabled: true
  serviceMonitor:
    enabled: true
    interval: 30s
    scrapeTimeout: 10s
    labels:
      release: kube-prometheus-stack   # label селектора вашего Prometheus
    namespaceSelector: {}              # пусто → namespace релиза
```

CRD `monitoring.coreos.com/v1` обязательны: при `serviceMonitor.enabled: true` без CRD установка
упадёт (это осознанно — молчаливое отсутствие скрейпа хуже ошибки).

### Вариант 3 — bearer-токен `/metrics`

```bash
kubectl -n synth create secret generic synth-metrics \
  --from-literal=SYNTH_METRICS_TOKEN="$(openssl rand -hex 32)"
```

```yaml
metrics:
  enabled: true
  existingSecret: synth-metrics
  tokenKey: SYNTH_METRICS_TOKEN
  serviceMonitor:
    enabled: true
    bearerTokenSecret:
      name: synth-metrics
      key: SYNTH_METRICS_TOKEN
```

`secretKeyRef` создаётся с `optional: true` (по умолчанию `metrics.tokenOptional: true`): отсутствие
ключа не блокирует старт pod'а. При `tokenOptional: false` pod ждёт появления Secret/ключа — это
рекомендуется для внешнего Ingress с токеном. При включённом токене и пустом `bearerTokenSecret`
скрейп получит 401 → алерт `SynthMetricsMissing`.

### Вариант 4 — внешний Prometheus через Ingress

Отдельный Ingress ведёт **напрямую на backend Service** (`/metrics` живёт на backend; UI-nginx его не
проксирует). Включайте вместе с `metrics.enabled` и токеном (для внешнего доступа — `tokenOptional: false`):

```yaml
metrics:
  enabled: true
  existingSecret: synth-metrics
  tokenOptional: false
  ingress:
    enabled: true
    className: traefik
    annotations:
      traefik.ingress.kubernetes.io/router.entrypoints: websecure
    hosts:
      - host: metrics.synth.example.com
        paths:
          - path: /metrics
            pathType: Prefix
    tls: []
```

URL скрейпа — `https://<host>/metrics` (при `tls: []` схему задаёт контроллер/аннотации; при необходимости
добавьте `tls`-блок с Secret сертификата). Токен передаётся Prometheus через `authorization.credentials_file`:

```yaml
scrape_configs:
  - job_name: synth
    scheme: https
    metrics_path: /metrics
    authorization:
      credentials_file: /etc/prometheus/synth-metrics-token
    static_configs:
      - targets: ["metrics.synth.example.com"]
```

### Вариант 5 — Grafana sidecar и алерты

```yaml
grafana:
  dashboards:
    enabled: true
    label: "1"                         # label, который ищет sidecar
    folder: Synth                      # аннотация grafana_folder (опционально)
    labels:
      release: kube-prometheus-stack   # чтобы ConfigMap попал в селектор sidecar'а
alerts:
  enabled: true
  labels:
    release: kube-prometheus-stack     # чтобы Prometheus выбрал PrometheusRule
```

Дашборды (`charts/synth/files/dashboards/`):

| Файл | Содержимое |
|---|---|
| `synth-overview.json` | Готовность (`synth_ready`), HTTP RED (RPS по route, доля 5xx, p95), in-flight, uptime/build, RSS/heap/CPU/event loop lag, `{dataDir}`/записи/деградация, сессии/стримы/очередь |
| `synth-llm.json` | запросы/ошибки/p95 по provider/model, токены по kind, ретраи, стоимость по currency, зеркало decision-метрик |
| `synth-events-ops.json` | ingest по source/outcome, решения Router по kind, журнал, шедулер (jobs/drift), webhooks, гибрид, remote p95 |
| `synth-memory.json` | память (ADR-107): факты по статусам, индексы по состояниям, объём корпуса индексов (чанки), сводка (активные факты / готовые индексы / чанки), вспоминания (запросы, попадания p50/p95, длительность p95), память в контексте (инжекты по block/status, средний размер блока) |

Все панели используют переменную `DS_PROMETHEUS` (datasource типа `prometheus`) — при импорте
выберите свой источник. После выбора datasource доступны переменные **«Окружение»** (`env`) и
**«Инстанс»** (`instance`): все запросы фильтруются `env=~"$env"` / `instance=~"$instance"`.
Кратко: `env` — надёжный признак среды (dev/test), `instance` — конкретная цель (`host:port`).
Правила алертов — обычный Prometheus-формат: тот же
`files/alerts/synth-rules.yaml` подключается к vanilla Prometheus через `rule_files`.
Правила env-aware: агрегаты группируются `by (env)`, и у алертов есть label `env`
(из scrape label) — один Prometheus может собирать dev и test без смешивания.

Проверка после применения:

```bash
kubectl -n synth port-forward deploy/synth-backend 5000:5000
curl -s localhost:5000/metrics | grep -c '^synth_'        # > 0
curl -s -o /dev/null -w '%{http_code}\n' localhost:5000/ready   # 200
```

Локальный стенд без кластера (Prometheus + Grafana + дашборды) —
`docker-compose.observability.yml`, инструкция — `deploy/observability/README.md`.

## Перезапуск инстанса из UI

В админ-разделе «Обслуживание → Перезапуск» (`GET/POST /api/v2/maintenance/restart`)
можно инициировать graceful restart инстанса: процесс завершается с кодом **75**
(`EX_TEMPFAIL`), а поднимает его заново супервизор.

- `backend.restartMode: process` (дефолт чарта) → env `SYNTH_RESTART_MODE=process`;
  Deployment имеет `restartPolicy: Always` (дефолт Kubernetes), поэтому pod
  перезапускается автоматически.
- `disabled` — кнопка в UI недоступна (`GET /restart` → `supported:false`,
  `POST /restart` → `409 RESTART_UNSUPPORTED`).
- `supervisor` — для локального `scripts/dev.sh` (не для кластера).

**Multi-replica.** Перезапускается только тот pod, который обработал запрос
(остальные реплики продолжают работать); соединения, попавшие на него, прерываются.
Чтобы перезапустить весь Deployment (например, после изменения `config.yaml`),
используйте rollout:

```bash
kubectl -n synth rollout restart deployment/<release>-synth-backend
```

Запрос рестарта фиксируется в журнале обслуживания (аудит `restart.requested`).

## Плагины: deploy-time каталог и управляемость (ADR-090, Ф5в)

Плагины, поставленные **образом или PVC**, ставятся и поднимаются при старте инстанса; такой
плагин нельзя снять или переустановить через API/CLI.

| Значение | Смысл | По умолчанию |
|---|---|---|
| `backend.plugins.deployDir` | каталог с бандлами внутри контейнера; пусто → берётся дефолт схемы (`/opt/synth/plugins`, путь в образе) | `''` (дефолт схемы) |
| `backend.plugins.deployTrust` | доверие образных бандлов (`builtin`/`verified`/`trusted`/`community`); ниже `plugins.trustFloor` — установка отклоняется | `trusted` |
| `backend.plugins.managedReadonly` | management-плагин (`source: 'deploy'`) нельзя снять/переустановить через API и CLI | `true` |
| `backend.plugins.deployVolume.enabled` | монтировать каталог плагинов из PVC | `false` |
| `backend.plugins.deployVolume.existingClaim` | **обязателен** при `enabled` — имя существующего PVC (класс хранения должен быть RWX, если реплик несколько) | `''` |
| `backend.plugins.deployVolume.mountPath` | точка монтирования в контейнере | `/opt/synth/plugins` |
| `backend.plugins.deployVolume.readOnly` | монтирование только на чтение | `true` |

```yaml
backend:
  plugins:
    deployDir: /opt/synth/plugins
    deployTrust: trusted
    managedReadonly: true
    deployVolume:
      enabled: true
      existingClaim: synth-plugin-deploy
      mountPath: /opt/synth/plugins
      readOnly: true
```

При `deployVolume.enabled` без `existingClaim` рендер **падает** с понятным сообщением — существующий
PVC обязателен (чарт не создаёт том под плагины сам: содержимое плагинов — под ответственностью
развёртывания). При выключенном `deployVolume` каталог берётся из образа (`/opt/synth/plugins`).

Образные плагины проходят **те же** проверки, что и обычные (манифест, доверие, скан, install-policy):
образ — доверенный источник кода, но не повод отключать проверку содержимого.

## Прокси с профилями и правилами

Прокси-конфигурация (включая `mode`/`profiles`/`rules`, ADR-099 п. 27) задаётся декларативно через
`backend.config.proxy` — чарт рендерит её в ConfigMap `config.yaml`:

```yaml
backend:
  config:
    proxy:
      enabled: true
      mode: all
      defaultProfile: default
      profiles:
        default:
          label: Corporate
          url: http://proxy.corp:3128
          auth: { type: basic, username: synth }
          tls: { caFile: /etc/synth/tls/proxy-ca.pem }
        llm:
          label: LLM egress
          url: https://llm-proxy.svc:8443
          auth: { type: basic, username: synth-llm }
      rules:
        - id: r_openai
          hosts: ["api.openai.com", "*.openai.com"]
          action: proxy
          profile: llm
        - hosts: ["*.corp.local", "10.0.0.0/8"]
          action: direct
      noProxy: ["localhost", ".svc"]
```

- **Пароли** в `config.yaml` не хранятся (инвариант 13): `default` — `SYNTH_PROXY_PASSWORD`,
  остальные профили — `SYNTH_PROXY_<NAME>_PASSWORD` (имя в верхнем регистре, `-` → `_`). Передайте их
  через `backend.extraEnv` из существующего Secret (или задайте файл `{dataDir}/secrets/proxy/…`).
- **TLS к прокси** — `proxy.profiles.<name>.tls` (`caFile`/`certFile`/`keyFile`): смонтируйте Secret в pod
  (по аналогии с `security.tls.existingSecret`, `/etc/synth/tls`) и укажите пути.
- **Применение** — при старте pod: после правки values нужен `helm upgrade` (или
  `kubectl rollout restart`), кнопка «Перезапуск» перезапускает только текущий pod.
- Профили/правила также редактируются в UI («Сеть» → «Прокси», runtime-override в `settings.json`/PG);
  `config.yaml` — базовый слой, UI его перекрывает (кроме явных `SYNTH_PROXY_*`).

## Secret с секретами

Чарт **не создаёт** Secret с секретами OIDC/провайдеров — он должен существовать в
namespace релиза. Имя задаётся `secrets.existingSecret` (по умолчанию `synth-secrets`).
Единственное исключение, когда чарт сам создаёт Secret — опция `installerKey` (см. ниже).

Ожидаемые ключи:

| Ключ | Когда нужен |
|---|---|
| `SYNTH_OIDC_CLIENT_SECRET` | при `backend.oidc.enabled: true` |
| `SYNTH_API_KEY` | при `backend.auth.apiKey.enabled: true` (ключ переопределяется `backend.auth.apiKey.secretKey`, Secret — `backend.auth.apiKey.existingSecret`) |
| `SYNTH_PROVIDER_<NAME>_API_KEY` | для каждого провайдера с `apiKey: true` (`<NAME>` — name в верхнем регистре, `-` → `_`) |
| `SYNTH_POSTGRES_PASSWORD` | при `storage.backend: postgres` — пароль БД (ключ переопределяется `storage.postgres.secretPasswordKey`, Secret — `storage.postgres.existingSecret`) |
| `SYNTH_EXECUTION_TOKEN` | при `execution.mode: remote` — токен доверия исполнителя `synth_exec_…` (ключ переопределяется `executor.token.secretKey`, Secret — `executor.token.existingSecret`) |

Пример:

```bash
kubectl create secret generic synth-secrets \
  --namespace synth \
  --from-literal=SYNTH_OIDC_CLIENT_SECRET='<client-secret>' \
  --from-literal=SYNTH_PROVIDER_OPENAI_API_KEY='<api-key>' \
  --from-literal=SYNTH_POSTGRES_PASSWORD='<db-password>'
```

Секреты можно создавать любым способом: вручную, External Secrets Operator,
sealed-secrets и т.п. Зашифрованных секретов в чарте нет.

> Пароль БД подключается как `optional: true` (env `SYNTH_POSTGRES_PASSWORD`): если
> ключа в Secret нет, под стартует без env, и core ищет пароль в файле
> `{dataDir}/secrets/postgres-password` (внутри PVC) — fallback для схем, где
> пароль лежит в томе, а не в Secret. Отсутствие пароля там, где он нужен,
> приводит к ошибке подключения в логах backend, а не к молчаливой работе.

### Права файлов в Secret-томах (`0440`/`0444`)

Secret-тома, которые чарт монтирует сам (`tls` — `security.tls.existingSecret`,
`executor-token` — `SYNTH_EXECUTION_TOKEN`, `executor-tls` —
`executor.tls.caSecret`), всегда монтируются `readOnly`, а режим файлов
**вычисляется** хелпером `synth.secretVolumeMode` из соответствующего
`podSecurityContext`:

- **`fsGroup` задан (дефолт `1000`)** → `defaultMode: 0440`: kubelet монтирует
  Secret как `root:root`, но при заданном `fsGroup` переводит группу файлов на
  этот `fsGroup` и добавляет её процессу в supplemental groups — процессу uid
  1000 (и любому другому uid в поде) достаточно группового чтения. Запись не
  нужна: том `readOnly`.
- **`fsGroup` не задан/`null`** (например, ради NFS-workspace — см. «NFS-том и
  смена владельца») → `defaultMode: 0444`: владелец и группа остаются `root`,
  группового доступа нет, поэтому файл должен быть читаем «остальным»
  (world-readable; это совместимость при `fsGroup: null`) — иначе процесс
  uid 1000 не прочитает токен исполнителя или CA.

Режим считается **отдельно** для backend (`backend.podSecurityContext`) и
исполнителя (`executor.podSecurityContext`): если у пода `fsGroup` отключён,
его Secret-тома получают `0444`, даже когда у второго пода `fsGroup` остался.
Тома, не содержащие секретов (PVC данных/blobs/workspace, ConfigMap), этот
хелпер не затрагивает — у них режим задаёт драйвер тома/чужой claim.

Смену группы и выдачу её процессу (supplemental groups) делает kubelet при
монтировании тома — для in-tree Secret-томов это штатное поведение (исключение
— CSI-тома с `fsGroupPolicy: None`, но секреты чарт так не монтирует).

## Read-only rootfs и ownership-initContainer (PROP-137 Ф2)

Runtime-образы Synth работают **non-root** (uid 1000; UI — uid 101) — см.
[MAINTENANCE.md](../../../docs/MAINTENANCE.md) §«Переход на non-root (PROP-137)».
Дополнительно чарт по умолчанию включает **read-only корневую ФС** у backend'а,
исполнителя и provisioner'а: образ/контейнер не может изменить ничего вне
явно примонтированных томов.

| Компонент | `readOnlyRootFilesystem` | Writable-тома | Флаг отключения |
|---|---|---|---|
| `backend` | `true` | `emptyDir` на `/tmp` и `/home/synth`; PVC данных (+ blobs) | `backend.readOnlyRootFilesystem: false` |
| `executor` | `true` | `emptyDir` на `/tmp` и `/home/synth`; PVC workspace | `executor.readOnlyRootFilesystem: false` |
| `provisioner` | `true` | `emptyDir` на `/tmp` | `provisioner.readOnlyRootFilesystem: false` |
| `ui` | `false` (исключение, см. ниже) | — | — |

### Зачем `emptyDir` на `/tmp` и `/home/synth`

При read-only корневой ФС **запись в образ невозможна**, а процессу Synth
писать нужно:

- **`/tmp`** — временные каталоги: staging распакованных плагинов
  (`engine/plugins/archive.ts`), SSH-материал (`git/ssh-env.ts`), временные
  каталоги медиа-раннера, логи фоновых процессов исполнителя
  (`os.tmpdir()` → `/tmp`).
- **`/home/synth`** — `HOME` процесса: кэши `pnpm`/`corepack`
  (`COREPACK_HOME`, `PNPM_HOME`), кэш `pip` (`PIP_CACHE_DIR`),
  `PYTHONUSERBASE` (`/home/synth/.local`).

Оба монтируются как `emptyDir` — то есть **эфемерно**: содержимое не переживает
перезапуск пода. Это осознанно: кэши пакетных менеджеров восстанавливаются, а
постоянные данные (сессии, проекты, секреты, блобы) лежат на PVC, который
mount'ится **отдельно** и остаётся writable. Пустоте `emptyDir` при старте
сбрасываются — поэтому `HOME` в контейнере не переживает idle-остановку пода
(решение владельца, PROP-137).

> ⚠️ Если отключить read-only rootfs (`*.readOnlyRootFilesystem: false`),
> `emptyDir`-тома **тоже не монтируются** — процесс пишет в слой контейнера
> (как в 137a). Этот режим — совместимость, а не рекомендация.

### UI — исключение

У UI read-only rootfs **не включается**. Образ `nginxinc/nginx-unprivileged`
(PROP-137 Ф3) на старте генерирует конфиг nginx из шаблонов
(`/etc/nginx/templates/*.template` → `/etc/nginx/conf.d/default.conf`) —
запись в `/etc/nginx/conf.d` на read-only корневой ФС невозможна, и nginx не
поднимется. Изоляция UI обеспечивается non-root (uid 101) и
`allowPrivilegeEscalation: false`.

### Ownership-initContainer (`*.ownershipInitContainer.enabled`)

**По умолчанию выключено** (`false`) у backend'а и исполнителя.

Init-контейнер монтирует те же тома, что и основной, и выполняет
`chown -R 1000:1000 <точка монтирования>` — разовая смена владельца перед
стартом процесса.

- **Зачем.** `podSecurityContext.fsGroup: 1000` + `fsGroupChangePolicy:
  OnRootMismatch` (дефолт чарта) покрывают **обычные PVC**: kubelet сам ставит
  группу тома. `fsGroup` **не действует** там, где владельца задаёт хост:
  `hostPath` и NFS-тома (часть CSI-драйверов/конфигураций). Для них нужен
  явный `chown` — его и делает init-контейнер.
- **Почему по умолчанию off.** Init-контейнер работает **от root**
  (`runAsUser: 0`, `runAsNonRoot: false`) — а Pod Security Standards
  `restricted` root-контейнер **запрещают**. В namespace с политикой
  `restricted` включение опции приведёт к отказу admission-контроллера.
  Для обычных PVC он не нужен вовсе.
- **Цена.** На NFS-томе workspace рекурсивный `chown` идёт по десяткам тысяч
  файлов (`node_modules`, рабочие каталоги) — процесс пода стартует минутами.
  Это повторяется при каждом старте пода (init-контейнер не идемпотентен по
  времени). Для больших томов оставьте `fsGroup` + `OnRootMismatch` и
  разово выполните `chown` вручную (см. [MAINTENANCE.md](../../../docs/MAINTENANCE.md)).
- **Образ.** По умолчанию — образ самого компонента (в `node:22-alpine` есть
  `sh` и `chown` из busybox). Свой образ (`*.ownershipInitContainer.image`)
  нужен, если в вашем образе этих утилит нет.

Включение:

```yaml
backend:
  ownershipInitContainer:
    enabled: true          # chown -R 1000:1000 на том данных
    # image: ""            # пусто → образ backend'а
    resources:
      limits:
        cpu: 100m
        memory: 128Mi
      requests:
        cpu: 10m
        memory: 32Mi
executor:
  ownershipInitContainer:
    enabled: true          # chown -R 1000:1000 на общий том workspace
```

### Как отключить read-only rootfs

Флагов два, и **любой** из них выключает режим (итог = И обоих):

```yaml
# верхний переключатель чарта
backend:
  readOnlyRootFilesystem: false
  # …или узкий — в самом контейнере:
  containerSecurityContext:
    readOnlyRootFilesystem: false
```

То же для `executor` и `provisioner`. Отключайте, если:

- процесс пишет куда-то ещё в корневой ФС (сторонний MCP-сервер, старая
  версия образа с `npm -g` вне `HOME`);
- в вашем кластере read-only rootfs не поддерживается (старые версии
  containerd/CRI);
- нужен «как было в 137a» режим при миграции.

## API-key режим без Keycloak

Backend можно поднять без внешнего IdP: один ключ `SYNTH_API_KEY` даёт роль
`ADMIN` (self-host, стенды и автоматизация). Ключ берётся **только из Secret**
(`secretKeyRef`) — в `values` и ConfigMap он не попадает, `backend.extraEnv`
для этого не нужен.

`backend.auth.apiKey.enabled` и `backend.oidc.enabled` **взаимоисключающие**:
при одновременном включении рендер чарта падает с понятной ошибкой (режимы не
смешиваются, приоритета «кто главнее» нет).

```bash
kubectl create secret generic synth-secrets \
  --namespace synth \
  --from-literal=SYNTH_API_KEY='<api-key>'

# из корня репозитория; при запуске из каталога чарта — -f examples/values-apikey.yaml
helm install synth synth/synth -f charts/synth/examples/values-apikey.yaml \
  --namespace synth --create-namespace
```

| Значение | Эффект |
|---|---|
| `backend.auth.apiKey.enabled: true` | env `SYNTH_API_KEY` из `secretKeyRef` (`optional: false` — pod ждёт появления Secret/ключа) |
| `backend.auth.apiKey.existingSecret` | Secret с ключом; пусто → `secrets.existingSecret` (`synth-secrets`) |
| `backend.auth.apiKey.secretKey` | Имя ключа внутри Secret (по умолчанию `SYNTH_API_KEY`) |
| `backend.oidc.enabled: true` | OIDC-режим; вместе с `apiKey.enabled` — ошибка рендера |

Готовые минимальные примеры без секретов: `examples/values-apikey.yaml`
(API-key) и `examples/values-keycloak.yaml` (OIDC) — замените плейсхолдеры
`<...>`.

## PostgreSQL как backend хранения (`storage.backend: postgres`)

ADR-096 / ADR-097: физический backend хранения выбирается значением
`storage.backend` — `file` (JSON-файлы в PVC, по умолчанию), `memory` (данные не
сохраняются — тесты/эмуляция), `postgres` (БД). Драйвер
`@itphx/synth-storage-postgres` и `pg` входят в образ backend (optionalDependencies
ядра) — доустанавливать в кластер ничего не нужно.

```yaml
# my-values.yaml — плейсхолдеры <...> заменить
storage:
  backend: postgres
  postgres:
    host: "synth-postgres.<namespace>.svc.cluster.local"
    port: 5432
    database: synth
    user: synth
    schema: synth          # "" → схема драйвера
    ssl: true              # sslmode=require
    poolMax: 10
    existingSecret: ""     # "" → secrets.existingSecret
    secretPasswordKey: SYNTH_POSTGRES_PASSWORD
  degradedMode: ""         # "" | fallback-file | halt (задел, см. ниже)
  fallbackDir: ""          # "" → {dataDir}/fallback
```

Пароль БД — только в Secret, не в values:

```bash
kubectl create secret generic synth-secrets -n <namespace> \
  --from-literal=SYNTH_POSTGRES_PASSWORD='<db-password>'
```

Что делает чарт:

- домерживает в `config.yaml` (`ConfigMap <release>-config` → `/etc/synth/config.yaml`)
  секцию `storage` **без пароля**: `storage.backend` + `storage.postgres.*`
  (`host`/`port`/`database`/`user`/`schema`/`ssl`/`poolMax`);
- прокидывает пароль **только** в env `SYNTH_POSTGRES_PASSWORD` из Secret
  (`secretKeyRef`, `optional: true`) — пароля нет ни в values, ни в ConfigMap;
- приоритет при конфликте: chart-значения `storage.*` **выше**
  `backend.config.storage.*` (глубокая домержка; остальные ключи `backend.config`
  сохраняются как есть).

Чего чарт намеренно не делает:

- **не задаёт `dsn`**: полная строка подключения почти всегда содержит пароль, а
  значение ушло бы в ConfigMap. Нужен DSN — задайте его сами в `backend.config`
  (без пароля) или отдельным env из вашего Secret.
- **не разворачивает PostgreSQL и не создаёт Secret с паролем** (как и остальные
  секреты чарта): БД и её креды — ответственность оператора (managed-сервис,
  оператор Zalando/Crunchy, helm-чарт БД). Локальный пример — профиль `postgres`
  в `docker-compose.yml` репозитория.
- **не проверяет БД в probes**: liveness/readiness смотрят `/health` (живость
  процесса backend). Выключать под из балансировки при недоступной БД нельзя:
  вместе с backend недоступен UI (nginx проксирует `/api`), а при
  `storage.degradedMode: fallback-file` деградация — штатный режим, а не отказ.
  DB-aware готовность подключайте внешним мониторингом БД; при необходимости —
  своим `CronJob` с `pg_isready`.
- **не бэкапит БД**: `synth backup` архивирует каталог данных, а при
  `backend: postgres` данные — в БД, поэтому бэкап/восстановление — средствами
  СУБД (`pg_dump`/`pg_basebackup`/pgBackRest, `CronJob` или managed-бэкап).

### TLS соединения с БД (`sslmode`)

Режим TLS задаётся `storage.postgres.sslmode` (`disable` | `require` | `verify-full`;
алиас `verify-ca` → `verify-full`). Отдельного value в чарте нет — задайте его через
`backend.config.storage.postgres.sslmode` (chart-значение `storage.postgres.ssl: true`
— legacy-эквивалент `require`):

```yaml
backend:
  config:
    storage:
      postgres:
        sslmode: verify-full
security:
  tls:
    existingSecret: corp-tls
    caKey: ca.crt
```

`verify-full` требует доверенный CA из `security.tls` — **fail-closed** без него.
**TLS-параметры в DSN запрещены** (`sslmode`/`sslrootcert`/`sslcert`/`sslkey`/…):
`pg` накладывает DSN поверх конфига (`Object.assign`) и молча перекрывает `ssl`-опции
(вплоть до отключения TLS), поэтому политика доверия задаётся только
`storage.postgres.sslmode` + `security.tls` (DSN при необходимости — без TLS-параметров).

### PVC при `backend: postgres` — только периферия

PVC (`backend.persistence.*`) остаётся смонтированным в `/var/synth/data`, но
хранит только периферию — «файловый периметр» (терминология `synth backup`):

- `secrets/` — мастер-ключ секретов at-rest (ADR-076), api-key, SSH-ключи агентов,
  при необходимости `postgres-password` (если пароль не в Secret);
- `meta.json` — версия схемы данных инстанса (ADR-092);
- `workspaces/` — рабочие каталоги проектов (файлы агента) и файловый фоллбек
  (`storage.fallbackDir`, по умолчанию `{dataDir}/fallback`);
- `blobs/` — корень blob-порта (вложения, артефакты, логи, содержимое скиллов;
  ADR-116) — байты остаются на томе даже при БД, см. «Блобы и несколько реплик»;
- `backups/` — архивы `synth backup`, если они пишутся в каталог данных.

Данные (сессии, проекты, сообщения, провайдеры/модели/агенты, события,
расписания, service-keys, webhooks) — в PostgreSQL. Следствия:

- **бэкап/восстановление данных — средствами СУБД**; `synth backup`/`synth restore`
  по каталогу данных не заменяют дамп БД (и не вернут данные БД);
- PVC всё ещё нужен (секреты/workspace) — не отключайте `backend.persistence`
  без отдельного хранилища для `secrets/`: иначе мастер-ключ и SSH-ключи окажутся
  в эфемерном слое;
- `backend.persistence.keepOnUninstall` защищает только PVC; БД — снаружи чарта.

### Миграции схемы

Драйвер применяет миграции при старте (`schemaMode=apply` по умолчанию) —
отдельная инициализация БД не нужна (достаточно прав на DDL в схеме). Вручную —
`synth migrate` (см. `docs/MAINTENANCE.md`).

### Задел деградации (`storage.degradedMode`)

`fallback-file` (дефолт core) — при недоступности БД инстанс переходит на файловое
хранилище в `storage.fallbackDir` (пусто → `{dataDir}/fallback`); `halt` — старт не
выполняется. Реализация — параллельная волна ADR-096; чарт лишь доводит значения
до `config.yaml` (env-переменных у этих ключей нет). Значение `storage.backend`
валидируется приложением (при неизвестном — ошибка старта), чарт его не проверяет.

## Блобы и несколько реплик

Блобы — это байты вложений сообщений, артефактов, логов фоновых процессов и
содержимого instance-скиллов (ADR-116). Порт `BlobStore` остаётся **файловым по
конструкции**: в базе лежат только ссылки (`blob_refs`), сами объекты — на томе,
корень — `{dataDir}/blobs` (в контейнере `/var/synth/data/blobs`).

| Что | Где лежит |
|---|---|
| `{dataDir}/blobs` — корень blob-порта | том блобов: подкаталог тома `data`, а при `backend.blobs.enabled: true` — отдельный PVC |
| `{dataDir}/secrets` — мастер-ключ at-rest, api-key, SSH-ключи | том `data` (всегда) |
| `{dataDir}/workspaces` — файлы проектов | том `data` либо общий том `executor.workspace`, если включён исполнитель |

### Когда нужен RWX

Каталог блобов читают и пишут **все** реплики backend'а: вложение, загруженное
через реплику A, должно читаться с реплики B (картинка в истории, повторный ход
агента, лог фонового процесса). Поэтому:

- `backend.replicaCount: 1` (дефолт) — достаточно RWO: блобы лежат внутри тома
  `data` (`backend.persistence.accessMode: ReadWriteOnce`), отдельный PVC не нужен;
- `backend.replicaCount > 1` — том с блобами обязан быть `ReadWriteMany`
  (NFS/CephFS/…). Иначе рендер чарта **падает с понятной ошибкой**: называется
  ключ (`backend.persistence.accessMode` или `backend.blobs.accessMode`) и
  текущее значение. Это намеренный fail-closed: с RWO каждая реплика увидела бы
  только свой том, и блобы «расползлись» бы по подам.

Проверка не применяется, если принесён готовый claim
(`backend.persistence.existingClaim` или `backend.blobs.existingClaim`): режим
такого тома задан вне чарта.

### Чем отличается `backend.blobs.enabled`

```yaml
backend:
  replicaCount: 2
  service:
    sessionAffinity: ClientIP
  blobs:
    enabled: true
    size: 20Gi
    storageClass: nfs-rwx       # класс с поддержкой ReadWriteMany
    accessMode: ReadWriteMany
```

- `false` (дефолт) — **один том**: блобы лежат в `{dataDir}/blobs` на PVC
  `backend.persistence` (`synth-backend-data` по умолчанию);
- `true` — **отдельный PVC** (`synth-backend-blobs` по умолчанию) монтируется в
  `/var/synth/data/blobs` (вложенное монтирование — см. «Вложенное монтирование
  (путь внутри пути)» в разделе исполнителя), том `data` остаётся под данные и
  секреты. Опция нужна, когда класс данных не умеет RWX, а под блобы есть
  отдельный RWX-класс, — или когда блобы растут и их хочется масштабировать
  независимо от данных;
- `backend.blobs.existingClaim` — свой claim: чарт PVC не создаёт, только
  монтирует указанный; `backend.blobs.keepOnUninstall` — не удалять PVC блобов
  при `helm uninstall` (аннотация `helm.sh/resource-policy: keep` в манифесте).

Путь `{dataDir}/blobs` — это корень blob-порта: опцией чарта он не меняется
(пути внутри порта относительные — `attachments/…`, `artifacts/…`, `skills/…`,
`processes/…`). В отдельный том `workspaces` и `secrets` **не переезжают**:
`workspaces` — это `executor.workspace` (общий том исполнения, ADR-077), а
`secrets` всегда живёт в томе данных (мастер-ключ at-rest, ADR-076).

## Исполнитель (split-режим, ADR-077)

По умолчанию Synth работает в **all-in-one** режиме: команды агентских тулов
(`execute_shell`, `grep_files`, python) исполняются в процессе backend'а
(`execution.mode: inline` — прежнее поведение, ничего не меняется).

Альтернатива — **split-топология**: backend становится тонким control plane
(сессии, история, контекст, permissions, RBAC/OIDC, LLM Gateway, API v2), а
команды исполняются в отдельных контейнерах-исполнителях (`synth-executor`) с
toolchain'ом (`git`, `ripgrep`, `python3`, `openssh-client`). Переключатель —
**параметр запуска** (`execution.mode`), смена режима требует рестарта процесса
(graceful shutdown, exit code 75).

| Роль | Что в ней | Env |
|---|---|---|
| control plane (`backend`) | сессии, история, контекст, permissions, LLM-вызовы, API v2 | `SYNTH_EXECUTION_MODE=remote`, `SYNTH_EXECUTION_REMOTE_URL`, `SYNTH_EXECUTION_TOKEN` (путь к файлу), `SYNTH_EXECUTION_TIMEOUT_MS`, `SYNTH_EXECUTION_FAIL_MODE` |
| исполнитель (`synth-executor`) | выполнение команд, разбор env, лимиты вывода, таймаут | `SYNTH_EXECUTOR_TOKEN` (значение), `SYNTH_EXECUTOR_WORKSPACE`, `SYNTH_EXECUTOR_HOST/PORT`, `SYNTH_EXECUTOR_MAX_*` |

### Требования

- **Класс хранилища с поддержкой RWX** под общий workspace: backend и все
  реплики исполнителя должны видеть одни и те же файлы, поэтому том обязан
  быть `ReadWriteMany` (RWX) — это NFS/CephFS-подобные классы, а не
  `local-path`/ReadWriteOnce. В тестовом окружении (K3s) такой класс —
  **`nfs-rwx`** (provisioner `nfs.csi.k8s.io`).
  Для NFS-томов с десятками тысяч файлов обязательна политика
  `fsGroupChangePolicy: OnRootMismatch` (дефолт чарта) — иначе kubelet на
  каждом старте пода рекурсивно меняет владельца тома и под висит в
  `ContainerCreating`; подробности — «NFS-том и смена владельца».
  Дефолт в чарте — пусто (класс по умолчанию кластера): чарт публикуемый, и
  класс конкретного окружения подставлять нельзя — у клиента без такого
  класса установка сломается. Задайте класс явно:

  ```yaml
  executor:
    enabled: true
    workspace:
      storageClass: nfs-rwx      # класс с поддержкой ReadWriteMany
      size: 10Gi                 # для тестовых стендов 5–10 ГБ достаточно
  ```

  Если в кластере **нет** RWX-класса — принесите свой существующий claim
  (accessMode `ReadWriteMany`):

  ```yaml
  executor:
    workspace:
      existingClaim: synth-shared-workspaces   # чарт PVC не создаёт
  ```

  Чарт не может проверить accessMode чужого claim — это на вас.
- **Secret с токеном доверия** `synth_exec_…` (см. ниже). Значение токена в
  `values`/ConfigMap не хранится (инвариант 13) — только ссылка на Secret и
  имя ключа.
- **Образ `synth-executor`** в реестре, из которого тянет кластер
  (`executor.image.repository`); образы публикуются в публичный реестр Gitea
  `git.itphx.ru/itphx`, поэтому `executor.imagePullSecrets` нужны только для pull
  из зеркала с авторизацией.
- **Пакет исполнителя в образе control plane**: режим `remote` подключает
  `@itphx/synth-executor` динамическим `import()` и **fail-closed** — без пакета
  процесс не стартует, а не уйдёт молча в `inline`. В официальном образе
  `synth-backend` пакет присутствует (optionalDependencies ядра) — при сборке
  своего образа не выбрасывайте optional-зависимости (`pnpm deploy --prod`
  **без** `--no-optional`).
- Backend остаётся **1 репликой** (файловое хранилище не масштабируется;
  несколько реплик control plane — только с PostgreSQL, см. раздел выше).

### Включение

```yaml
# my-values.yaml
execution:
  mode: remote                 # split-режим (переключатель — параметр запуска)
  remote:
    url: []                    # пусто → адрес Service пула (http://synth-executor:5100)
    timeoutMs: 30000
    concurrency: 0             # 0 → дефолт приложения (число CPU control plane)
    failMode: fail             # fail (fail-closed) | inline-fallback

executor:
  enabled: true
  replicaCount: 2              # размер пула
  image:
    repository: git.itphx.ru/itphx/synth-executor
    tag: ""                    # пусто → .Chart.AppVersion
  imagePullSecrets: []         # не нужны: git.itphx.ru/itphx публичный
  workspace:
    enabled: true
    accessMode: ReadWriteMany  # RWX обязателен
    size: 10Gi                 # для тестовых стендов 5–10 ГБ достаточно
    storageClass: nfs-rwx      # класс с поддержкой ReadWriteMany (K3s-тест)
  networkPolicy:
    enabled: true              # ограниченный egress (по умолчанию — только DNS)
  token:
    existingSecret: synth-secrets   # пусто → secrets.existingSecret
    secretKey: SYNTH_EXECUTION_TOKEN
```

Профиль исполнения можно **описать** (метаданные видны в админке «Исполнение» →
`GET /api/v2/execution/profiles` → `details`; на маршрутизацию и создание портов они
**не** влияют):

```yaml
execution:
  mode: remote
  remote:
    url: []
    profiles:
      default:
        description: "Инстанс-исполнитель test: backend+executor, полный toolchain (full)"
        image: "synth-executor:0.13.10-full"
        network: restricted           # none | restricted | full
    # Браузерный контур профилей (ADR-135 п. 10): отдельный каталог браузерных
    # имён (env SYNTH_EXECUTION_BROWSER_PROFILES у backend, csv). Пусто →
    # каталог равен [browserProfile]. Имена исключаются из exec-каталога.
    browserProfiles:
      - browser-full
      - browser-mobile
```

Браузерные имена из `execution.remote.browserProfiles` адресуются только пулу класса
`browser` (`project:<id>:browser:<profile>`); в `profiles` (exec) и в полях
`executor_profile` их нет. Метаданные профиля (образ/сеть/`mcpServers`) по-прежнему
описываются в `execution.remote.profiles` / `provisioner.profiles` под тем же именем.

```yaml
execution:
  mode: remote
  remote:
    profiles:
      browser-full:
        class: browser              # exec | browser | both (иначе — из browserProfiles/browserProfile)
        image: "synth-executor:0.13.10-full"
        network: full
        mcpServers: ["playwright-mcp"]
```

Чарт рендерит `execution.remote.profiles` в `config.yaml` backend'а (адреса исполнителей
по-прежнему идут через env `SYNTH_EXECUTION_*`); явный `backend.config.execution.remote.profiles`
приоритетнее по полям.

```bash
helm upgrade --install synth ./charts/synth -f my-values.yaml \
  --namespace synth --create-namespace
```

### Токен доверия (Secret)

Один Secret обслуживает обе стороны: backend получает токен **файлом**
(`/etc/synth/executor/token`, режим `0440` при заданном `fsGroup`, иначе `0444`
→ в env идёт путь), исполнитель —
**значением** в env (`secretKeyRef`). Токен на обеих сторонах совпадает, потому
что Secret и ключ общие.

```bash
# токен формата synth_exec_… (как service-key, ADR-052)
TOKEN="$(head -c 32 /dev/urandom | base64 | tr -d '=+/')"
kubectl create secret generic synth-secrets \
  --namespace synth \
  --from-literal=SYNTH_EXECUTION_TOKEN="synth_exec_${TOKEN}"
```

Проверка, что ключ на месте (значение не печатаем):

```bash
kubectl get secret synth-secrets -n synth -o jsonpath='{.data.SYNTH_EXECUTION_TOKEN}' | wc -c
```

Если Secret лежит в другом Secret'е/ключе — задайте
`executor.token.existingSecret` и `executor.token.secretKey`.

### Внешний чекер команд (PROP-136b)

Проверка `allow`/`deny` выполняется **на исполнителе до `spawn`** (контракты
`http-json`/`opa`, fail modes, кэш — [docs/EXECUTION.md](../../docs/EXECUTION.md)
§9.2). По умолчанию выключена: env `SYNTH_EXECUTOR_COMMAND_POLICY_*` не
рендерится, поведение прежнее.

```yaml
executor:
  commandPolicy:
    enabled: true
    provider: http                 # http | opa
    url: http://policy.synth.svc:8080
    failMode: closed               # managed: closed
    timeoutMs: 2000
    cacheTtlMs: 60000
    token:
      existingSecret: synth-exec-policy-token   # ключ с bearer-токеном
      key: token
      mountPath: /etc/synth/command-policy/token
```

> ⚠️ Включённый чекер **без `url`** — ошибка рендера: без адреса исполнитель не
> стартует (fail-closed). Без `token.existingSecret` чекер вызывается без
> авторизации.
>
> Токен — **только Secret** (инвариант 13): значение в values не хранится.
> Secret монтируется одним файлом (`items` → `token`) read-only в
> `token.mountPath`, режим — `0440` при заданном `fsGroup`, иначе `0444`
> (как у `executor-token`/`executor-tls`); исполнитель читает его при старте
> (нечитаемый файл → ошибка старта).

### Общий том workspace

Один PVC (RWX) монтируется **и в backend, и в исполнитель** по одному пути
(`executor.workspace.mountPath`, по умолчанию `/var/synth/data/workspaces`).
Путь внутри контейнера одинаков с обеих сторон — на этом держится containment
исполнителя (`cwd` обязан лежать внутри его workspace-корня, иначе — отказ
`EWORKSPACE`).

По умолчанию путь совпадает с дефолтом приложения `{dataDir}/workspaces`
(`storage.workspacesRoot`), поэтому каталоги проектов и default-workspace
попадают в общий том без дополнительной настройки. Если `mountPath` отличается
от `{dataDir}/workspaces` (например, изменён `storage.dataDir`) — задайте
`executor.workspace.backendWorkspacesRoot`, иначе backend создаст каталоги
проектов вне общего тома и исполнитель их не увидит:

```yaml
executor:
  workspace:
    mountPath: /mnt/synth-workspaces
    backendWorkspacesRoot: /mnt/synth-workspaces   # → env SYNTH_WORKSPACES_ROOT
```

Своего claim (например, в кластере без RWX-класса):

```yaml
executor:
  workspace:
    existingClaim: synth-shared-workspaces   # чарт PVC не создаёт
```

### NFS-том и смена владельца (`fsGroupChangePolicy`)

`backend.podSecurityContext` и `executor.podSecurityContext` задают
`fsGroup: 1000` — файлы тома должны принадлежать группе uid'а контейнера
(контракт образов, не меняйте). Политика смены владельца —
**`fsGroupChangePolicy: OnRootMismatch`**: kubelet меняет группу только если
корень тома уже не `1000`, а не рекурсивно на каждом старте пода.

Почему это важно: NFS-том workspace — это десятки тысяч файлов
(`node_modules`, рабочие каталоги проектов). С дефолтной политикой `Always`
kubelet при **каждом** старте пода рекурсивно обходит том и переписывает
владельца (`VolumePermissionChangeInProgress … processed N files`, ~7 тыс.
файлов/мин). На томе в 1.6 ГБ под висит в `ContainerCreating` 10–20 минут,
`progressDeadlineSeconds` (дефолт K8s — 600 с) истекает, Deployment уходит в
`Failed`, Helm-релиз — в `failed`, и Fleet ретраит развёртывание по кругу.

- **Первый старт после смены политики** всё равно сделает один проход (корень
  тома ещё не `1000`), но только один раз — дальше условие «корень уже нужной
  группы» выполняется, и обход не повторяется. Именно поэтому дефолт чарта —
  `progressDeadlineSeconds: 1200` (можно поднять ещё, если том большой или
  образ тянется медленно): медленный первый старт не должен ронять релиз.
- **Драйвер NFS** (`nfs.csi.k8s.io`, CSIDriver `fsGroupPolicy: File`) политику
  поддерживает — kubelet сам применяет её к монтированию; со стороны сервера
  NFS `chgrp` работает, если у клиента есть права на смену группы (root на
  клиенте, `no_root_squash` либо совпадение uid/gid).
- **`local-path`/RWO-тома** ничего не теряют: `OnRootMismatch` — та же
  семантика, только с проверкой корня; если корень тома уже `1000:1000` (так
  делают провижнеры, создающие каталог от `fsGroup`), рекурсивного обхода не
  было и раньше.

**Если `fsGroup` отключён (`fsGroup: null`).** Отключение убирает рекурсивный
`chown`, но вместе с ним и групповой доступ к secret-томам: файлы остаются
`root:root`, а процесс в контейнере работает под uid 1000. Поэтому режим
Secret-томов `tls` (`security.tls.existingSecret`), `executor-token`
(`SYNTH_EXECUTION_TOKEN`) и `executor-tls` (`executor.tls.caSecret`) чарт
**вычисляет** от `fsGroup` пода: при заданном `fsGroup` — `0440` (чтение по
группе), при `null` — `0444` (чтение «остальными», иначе процесс uid 1000 не
прочитает токен и CA: backend падает `executor token could not be read`). Тома
`readOnly`, запись не нужна ни в одной ветке; подробности — §«Права файлов в
Secret-томах».

Переопределить политику/дедлайн можно значениями:

```yaml
backend:
  progressDeadlineSeconds: 1800
  podSecurityContext:
    fsGroup: 1000
    fsGroupChangePolicy: OnRootMismatch   # либо Always (не рекомендуется на NFS)
executor:
  progressDeadlineSeconds: 1800
  podSecurityContext:
    fsGroup: 1000
    fsGroupChangePolicy: OnRootMismatch
```

### Ресурсы и лимиты исполнителя (рабочее место агента)

Исполнитель — это **рабочее место агента**, а не «прокси команд»: здесь агент
собирает монорепо (`pnpm install` → `pnpm build` → `pnpm typecheck`), крутит
тесты и пишет код. Отсюда дефолты:

| Параметр | Значение | Почему |
|---|---|---|
| `executor.resources.requests` | `cpu: 1`, `memory: 2Gi` | постоянная нагрузка сборки (tsc/vite — многопоточные) |
| `executor.resources.limits` | `cpu: 4`, `memory: 8Gi` | пик: сборка всех пакетов монорепо + node_modules в памяти |
| `executor.limits.maxTimeoutMs` | `86400000` (сутки) | потолок фонового режима (PROP-141): фоновый процесс не обрезается до 10 минут |
| `executor.limits.maxOutputBytes` | `33554432` (32 МиБ) | лог `vite`/`tsc` большой — прежних 10 МиБ обрезали вывод |

Переопределяются своими values (например, для лёгких сценариев «только чтение
и поиск»):

```yaml
executor:
  resources:
    requests:
      cpu: 500m
      memory: 1Gi
    limits:
      cpu: "2"
      memory: 4Gi
```

### Какой flavor умеет собирать Synth

Flavor'ы образа исполнителя (`synth-executor:<v>-<flavor>`) различаются
составом toolchain'а ([ADR-077](../../docs/arch_decisions/legacy/adr-077-runtime-toolchain.md)):

| Flavor | `pnpm install`/`build`/`typecheck` | `helm lint` | `ffmpeg` |
|---|---|---|---|
| `core` | нет (лёгкий образ: без pnpm) | нет | нет |
| `dev` | **да** (pnpm 12.14.0 + corepack) | **да** | **да** |
| `devops` | **да** | **да** | **да** |
| `browser` | нет (браузерные сценарии) | нет | **да** |
| `full` | **да** | **да** | **да** |

Итог: **собирать монорепо умеют `dev`, `devops` и `full`** — это те flavor'ы,
где есть pnpm с corepack. `core` — лёгкий образ (быстрый старт, без сборки),
`browser` — браузерные сценарии (Playwright/Chromium).

**Отдельного тома под кэш pnpm в чарте нет.** `pnpm install` в поде идёт
**в сеть** — нужен egress к npm-реестру; пакеты складываются в store внутри
контейнера (путь задаёт образ через `npm_config_store_dir`). Тома у
исполнителя два: общий workspace (`executor.workspace.*`) и данные инстанса.

### Remote builder для сборок (PROP-137)

Образы (`docker build`) собираются **не в поде**, а на удалённом builder'е.
В образах `devops`/`full` есть docker CLI, но **нет демона**, и чарт не
монтирует `docker.sock`: сокета, `--privileged` и hostPath-демона в чарте нет
и не будет. Сборка уходит по сети — `DOCKER_HOST` (docker API) или
`BUILDKIT_HOST` (BuildKit); контекст пакует CLI в поде, `.dockerignore`
работает на клиенте ([docs/EXECUTION.md](../../docs/EXECUTION.md) §10.2.1).

```yaml
# my-values.yaml — профиль пула с remote builder
provisioner:
  enabled: true
  provider: kubernetes
  token:
    existingSecret: synth-provisioner-token
  profiles:
    devops:
      description: "Профиль для сборок: docker CLI, remote builder, gVisor"  # видно в админке «Исполнение»
      image: git.itphx.ru/itphx/synth-executor:0.13.10-devops   # docker CLI в образе
      network: restricted          # к builder'у — правилом egress, не full «на всякий»
      resources:
        requests: {cpu: 1, memory: 2Gi}
        limits: {cpu: 4, memory: 8Gi}
      env:
        DOCKER_HOST: tcp://builder.example:2376
        DOCKER_TLS_VERIFY: "1"
        DOCKER_CERT_PATH: /etc/synth/builder-certs   # только ПУТЬ, не PEM
      mcpServers: []               # необязательно; дефолт образа остаётся
```

Сертификаты builder'а — **Secret** (значения в values не кладутся,
инвариант 13):

```bash
kubectl create secret generic synth-builder-certs -n synth \
  --from-file=ca.pem=./ca.pem --from-file=cert.pem=./cert.pem --from-file=key.pem=./key.pem
```

```yaml
# том readOnly /etc/synth/builder-certs ← Secret synth-builder-certs
# добавляет развёртывание: параметров монтирования в чарте нет
```

> ⚠️ **Профиль умеет только `env`.** `provisioner.profiles.<name>` не задаёт
> тома: у пода пула фиксированный набор (workspace PVC, `/tmp`, `/home/synth`,
> Secret токена). Поэтому `DOCKER_CERT_PATH` осмыслен только после того, как
> каталог сертификатов примонтирован развёртыванием; сам профиль несёт лишь
> путь.
>
> ⚠️ **Статический пул** (`executor` Deployment): `executor.extraEnv` и
> `extraVolumes` в чарте **нет** — env/тома такого пула задаёт владелец
> развёртывания (патч/свой манифест). Provisioner при `provider: static` env в
> под не добавляет.

**Сеть.** `restricted` (дефолт статического пула) разрешает только DNS —
адрес builder'а нужно внести в `executor.networkClasses.restrictedEgress`
(для динамического пула — класс из профиля + тот же allowlist, либо `full`).
Класс `none` означает, что сборка **невозможна**: egress нет вовсе, имя
builder'а не резолвится. Если builder недоступен или TLS не сходится, команда
падает в shell обычной ошибкой docker CLI (`Cannot connect to the Docker
daemon…`, `x509: …`) — это вывод `execute_shell`, а не состояние пула.

> **Без `--privileged` и без демона.** Rootless buildah — отдельный
> opt-in-профиль (subuid/subgid, `/dev/fuse`, userns), не дефолт; чарт его не
> настраивает. Развёртывание самого builder'а — внешняя инфраструктура, вне
> чарта.

### Вложенное монтирование (путь внутри пути)

У backend'а общий том workspace смонтирован **внутрь** тома данных: `data` →
`/var/synth/data`, workspace → `/var/synth/data/workspaces`. Такое вложение
(путь тома внутри пути другого тома) в Kubernetes разрешено:

- kubelet создаёт каталог точки монтирования внутри родительского тома —
  upstream `pkg/volume/util/nested_volumes.go`, `MakeNestedMountpoints`
  («creates mount points in baseDir for volumes mounted beneath name»);
- runtime монтирует тома **по возрастанию глубины пути** — containerd
  `internal/cri/opts/spec_opts.go`: «Sort mounts in number of parts. This
  ensures that high level mounts don't shadow other mounts» (сортировка по
  числу частей `ContainerPath`, родитель — первым).

Практические следствия:

- по пути `/var/synth/data/workspaces` виден **том workspace** (PVC
  исполнителя): он перекрывает (затеняет) одноимённый подкаталог тома `data`;
  всё остальное содержимое `/var/synth/data` (сессии, провайдеры, секреты)
  остаётся на томе `data`;
- каталог `workspaces` внутри тома `data` может существовать (пустой) — он не
  используется: всё, что backend пишет в `{dataDir}/workspaces`, попадает в
  общий RWX-том;
- у исполнителя вложенности нет: у него единственный том `workspace`,
  смонтированный по тому же пути `/var/synth/data/workspaces`.

Требования к путям (нарушение → «не тот том» и отказ `EWORKSPACE`):

1. путь тома workspace **глубже** пути тома данных
   (`/var/synth/data/workspaces` ⊂ `/var/synth/data`);
2. путь тома workspace **одинаковый** у backend'а и у исполнителя;
3. `backendWorkspacesRoot` совпадает с `mountPath` (иначе backend создаст
   каталоги проектов вне общего тома).

Осторожно с откатом: том workspace монтируется в backend только пока
`executor.enabled: true`. Если исполнитель выключить, backend останется без
этого монтирования и увидит пустой каталог `workspaces` на томе `data` —
файлы проектов при этом не удаляются, они лежат на RWX-PVC (их по-прежнему
видно исполнителям и в claim'е). Перед откатом на `inline` сохраните
workspace, если он нужен.

### MCP-серверы исполнителя (Playwright, ADR-077 шаг B1)

Исполнитель умеет **хостить MCP-серверы у себя** (stdio) и отдавать их
инструменты и вызовы по HTTP: `GET /mcp/servers`, `GET /mcp/tools`,
`POST /mcp/call` — всё под тем же bearer-токеном (protocol 2). Зачем: в
split-режиме control plane тонкий (в образе `synth-backend` нет Chromium), а
браузерные инструменты агенту нужны — значит и хостить их должен исполнитель.

`executor.mcp.servers` рендерится в env `SYNTH_EXECUTOR_MCP_SERVERS` (JSON):

```yaml
executor:
  mcp:
    servers:
      - name: playwright-mcp
        command: playwright-mcp
        args:
          - --headless
          - --no-sandbox                    # контейнер по умолчанию root; под uid 1000 безвреден
          - --executable-path
          - /opt/synth/browser/chrome       # стабильный симлинк tier 3 (не версионный каталог)
        env: {}
```

Почему именно такие аргументы:

- **`--executable-path` обязателен**: сам `playwright-mcp` по умолчанию ищет
  **Google Chrome** (`/opt/google/chrome/chrome`), которого в образе нет —
  падает с `Chromium distribution 'chrome' is not found`. Флага
  `--browser chromium` не существует (`--browser` = `chrome|firefox|webkit|msedge`).
- `/opt/synth/browser/chrome` — стабильный симлинк на фактический
  `chromium-<ревизия>/chrome-linux64/chrome` (создаёт `docker/install-tier-3.sh`
  резолвом по glob): номер ревизии меняется вместе с пином Playwright, и
  хардкодить его нельзя.
- **`--headless`** — в контейнере нет дисплея; **`--no-sandbox`** — образ
  по умолчанию работает под root (uid 0), без флага Chromium не стартует.
- Требуется flavor образа с браузером: `browser` или `full`
  (`executor.image.tag`/`repository` — под ваш реестр). В `slim`/`core`/`dev`
  браузера нет — сервер останется `down` с причиной в `GET /mcp/servers`.

Дефолт в `values.yaml` — пустой список: чарт ничего не навязывает. Образы
flavor'ов `browser`/`full` уже несут этот же дефолт в `ENV`, поэтому без
`executor.mcp.servers` Playwright MCP поднимется «из коробки». Список из
values **заменяет** дефолт образа целиком. Отключить MCP-хостинг совсем —
`executor.mcp.enabled: false` (рендерит `SYNTH_EXECUTOR_MCP_SERVERS=""` =
«серверов нет»); пустая строка трактуется именно так, а не как ошибка разбора.

`env` элемента — секреты MCP-сервера (токены SCM-хостингов). В `values` их
хранить нельзя (инвариант 13): передавайте из Secret (`secretKeyRef`) в
env-список; значения не логируются, не возвращаются в ответах и вычищаются из
текстов ошибок, а сама переменная удаляется из `process.env` после разбора.

Проверка:

```bash
kubectl exec -n synth deploy/synth-executor -- \
  sh -c 'wget -qO- --header="Authorization: Bearer $SYNTH_EXECUTOR_TOKEN" http://127.0.0.1:5100/mcp/servers' || true
# → [{"name":"playwright-mcp","status":"up","toolCount":25}]  (status до первого обращения — "idle")
```

### CA доверия git у исполнителя (ADR-077 «Обновлено 2026-10-26», (в))

В split-режиме git-команды исполняет **исполнитель**, а не control plane:
путь CA в контейнере backend'а в контейнере исполнителя не существует. Поэтому
CA — **конфигурация исполнителя**, а не пользовательский секрет: он монтируется
в pod исполнителя из Secret и передаётся процессу **путём** через env.

```yaml
executor:
  tls:
    caSecret: corp-ca        # имя Secret (пусто — выключено, дефолт)
    caKey: ca.pem            # ключ внутри Secret
```

Что это даёт:

- Secret монтируется в `/etc/synth/tls` **read-only** (режим `0440` при
  заданном `executor.podSecurityContext.fsGroup`, иначе `0444` — см. «Права
  файлов в Secret-томах»);
- исполнитель получает `SYNTH_EXECUTOR_TLS_CA_FILE=/etc/synth/tls/<caKey>` и
  добавляет его в окружение вызова env-каналом git ≥ 2.31
  (`GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.sslCAInfo`,
  `GIT_CONFIG_VALUE_0=<путь>`);
- `gitCaConfig()` control plane в remote-режиме **не** применяется — в argv
  попал бы путь файла, которого в исполнителе нет;
- **fail-closed**: `caSecret` задан, но файл не читается — исполнитель **не
  стартует** (иначе он считал бы, что доверяет CA, а git-команды падали бы с
  невнятной ошибкой TLS).

Значений PEM в `values.yaml` нет (инвариант 13) — только ссылка на Secret.
Пустой `caSecret` (дефолт) → том не монтируется, env не выставляется, манифесты
не меняются.

### Привязка клиента к поду пула исполнителей

Control plane ходит в пул исполнителей по **одному** адресу (ClusterIP Service
`synth-executor`), а балансировку по репликам делает Kubernetes — **per
TCP-соединение**. Браузерные MCP-сессии при этом живут **внутри пода**
исполнителя: `browser_navigate` открыл страницу на одном поде, а
`browser_evaluate` пришёл на другой — такой страницы там нет.

Поэтому у Service пула есть привязка клиента — по образцу
`backend.service.sessionAffinity` у control plane:

```yaml
executor:
  replicaCount: 2
  service:
    sessionAffinity: ClientIP
```

По умолчанию `None` — обычная балансировка, поле в манифест Service не попадает
(дефолтный рендер чарта не меняется побайтово).

**Оговорка — это плата за целостность браузерных сессий:** при `ClientIP` трафик
одного control plane закрепляется за **одним** подом пула, поэтому балансировка
идёт между репликами control plane (у каждой свой clientIP ⇒ свой под
исполнителя), а не между репликами пула. Полноценное решение — **внешний
транспорт событий** (PROP-104) — отдельное предложение; привязка клиента его не
заменяет.

### Ограничения и NetworkPolicy

- `NetworkPolicy` (`executor.networkPolicy.enabled`) по умолчанию разрешает
  **только DNS** — открытого egress в интернет нет. Добавьте нужные адреса
  (например, внешний git-репозиторий):

  ```yaml
  executor:
    networkPolicy:
      allowedEgress:
        - to: [{ipBlock: {cidr: 203.0.113.0/24}}]
          ports: [{protocol: TCP, port: 443}]
  ```

  ingress — только от pod'ов control plane (тот же namespace) на порт исполнителя.
- `failMode: fail` (дефолт) — при недоступном исполнителе инструмент
  недоступен с явной причиной; `inline-fallback` — backend исполнит команду
  сам (обход изоляции, включать осознанно).
- В исполнителе **нет** LLM-ключей, OIDC-секретов и чужих workspace: образ
  worker'а собирается отдельно от образа backend'а.
- `docker.sock` в исполнитель **не монтируется никогда**.
- Изоляция по **классам профиля** (`none|restricted|full`) — см. §«Сетевые
  классы пулов» ниже: при `executor.networkClasses.enabled: true` эта
  `networkPolicy` не рендерится (union правил ослабил бы `none`/`restricted`).

### Сетевые классы пулов (PROP-137b-2)

Изоляция пулов — **по классу профиля**, а не по адресам: каждый пул несёт
подпись `synth.io/network=<none|restricted|full>`, а чарт рендерит
NetworkPolicy на каждый класс. Классы одинаковы для **статического** пула
(Deployment исполнителя) и для **динамических** пулов provisioner'а.

```yaml
executor:
  networkClass: restricted          # класс статического пула
  networkClasses:
    enabled: true                   # рендерить политики классов
    restrictedEgress: []            # allowlist egress для `restricted`
```

| Класс | Ingress | Egress |
|---|---|---|
| `none` | от pod'ов backend'а и provisioner'а на порт исполнителя | **запрещён полностью** — в том числе DNS |
| `restricted` | тот же | DNS (kube-system, 53/udp+tcp) + `networkClasses.restrictedEgress` (пусто → только DNS) |
| `full` | тот же | не ограничивается (`policyTypes: [Ingress]`) |

Политики: `synth-executor-executor-net-none`,
`synth-executor-executor-net-restricted`, `synth-executor-executor-net-full`.

**Кто ставит подпись.** Статический пул — чарт (`executor.networkClass`).
Динамические пулы — **provisioner**: класс берётся из профиля
(`provisioner.profiles[].network`; если профиль класс не задал — `full`).

```yaml
provisioner:
  profiles:
    default:
      image: git.itphx.ru/itphx/synth-executor:0.13.10
      network: restricted           # none | restricted | full
```

**Ограничения.**

- Политики живут в **namespace чарта**. Поды динамических пулов provisioner'а
  создаются в том же namespace (`SYNTH_PROVISIONER_KUBERNETES_NAMESPACE` =
  `.Release.Namespace`), поэтому подпадают под них; provisioner, запущенный
  вне чарта с другим namespace, под эти политики **не** попадёт.
- CNI кластера должен **поддерживать NetworkPolicy** — иначе объекты есть, а
  ограничения не применяются (сеть как есть).
- Селектор политики — **только** подпись класса: в одном namespace под правила
  попадают все пулы этого класса (в т.ч. пулы другого релиза Synth, если он
  развёрнут в том же namespace).
- При `networkClasses.enabled: true` старая `executor.networkPolicy` **не
  рендерится**: правила нескольких NetworkPolicy складываются union'ом, и её
  egress-правила (DNS + `allowedEgress`) ослабили бы `none`/`restricted`.
- По той же причине **не применяется** `executor.networkPolicy.metricsIngress`:
  скрейп `/metrics` исполнителя Prometheus'ом из другого namespace при
  включённых классах требует отдельной политики.
- `none` — без egress вообще: DNS не разрешается (в том числе имена внутри
  кластера), поэтому git/npm внутри пула не работают.
- Правило «класс `full` — только если профиль явно разрешён в
  `project.executor.allowedProfiles`» (PROP-137) **не обеспечивается этой
  политикой**: чарт не знает, какой профиль выберет сессия. Потолок профилей —
  уровень core (`project.executor.allowedProfiles`), а сетевой класс пула
  определяется профилем provisioner'а (`profiles[].network`); согласовать их
  должен оператор.
- Неизвестный `executor.networkClass` — **ошибка рендера** (fail-closed): под
  с «чужой» подписью не попал бы ни в одну политику, то есть остался бы без
  ограничений.

### Метрики исполнителя

У исполнителя **свой** `/metrics` (ADR-077 шаг 7d; ADR-094) — выключен по
умолчанию, как `metrics.enabled` у control plane:

```yaml
executor:
  metrics:
    enabled: true          # → env SYNTH_EXECUTOR_METRICS_ENABLED=true
```

Эндпоинт — **вне** префиксов (как у backend'а): выключено → `404`; без
bearer-токена исполнителя → `401`; с токеном → `200`
(`text/plain; version=0.0.4`, `Cache-Control: no-store`).

**Скрейпить надо два эндпоинта** — они описывают разные стороны:

| Эндпоинт | Что видно | Серии |
|---|---|---|
| backend `/metrics` (control plane) | очередь и занятость пула, ожидание в очереди, **доставленные** исполнителю вызовы | `synth_executor_queue_depth`, `synth_executor_workers_busy`, `synth_executor_wait_seconds`, `synth_executor_commands_total{outcome}` |
| pod исполнителя `/metrics` | **исполненные** команды, их длительность, выполняющиеся сейчас, состояние MCP-серверов | `synth_executor_commands_total{outcome}`, `synth_executor_exec_duration_seconds`, `synth_executor_inflight`, `synth_executor_mcp_servers{status}` |

> ⚠️ **`synth_executor_commands_total` есть на обеих сторонах и считает разное.**
> На control plane это **доставленные исполнителю вызовы**, на исполнителе —
> **исполненные команды**. **Суммировать эти серии нельзя** (получится двойной
> счёт одной команды). Различайте их по лейблу `job` Prometheus
> (`synth-backend` vs `synth-executor`) — либо смотрите только одну сторону.

Пример `scrape_config` (отдельный `job` для пула; токен — **файлом**, значение
в конфиге не пишется):

```yaml
# prometheus.yml
scrape_configs:
  # control plane: очередь/занятость пула, ожидание, доставленные вызовы
  - job_name: synth-backend
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ["synth-backend:5000"]

  # пул исполнителей: исполненные команды, длительность, inflight, MCP-серверы
  - job_name: synth-executor
    metrics_path: /metrics
    scrape_interval: 15s
    # Bearer-токен исполнителя — ФАЙЛОМ (тот же Secret, что и у control plane:
    # executor.token.existingSecret / executor.token.secretKey).
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/synth-executor-token
    kubernetes_sd_configs:
      - role: pod
        namespaces:
          names: ["synth"]
        relabel_configs:
          - source_labels: [__meta_kubernetes_pod_label_app_kubernetes_io_component]
            action: keep
            regex: executor
          - source_labels: [__meta_kubernetes_pod_container_port_name]
            action: keep
            regex: http
          - source_labels: [__meta_kubernetes_pod_name]
            target_label: instance
```

Файл с токеном на узле Prometheus (значение не печатается):

```bash
mkdir -p /etc/prometheus/secrets
kubectl get secret synth-secrets -n synth \
  -o jsonpath='{.data.SYNTH_EXECUTION_TOKEN}' | base64 -d \
  > /etc/prometheus/secrets/synth-executor-token
chmod 0600 /etc/prometheus/secrets/synth-executor-token
```

Доступ Prometheus'а к пулу — правило ingress в NetworkPolicy пула
(`executor.networkPolicy.metricsIngress`; **в дополнение** к правилу от
control plane, не вместо него):

```yaml
executor:
  networkPolicy:
    metricsIngress:
      - from:
          - namespaceSelector:
              matchLabels:
                kubernetes.io/metadata.name: monitoring
        ports:
          - protocol: TCP
            port: 5100
```

> Оговорка: правило для скрейпа само по себе **не** включает egress-ограничения
> пула — те включаются только при `executor.networkPolicy.enabled: true`.
> Задавайте `metricsIngress` вместе с ним, если пулу нужен закрытый egress.

Каталог серий, алерты и диагностика — [docs/OBSERVABILITY.md](../../docs/OBSERVABILITY.md)
§«Исполнитель (split-режим)» и [docs/MAINTENANCE.md](../../docs/MAINTENANCE.md)
§«Метрики исполнителя и диагностика split-режима».

### Как проверить

```bash
kubectl get pods -n synth -l app.kubernetes.io/component=executor
kubectl logs -n synth deploy/synth-executor | head

# рукопожатие исполнителя (токен обязателен)
kubectl run -n synth curl --rm -it --restart=Never --image=curlimages/curl -- \
  curl -sS -H "Authorization: Bearer synth_exec_…" http://synth-executor:5100/capabilities
# → {"protocol":2,"toolchain":{...},"os":"linux","arch":"x64","node":"v22..."}

# пул виден со стороны control plane
kubectl exec -n synth deploy/synth-backend -- printenv SYNTH_EXECUTION_MODE SYNTH_EXECUTION_REMOTE_URL
```

Проверка тома workspace — claim действительно **RWX** (поле в PVC называется
`spec.accessModes`, во множественном числе):

```bash
# accessMode всех claim'ов в namespace: у claim'а исполнителя — ReadWriteMany
kubectl get pvc -n synth -o jsonpath='{.items[*].spec.accessModes}'
# → ["ReadWriteOnce"] ["ReadWriteMany"]

# claim исполнителя: нужный класс (в тестовом окружении — nfs-rwx)
kubectl get pvc -n synth -l app.kubernetes.io/component=executor \
  -o jsonpath='{range .items[*]}{.metadata.name}{" -> "}{.spec.storageClassName}{" "}{.spec.accessModes}{"\n"}{end}'
# → synth-executor-workspace -> nfs-rwx ["ReadWriteMany"]
```

Проверка, что backend и исполнитель монтируют **один и тот же** claim по
**одинаковому** пути (иначе исполнитель не увидит каталоги проектов, а
containment отклонит `cwd` с `EWORKSPACE`):

```bash
# точки монтирования
kubectl get deploy synth-backend -n synth \
  -o jsonpath='{range .spec.template.spec.containers[*].volumeMounts[*]}{.name}{" -> "}{.mountPath}{"\n"}{end}'
# → data -> /var/synth/data
# → executor-workspace -> /var/synth/data/workspaces

kubectl get deploy synth-executor -n synth \
  -o jsonpath='{range .spec.template.spec.containers[*].volumeMounts[*]}{.name}{" -> "}{.mountPath}{"\n"}{end}'
# → workspace -> /var/synth/data/workspaces

# источник тома — один и тот же claim
kubectl get deploy synth-backend -n synth \
  -o jsonpath='{range .spec.template.spec.volumes[*]}{.name}{" -> "}{.persistentVolumeClaim.claimName}{"\n"}{end}'
# → executor-workspace -> synth-executor-workspace

kubectl get deploy synth-executor -n synth \
  -o jsonpath='{range .spec.template.spec.volumes[*]}{.name}{" -> "}{.persistentVolumeClaim.claimName}{"\n"}{end}'
# → workspace -> synth-executor-workspace
```

У backend'а путь workspace **вложен** в путь тома данных
(`/var/synth/data/workspaces` ⊂ `/var/synth/data`) — это разрешено, том
workspace перекрывает поддерево (см. «Вложенное монтирование» выше).

Если backend не стартует с `SYNTH_EXECUTION_MODE=remote` — проверьте, что Secret
с токеном существует и в нём есть нужный ключ: режим `remote` **fail-closed**
(процесс не поднимется, а не уйдёт молча в `inline`).

## Provisioner пулов (PROP-135 Ф4b-2b)

Отдельный сервис `synth-provisioner` (`@itphx/synth-provisioner`) выдаёт
control plane **адрес и токен пула** исполнителей: `POST /v1/pools` →
`{url, token}`. Backend при этом работает с провайдером пулов `http`
(`execution.remote.provider`), а не со статическим списком адресов.

```text
backend (control plane)  ──POST /v1/pools──▶  synth-provisioner:5200
        │                                            │ create pod + secret (kubernetes)
        └──────────── HTTP exec ──▶ pod пула ◀────────┘ адрес пода (podIP:5100)
```

Включается двумя независимыми переключателями:

```yaml
execution:
  mode: remote          # без этого backend останется в inline, provisioner не используется
provisioner:
  enabled: true
```

> ⚠️ `static` без `profiles`/`staticPools` и `kubernetes` без `profiles` —
> процесс **не стартует** (fail-closed, `CrashLoopBackOff`): чарт дефолтных
> профилей не подставляет.

### Провайдеры

| Провайдер | Что выдаёт | Изоляция пулов | Нужен API кластера |
|---|---|---|---|
| `static` | адрес из `profiles[].url` / `staticPools` | нет (ключ пула игнорируется) | нет |
| `kubernetes` | под с образом профиля + Secret с токеном | да (под на каждый ключ пула) | да (RBAC + ServiceAccount-токен) |

Динамический пул получает подпись `synth.io/network` из **профиля**
(`profiles[].network`; если профиль класс не задал — `full`) — под неё
рендерится NetworkPolicy класса, см. §«Сетевые классы пулов».

> Профили пулов можно задавать и **из UI инстанса** (раздел «Исполнение»):
> backend шлёт provisioner'у спецификацию профиля (`profileSpec` в
> `POST /v1/pools`), и под поднимается по ней — без правки values. Значения
> `provisioner.profiles` остаются **базой/фолбэком**: каталог provisioner'а
> используется для профилей, которых нет в каталоге инстанса. Provisioner
> новой версии нужно обновить раньше backend'а (старый отвергнет тело с
> `profileSpec` — `400 invalid_request`).

### Scheduling-поля профиля (GPU-ноды, tolerations)

Профиль может задать **размещение** пода пула в кластере: аннотации/метки,
отбор нод, toleration'ы и affinity. Поля одинаковы в
`execution.remote.profiles` (каталог инстанса → `config.yaml` backend'а) и в
`provisioner.profiles` (фолбэк provisioner'а):

```yaml
execution:
  remote:
    profiles:
      gpu:
        image: git.itphx.ru/itphx/synth-executor:0.13.10-full
        # произвольные аннотации/метки пода (служебные synth.io/* приоритетнее)
        annotations:
          example.com/owner: platform
        labels:
          example.com/tier: gpu
        # отбор нод
        nodeSelector:
          nvidia.com/gpu.present: "true"
        # toleration'ы (tainted-ноды)
        tolerations:
          - key: nvidia.com/gpu
            operator: Exists
            effect: NoSchedule
        # ресурсы — произвольный список ключей (GPU)
        resources:
          requests:
            cpu: "1"
            nvidia.com/gpu: "1"
          limits:
            nvidia.com/gpu: "1"
```

Значения ресурсов проверяются как **quantity** Kubernetes (`500m`, `2`, `4Gi`),
`affinity` — passthrough до 8 КиБ. Подробности —
[docs/EXECUTION.md](../../docs/EXECUTION.md) §«Ф4b-2b: provisioner пулов».

Аннотации/метки **статического** пула (Deployment исполнителя) задаются
значениями `executor.podAnnotations`/`executor.podLabels`:

```yaml
executor:
  podAnnotations:
    prometheus.io/scrape: "false"
  podLabels:
    team: platform
```

Служебные ключи приоритетнее (`synth.io/build`, `synth.io/network`,
`app.kubernetes.io/*`) — пользовательский ключ с тем же именем отбрасывается.

### Прогрев образов

Первый пул с новым образом ждёт, пока образ скачается на ноду. Provisioner
умеет прогревать образы заранее — `POST /v1/images/warm` (для каждого образа
создаётся DaemonSet, ждётся готовность на всех нодах, DaemonSet удаляется):

```bash
curl -sS -X POST http://synth-provisioner:5200/v1/images/warm \
  -H "Authorization: Bearer $SYNTH_PROVISIONER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"images":["git.itphx.ru/itphx/synth-executor:0.13.10-full"]}'
# {"results":[{"image":"…","ok":true,"nodes":3}]}
```

Ограничения: не больше **20** образов за запрос, ожидание — до **300 с** на
образ (последовательно), ошибка одного образа не прерывает остальные. Нужны
права `apps/daemonsets` (`create/get/list/watch/delete`) — чарт выдаёт их
provisioner'у в namespace релиза. На стороне control plane —
`POST /api/v2/execution/images/warm` (ADMIN).

### Токен (Secret)

Токен — **один** на обе стороны и только из Secret (значение в values не
хранится, инвариант 13): provisioner получает его значением в env
`SYNTH_PROVISIONER_TOKEN` (`secretKeyRef`), backend — **путём к файлу**
`/etc/synth/provisioner-token/token` (`SYNTH_EXECUTION_PROVISIONER_TOKEN`).

```bash
kubectl create secret generic synth-provisioner-token -n synth \
  --from-literal=SYNTH_PROVISIONER_TOKEN="$(openssl rand -hex 32)"
```

Если Secret называется иначе — `provisioner.token.existingSecret` и
(при необходимости) `provisioner.token.secretKey`. Ротация — обновить Secret и
перезапустить оба Deployment'а (`kubectl rollout restart`).

### Внешний чекер команд пулов (PROP-136b-2b)

Provisioner может добавить в pod spec каждого динамического пула env внешнего
чекера команд — тогда политика применяется исполнителем до `spawn`
([docs/EXECUTION.md](../../docs/EXECUTION.md) §9.2). Работает только при
`provider: kubernetes` (static-пул создаётся не provisioner'ом).

```yaml
provisioner:
  provider: kubernetes
  executorCommandPolicy:
    enabled: true
    provider: http
    url: http://policy.synth.svc:8080
    failMode: closed
    timeoutMs: 2000
    cacheTtlMs: 60000
    token:
      existingSecret: synth-exec-policy-token   # значение → env provisioner'а
      key: token
```

> ⚠️ `enabled: true` без `url` — ошибка рендера (provisioner не стартует,
> fail-closed). Значение токена в values не хранится: чарт берёт его из Secret
> через `secretKeyRef` и кладёт в env provisioner'а
> (`SYNTH_PROVISIONER_EXECUTOR_COMMAND_POLICY_TOKEN`). Дальше provisioner
> записывает его в **Secret пула** (`command-policy-token`) и монтирует файлом
> в под — env пода получает только путь
> `SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE`. Так значение не видно в
> `kubectl describe pod` и не попадает в логи.

Включение/смена политики меняет env пода — provisioner пересоздаёт под
(аннотация `synth.io/command-policy`), секрет пула обновляется пересозданием
(прав `update` у provisioner'а нет).

### RBAC и ServiceAccount

`provisioner-rbac.yaml` создаёт в namespace релиза:

| Объект | Права | Зачем |
|---|---|---|
| `ServiceAccount` `<fullname>` | — | identity provisioner'а (создаётся при `provisioner.serviceAccount.create: true`) |
| `Role` + `RoleBinding` | `pods`: `create`, `get`, `list`, `watch`, `delete`; `secrets`: `create`, `get`, `delete` | создание/усыновление (adopt по label) подов пулов, ожидание Running/Ready, drain/release, секреты с токенами пулов |

Права **не** включают `update`/`patch`: provisioner не правит поды, а
`workspaceSubPath` задаётся только при создании. `Role` действует **только в
namespace релиза** — мультиnamespace не поддерживается (namespace подов
фиксирован `.Release.Namespace`). ServiceAccount подов пулов
(`provisioner.kubernetes.serviceAccount`) — **другой**, без прав на API.

### Пример (kubernetes-провайдер)

```yaml
execution:
  mode: remote
executor:
  enabled: true
  workspace:
    enabled: true                # общий RWX-том workspace
provisioner:
  enabled: true
  provider: kubernetes
  token:
    existingSecret: synth-provisioner-token
  profiles:
    default:
      image: git.itphx.ru/itphx/synth-executor:0.13.10-core
      resources:
        requests: {cpu: 500m, memory: 1Gi}
        limits: {cpu: 2, memory: 4Gi}
  kubernetes:
    workspacePvc: synth-executor-workspace   # тот же claim, что у backend/executor
    workspaceMount: /var/synth/data/workspaces
    serviceAccount: synth-executor           # SA подов пулов (без прав на API)
    imagePullSecrets: [gitea-pull]
  networkPolicy:
    enabled: true
    apiServerCidrs: ["10.43.0.1/32"]         # Service CIDR / IP API-сервера
```

### Браузерный профиль с MCP (Playwright)

Браузерный пул — **один на проект** (PROP-135 слайз 5b-1, решение владельца):
изоляция cookies между проектами, но не между сессиями одного проекта. Ключ пула —
`project:<projectId>:browser:<profile>`, поэтому профилю нужен **образ с браузером**
(flavor `browser`/`full`) и, при необходимости, явный состав MCP-серверов:

```yaml
provisioner:
  enabled: true
  provider: kubernetes
  token:
    existingSecret: synth-provisioner-token
  profiles:
    default:
      image: git.itphx.ru/itphx/synth-executor:0.13.10-core
    browser:
      image: git.itphx.ru/itphx/synth-executor:0.13.10-browser
      network: full                       # браузеру нужен egress
      resources:
        requests: {cpu: 500m, memory: 2Gi}
        limits: {cpu: 2, memory: 4Gi}
      # MCP-серверы, которые исполнитель пула хостит у себя
      # (PROP-135 слайз 5b-1) → env пода SYNTH_EXECUTOR_MCP_SERVERS (JSON).
      mcpServers:
        - name: playwright-mcp            # должно совпадать с execution.remote.browserMcpServer
          command: playwright-mcp
          args:
            - --headless
            - --no-sandbox
            - --executable-path
            - /opt/synth/browser/chrome
```

- `mcpServers[].name`/`command` — непустые, `args`/`env` — строки, имена
  уникальны; нарушение — **ошибка старта** provisioner'а (fail-closed), а не
  «под не поднялся».
- Пустой `mcpServers` (нет ключа) — переменная **не** выставляется: дефолт
  образа (у flavor'ов с браузером — Playwright MCP) остаётся в силе.
- ⚠️ значения `mcpServers[].env` попадают в **spec пода** и видны в
  `kubectl describe pod` — секреты туда не кладут (значение токена в логах
  provisioner'а не появляется).
- Смена состава MCP-серверов **пересоздаёт** под (env пода неизменяем) —
  отпечаток состава в аннотации `synth.io/mcp-servers`.

### ⚠️ Workspace, `subPath` и `workspaceOutsideRoot=deny`

Под пула монтирует **тот же** PVC workspace, что и backend, но с `subPath` —
каталог проекта (или worktree) относительно корня PVC. `subPath` вычисляет
control plane (`workspaceSubPath` в `POST /v1/pools`).

- `provisioner.kubernetes.workspaceMount` **обязан** совпадать с
  `executor.workspace.mountPath` (по умолчанию оба
  `/var/synth/data/workspaces`) — иначе `subPath` укажет в пустоту.
- В managed-контуре `storage.workspaceOutsideRoot` = **`deny`**: проект с
  workspace вне `workspacesRoot` не создастся, и `subPath` для него не
  появится. Если `subPath` не задан (каталог вне корня), provisioner монтирует
  **весь** PVC — в managed это означает, что такой проект нужно перенести под
  `workspacesRoot`, а не рассчитывать на общий том.
- PVC должен быть `ReadWriteMany` (общий для backend и подов пулов).

### fsGroup подов пулов и NFS

По умолчанию поды пулов получают `fsGroup: 1000`
(`provisioner.kubernetes.fsGroup` → env
`SYNTH_PROVISIONER_KUBERNETES_FS_GROUP`). На **NFS**-томе workspace (общий
`nfs-rwx`) это значит, что kubelet при старте **каждого** пода пула рекурсивно
меняет владельца всех файлов тома (`VolumePermissionChangeInProgress`,
10–20 мин на десятки тысяч файлов) — под не переходит в `Running`, и backend в
`fail-closed` не получает пул.

Для NFS значение отключается:

```yaml
provisioner:
  kubernetes:
    fsGroup: null      # env SYNTH_PROVISIONER_KUBERNETES_FS_GROUP="none"
```

- `null` — `fsGroup` в `spec.securityContext` **не** выставляется (тот же
  приём, что `podSecurityContext.fsGroup: null` у backend/executor на test).
- Изоляция не слабеет: `runAsNonRoot`, `runAsUser`/`runAsGroup` 1000,
  `seccompProfile`, `allowPrivilegeEscalation: false`, `drop: [ALL]` и
  `readOnlyRootFilesystem` остаются.
- `null` (или отсутствие ключа — Helm удаляет null-ключи при coalesce) → env
  `SYNTH_PROVISIONER_KUBERNETES_FS_GROUP="none"`, поле в pod spec не
  выставляется.
- Число — своё значение; прочее (`staff`, `0`, `-1`) — provisioner не
  стартует (fail-closed).

### Ограничения

- **Один namespace** — поды/секреты только в namespace релиза.
- **Без прогрева (`minWarm`)** — пул создаётся по первому запросу; холодный
  старт ограничен `provisioner.kubernetes.startTimeoutMs` (120 с).
- **`replicaCount: 1`** — состояние восстанавливается из labels (adopt), но
  одновременная выдача одного ключа из двух реплик не сериализуется.
- **Политика сети — только по label**: NetworkPolicy выбирает backend-поды
  (`app.kubernetes.io/component=backend`) и DNS; выбрать API по DNS-имени она
  не умеет — для `provider: kubernetes` нужны `apiServerCidrs`.
- **`executorMcp` динамического пула** не собирается (MCP-хост — остаток);
  `static`-провайдер изоляции не даёт.

### Как проверить

```bash
kubectl get deploy,svc,role,rolebinding -n synth -l app.kubernetes.io/component=provisioner
kubectl logs -n synth deploy/synth-provisioner | head
# → [provisioner] слушает 0.0.0.0:5200 (провайдер: kubernetes; профилей: 1; …)

# capabilities — токен из смонтированного файла backend'а (значение не печатаем)
kubectl exec -n synth deploy/synth-backend -- node -e '
  const fs = require("node:fs");
  fetch("http://synth-provisioner:5200/v1/capabilities", {
    headers: { authorization: "Bearer " + fs.readFileSync("/etc/synth/provisioner-token/token", "utf8").trim() },
  }).then((r) => r.text()).then(console.log);'
# → {"provider":"kubernetes","profiles":["default"],...}

# backend действительно переключён на провайдер http
kubectl exec -n synth deploy/synth-backend -- printenv \
  SYNTH_EXECUTION_MODE SYNTH_EXECUTION_PROVIDER SYNTH_EXECUTION_PROVISIONER_URL \
  SYNTH_EXECUTION_PROVISIONER_TOKEN
```

Под пула виден по label `app.kubernetes.io/name=synth-executor` +
`app.kubernetes.io/managed-by=synth-provisioner`; `subPath` — в
`spec.containers[0].volumeMounts[0].subPath`.

Метрики — [docs/OBSERVABILITY.md](../../docs/OBSERVABILITY.md) §«Provisioner
пулов». Контракт и жизненный цикл — [docs/EXECUTION.md](../../docs/EXECUTION.md)
§«Ф4b-2b».

## Installer service-key (опция `installerKey`)

Создаёт при развёртывании Synth **service-key установщика** (ADR-052) со scope
`addons:install`: аддоны (внешние сервисы/интеграции) используют его для
самоустановки своих ресурсов (MCP-серверы, скиллы) без ручного создания ключа
через API. Ключ провижинится идемпотентно при старте backend (по `label`,
секрет существующего ключа не перезаписывается).

```yaml
installerKey:
  enabled: true
  label: addon-installer
  scopes: ["addons:install"]
  roles: []                          # доступ дают scopes; роль повышать не нужно
  secretName: synth-installer-key    # Secret, создаёт чарт (enabled + пустой existingSecret)
  existingSecret: ""                 # готовый Secret (тогда чарт Secret не создаёт)
  bootstrapKey: bootstrap.json       # ключ с JSON для бутстрапа backend
  tokenKey: "token"                  # ключ с plaintext-токеном для аддонов
```

Поведение:

- `enabled: false` (по умолчанию) — ничего не создаётся, env не задаётся.
- `enabled: true`, `existingSecret: ""` — чарт создаёт Secret `<secretName>` с **двумя**
  ключами, содержащими **один и тот же** секрет:
  - `bootstrapKey` (`bootstrap.json`) — JSON-массив `[{label,secret,scopes,roles}]`
    для env `SYNTH_BOOTSTRAP_SERVICE_KEYS` (backend Deployment ссылается через `secretKeyRef`);
  - `tokenKey` (`token`) — «сырой» plaintext-токен (`synth_svc_` + 43 символа base64url)
    для аддонов/скриптов: `secretKeyRef {name: <secret>, key: token}`.
- `enabled: true`, `existingSecret: <name>` — Secret не создаётся; чарт только
  ссылается на существующий Secret, в котором оператор сам кладёт оба ключа:
  `bootstrapKey` (готовый JSON) и `tokenKey` (plaintext-токен)
  (вручную, External Secrets, sealed-secrets и т.п.).

Токен **стабилен между `helm upgrade`**: если Secret уже есть в кластере, его текущее
значение переиспользуется (`lookup`). Вне кластера (`helm template`, `--dry-run`) `lookup`
пуст, поэтому при каждом рендере генерируется новый токен — это ожидаемо: реальный токен
фиксируется при `helm install`/`upgrade` в кластере. Токен не логируется и в ConfigMap
не попадает.

> Конфликт с `backend.config`: если в `backend.config` уже задан
> `security.bootstrapServiceKeys`, env `SYNTH_BOOTSTRAP_SERVICE_KEYS` из этой опции
> **приоритетнее** `config.yaml` (ADR-023: CLI > env > config.yaml), т.е. список из Secret
> полностью заменяет список из `config.yaml`. Не задавайте installer-ключи в обоих местах.

### Ключи Secret и как выдать токен

В Secret два ключа с одинаковым секретом:

| Ключ | Содержимое | Кому |
|---|---|---|
| `bootstrap.json` (`bootstrapKey`) | JSON-массив с секретом | backend (авто-бутстрап `security.bootstrapServiceKeys`) |
| `token` (`tokenKey`) | «сырой» токен `synth_svc_…` | аддоны/скрипты (hook-Job авто-установки) |

Получить токен для аддона (или сверить со скриптом):

```bash
# plaintext-токен (для аддонов/скриптов)
kubectl get secret synth-installer-key -n <namespace> -o jsonpath='{.data.token}' | base64 -d

# то же значение из JSON-бутстрапа (для сверки)
kubectl get secret synth-installer-key -n <namespace> \
  -o jsonpath='{.data.bootstrap\.json}' | base64 -d | jq -r '.[0].secret'
```

Аддон аутентифицируется заголовком `Authorization: Bearer synth_svc_…`
(scope `addons:install`). Чтобы не доставать токен вручную, hook-Job аддона ссылается
на тот же Secret через `secretKeyRef`:

```yaml
# фрагмент Job/Deployment аддона
env:
  - name: SYNTH_INSTALLER_TOKEN
    valueFrom:
      secretKeyRef:
        name: synth-installer-key     # installerKey.existingSecret | default installerKey.secretName
        key: token                    # installerKey.tokenKey
```

> В `autoInstall.installerSecretKey` чарт аддона указывает имя **Secret** (например
> `synth-installer-key`), а ключ внутри — `token` (`installerKey.tokenKey`).

### Ротация

1. Удалите запись ключа: `DELETE /api/v2/service-keys/<id>`. (Мягкий `revoke` не
   подойдёт: запись остаётся, и `ensure` не пересоздаст секрет.)
2. Удалите Secret чарта: `kubectl delete secret synth-installer-key -n <namespace>`.
3. `helm upgrade …` — чарт сгенерирует новый токен, backend при старте создаст ключ
   с новым секретом.
4. Обновите токен у аддонов.

Смена `label` создаёт новый ключ (прежний остаётся и его нужно удалить отдельно);
смена `scopes`/`roles` синхронизируется на существующем ключе без смены секрета.
Надёжнее управлять секретом вне чарта — через `installerKey.existingSecret`.

## Провайдеры LLM

Список задаётся в `backend.providers`. Для каждого рендерятся env
`SYNTH_PROVIDER_<NAME>_URL/TYPE/MODEL` в ConfigMap; API-ключ (если `apiKey`
не `false`) читается из Secret по ключу `SYNTH_PROVIDER_<NAME>_API_KEY`.
Backend подхватывает их при старте.

```yaml
backend:
  providers:
    - name: openai
      type: openai
      url: "https://api.openai.com/v1/"
      model: "gpt-4o-mini"
      apiKey: true
    - name: local
      type: ollama
      url: "http://ollama.internal:11434"
      model: "qwen2.5:14b"
      apiKey: false
```

## CA внутренней инфраструктуры

Если backend обращается к ресурсам (IdP, LLM-провайдеры) с сертификатами
собственного CA, задайте PEM в `caCert`. Тогда чарт:

1. создаёт ConfigMap `<release>-itphx-ca` (только при непустом `caCert`);
2. монтирует сертификат в backend как `/etc/ssl/certs/itphx-ca.crt`;
3. автоматически добавляет env `NODE_EXTRA_CA_CERTS=/etc/ssl/certs/itphx-ca.crt`.

При пустом `caCert` (по умолчанию) ни ConfigMap, ни volume, ни env не создаются.
Вручную дублировать `NODE_EXTRA_CA_CERTS` в `backend.extraEnv` не нужно.

Удобно передавать через файл:

```bash
helm install synth ./charts/synth --set-file caCert=./my-ca.crt -f my-values.yaml
```

> `caCert` → `NODE_EXTRA_CA_CERTS` — это **process-level** канал Node: он влияет только
> на стандартный транспорт и остаётся как совместимость **для дочерних процессов**.
> Для доверия **самого Synth** (исходящие https-вызовы, включая PostgreSQL
> `verify-full`) канонический путь — секция `security.tls` (см. ниже); при заданном
> `security.tls` Synth ставит собственный глобальный TLS-dispatcher и
> `NODE_EXTRA_CA_CERTS` не учитывает.

## Доверие TLS/CA исходящих соединений (`security.tls`)

ADR-099: единый источник доверия TLS/CA для **всех** исходящих соединений Synth
(LLM-провайдеры, MCP, webhooks, гибрид, OIDC/JWKS, загрузка иконок/обновлений,
git-over-https) и для TLS к PostgreSQL (`verify-full`). Пусто (дефолт) → системное
доверие Node, манифесты не меняются.

Секретов в ConfigMap нет (инвариант 13): в `config.yaml` попадают **только пути**
внутри контейнера, сами файлы — в Secret, который монтируется в backend как
`/etc/synth/tls` (readOnly; режим `0440` при заданном
`backend.podSecurityContext.fsGroup`, иначе `0444` — см. «Права файлов в
Secret-томах»).

```yaml
# my-values.yaml
security:
  tls:
    existingSecret: corp-tls   # Secret с CA/клиентскими сертификатами
    caKey: ca.crt              # ключи внутри Secret → путь /etc/synth/tls/<key>
    certKey: client.crt        # опционально (mTLS)
    keyKey: client.key         # опционально (mTLS)
    rejectUnauthorized: "true" # "" = дефолт (true)

backend:
  config:
    storage:
      postgres:
        sslmode: verify-full   # CA для verify-full берётся из security.tls
```

Поведение:

- непустой `security.tls.existingSecret` → Secret монтируется в `/etc/synth/tls`;
  пути в `config.yaml` выводятся из ключей (`caKey`/`certKey`/`keyKey`) —
  `security.tls.{caFile,certFile,keyFile} = /etc/synth/tls/<key>`;
- явные `caFile`/`certFile`/`keyFile` приоритетнее выведенных из ключей Secret
  (для случая, когда файлы смонтированы вами) — тогда чарт ничего не монтирует,
  а лишь рендерит секцию в `config.yaml`;
- `rejectUnauthorized` строка `"true"`/`"false"` → булево в `config.yaml`
  (иное значение — `helm`-ошибка);
- нужен `caPem` **без файла** (например из env)? Чарт рендерит только пути; для
  git-канала (`git -c http.sslCAInfo`) `caPem` вообще недоступен — задавайте
  `caFile`.

Отличие от `caCert`/`NODE_EXTRA_CA_CERTS`: `caCert` — process-level канал Node
(ConfigMap + `/etc/ssl/certs/itphx-ca.crt` + env, для дочерних процессов);
`security.tls` — штатная конфигурация доверия самого Synth (и CA для PostgreSQL
`verify-full`). Для Synth предпочтителен `security.tls`.

## Декларативный config.yaml

Непустой `backend.config` рендерит ConfigMap `<release>-config` и монтирует его в
backend как `/etc/synth/config.yaml` — это штатный путь поиска конфига backend
(`SYSTEM_CONFIG_PATH`). При пустом `backend.config` (по умолчанию) ConfigMap и
volume не создаются.

Приоритет источников конфига: CLI-флаги > `SYNTH_*` env > `config.yaml` >
defaults. Runtime-настройки, изменённые через UI/API (`settings.json`),
применяются поверх файла — файл задаёт базовые значения, а не жёстко
фиксирует их. Это отдельный объект от `backend.extraEnv`/ConfigMap
`<release>-env` и не конфликтует с ними.
Секция `storage` может задаваться и chart-значениями `storage.*` — они
домерживаются поверх `backend.config.storage` (см. раздел «PostgreSQL как backend
хранения»).

Когда использовать: декларативно поставлять базовый конфиг инстанса, например
включить авто-привязку внешних событий или шедулер.

```yaml
backend:
  config:
    events:
      autoBind: true
    scheduler:
      enabled: true
```

## Дополнительные манифесты

`extraObjects` — список произвольных Kubernetes-манифестов, которые чарт
рендерит как есть (любой `kind`: ConfigMap, Secret, CR кластера и т.п.).
Namespace указывать не обязательно — подставится namespace релиза. При пустом
списке (по умолчанию) ничего не рендерится.

```yaml
extraObjects:
  - apiVersion: v1
    kind: ConfigMap
    metadata:
      name: synth-extra
    data:
      key: value
```

## Ingress, TLS и HTTP→HTTPS

`ingress.enabled: true` создаёт обычный `networking.k8s.io/v1` Ingress (`/` →
UI-сервис). Способ редиректа HTTP→HTTPS задаётся `ingress.controller`:

| `ingress.controller` | Аннотации контроллера | CRD | HTTP→HTTPS |
|---|---|---|---|
| `nginx` (дефолт) | `nginx.ingress.kubernetes.io/ssl-redirect: "true"` (при `redirectHttpToHttps: true`) | нет | на nginx-контроллере |
| `traefik` | `traefik.ingress.kubernetes.io/router.entrypoints` (при непустом `entrypoints`) | `Middleware` + `IngressRoute` (`web` → 301 `https`) при `redirectHttpToHttps: true` | на Traefik |
| `none` | нет | нет | не управляется чартом |

- `ingress.redirectHttpToHttps` (по умолчанию `true`) — включает редирект для
  выбранного контроллера. Для `none` игнорируется.
- `ingress.entrypoints` — **только для Traefik**; аннотация добавляется лишь
  при непустом значении.
- `ingress.annotations: {}` — произвольные аннотации Ingress, мержатся поверх
  авто-аннотаций контроллера. Например, для cert-manager:
  `cert-manager.io/cluster-issuer: letsencrypt-prod`.
- Блок `annotations:` в манифесте рендерится только если есть хотя бы одна
  аннотация (никакого `annotations: null`).

### TLS и редирект для nginx

Для nginx-редиректа нужен **настроенный TLS**: заполните `ingress.tls` с именем
существующего Secret (`secretName`), иначе контроллеру нечего отдавать по HTTPS
и редирект приведёт к ошибке. Секрет можно выпустить через cert-manager —
достаточно добавить его cluster-issuer в `ingress.annotations`.

Если TLS терминируется **выше** (внешний LB/прокси, а до пода доходит HTTP),
штатный nginx `ssl-redirect` не сработает — вместо него добавьте через
`ingress.annotations`:

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/force-ssl-redirect: "true"
```

### Traefik

Для Traefik-редиректа укажите `ingress.controller: traefik` и (обычно)
`entrypoints: websecure`: приложение слушает `websecure`, а HTTP-трафик на `web`
перехватывает `IngressRoute` из `templates/traefik-redirect.yaml` и отвечает 301.

```yaml
ingress:
  enabled: true
  controller: traefik
  className: traefik
  entrypoints: websecure
  redirectHttpToHttps: true
  hosts:
    - host: synth.example.com
      paths:
        - { path: /, pathType: Prefix }
  tls:
    - secretName: synth-tls
      hosts: [synth.example.com]
```

> Traefik CRD (`Middleware`/`IngressRoute`) рендерятся **только** при
> `ingress.controller: traefik`; при других значениях чарт не создаёт
> Traefik-ресурсов.

## Обновление версии

Версия чарта синхронизирована с версией релиза приложения: `version` и
`appVersion` в `Chart.yaml` обновляются скриптом `scripts/version-bump.sh`
вместе с пакетами монорепозитория.
