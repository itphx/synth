{{- define "synth.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "synth.backend.fullname" -}}
{{- if .Values.backend.fullnameOverride }}
{{- .Values.backend.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- default "synth-backend" .Values.backend.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "synth.ui.fullname" -}}
{{- if .Values.ui.fullnameOverride }}
{{- .Values.ui.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- default "synth-ui" .Values.ui.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "synth.labels" -}}
helm.sh/chart: {{ include "synth.name" . }}-{{ .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "synth.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "synth.backend.selectorLabels" -}}
app.kubernetes.io/name: {{ include "synth.name" . }}
app.kubernetes.io/component: backend
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- /* ADR-116: корень данных backend'а внутри контейнера (том `data`). */ -}}
{{- define "synth.backend.dataMountPath" -}}
/var/synth/data
{{- end }}

{{- /* ADR-116: точка монтирования блобов — `<dataDir>/blobs`, вложена в том
       данных (блобы — файловый порт по конструкции: байты на томе, в БД только
       `blob_refs`). */ -}}
{{- define "synth.backend.blobsMountPath" -}}
{{ include "synth.backend.dataMountPath" . }}/blobs
{{- end }}

{{- /* ADR-116: claim тома блобов (существующий или созданный чартом). */ -}}
{{- define "synth.backend.blobsClaim" -}}
{{- $b := .Values.backend.blobs | default dict -}}
{{- $b.existingClaim | default (printf "%s-blobs" (include "synth.backend.fullname" .)) -}}
{{- end }}

{{- define "synth.ui.selectorLabels" -}}
app.kubernetes.io/name: {{ include "synth.name" . }}
app.kubernetes.io/component: ui
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- /* ADR-077: адрес backend'а для nginx UI по умолчанию — Service backend'а
       ТЕКУЩЕГО релиза (`synth.backend.fullname` + порт Service'а): иначе второй
       инстанс в одном namespace проксировал бы на backend основного инстанса
       (и OIDC-редирект уходил на чужой хост). */ -}}
{{- define "synth.ui.backendUrl" -}}
{{- printf "http://%s:%d" (include "synth.backend.fullname" .) (.Values.backend.service.port | int64) -}}
{{- end }}

{{- /* ADR-115: транспортный лимит тела запроса (`client_max_body_size`
       nginx UI-пода и аннотация `proxy-body-size` ingress) — вычисляется из
       прикладных лимитов, чтобы один параметр деплоя
       (`attachments.maxBytesPerFile`) применялся на всех уровнях.

       Формула: max(attachments.maxBytesPerFile, storage.maxUploadBytes,
       100 МиБ) + 1 МиБ (запас на multipart-обвязку), в мегабайтах.
       Нижняя граница 100 МиБ — чтобы понижение лимита вложений не сломало
       `POST /api/v2/fs/upload` (у него свой лимит `storage.maxUploadBytes`).
       Возвращает строку для nginx, например "101m". */ -}}
{{- define "synth.attachments.bodySize" -}}
{{- $att := int64 (default 0 (.Values.attachments | default dict).maxBytesPerFile) -}}
{{- $fs := int64 (default 0 (.Values.storage | default dict).maxUploadBytes) -}}
{{- $max := max 104857600 $att $fs -}}
{{- $mib := add (div (add $max 1048575) 1048576) 1 -}}
{{- printf "%dm" $mib -}}
{{- end }}

{{- /* ADR-077: env контейнера UI: адрес backend'а + `ui.extraEnv` (словарь
       имя → значение). extraEnv имеет приоритет, дубликаты не рендерим.
       Пустое значение SYNTH_BACKEND_URL → дефолт (nginx не стартует с пустым
       proxy_pass — рабочий адрес лучше, чем CrashLoop). */ -}}
{{- define "synth.ui.env" -}}
{{- $env := dict "SYNTH_BACKEND_URL" (include "synth.ui.backendUrl" .) -}}
{{- /* Лимит тела запроса nginx UI-пода: вычисляется из прикладных лимитов
       (ADR-115), `ui.clientMaxBodySize` — необязательный override; extraEnv
       применяется поверх и может переопределить значение. */ -}}
{{- $_ := set $env "SYNTH_NGINX_CLIENT_MAX_BODY_SIZE" (default (include "synth.attachments.bodySize" .) .Values.ui.clientMaxBodySize) -}}
{{- range $name, $value := (.Values.ui.extraEnv | default dict) -}}
{{- $_ := set $env $name (toString $value) -}}
{{- end -}}
{{- if not (get $env "SYNTH_BACKEND_URL") -}}
{{- $_ := set $env "SYNTH_BACKEND_URL" (include "synth.ui.backendUrl" .) -}}
{{- end -}}
{{- range $name, $value := $env }}
- name: {{ $name }}
  value: {{ $value | quote }}
{{- end -}}
{{- end }}

{{- /* ADR-077: исполнитель (worker) — пул контейнеров с toolchain'ом. */ -}}
{{- define "synth.executor.fullname" -}}
{{- if .Values.executor.fullnameOverride }}
{{- .Values.executor.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- default "synth-executor" .Values.executor.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "synth.executor.selectorLabels" -}}
app.kubernetes.io/name: {{ include "synth.name" . }}
app.kubernetes.io/component: executor
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- /* PROP-137b-2: сетевой класс пула (`none`|`restricted`|`full`) — подпись
       `synth.io/network` пода исполнителя и селектор NetworkPolicy класса.

       Статический пул (Deployment чарта) берёт класс из `executor.networkClass`;
       динамические пулы (provisioner, `provider: kubernetes`) — из профиля
       provisioner'а (`profiles[].network`).

       Неизвестное значение — **ошибка рендера** (fail-closed): под с «чужой»
       подписью не попал бы ни в одну политику класса, то есть остался бы без
       ограничений (молчаливый обход изоляции недопустим). */ -}}
{{- define "synth.executor.networkClass" -}}
{{- $c := (.Values.executor.networkClass | default "restricted") | toString -}}
{{- if not (has $c (list "none" "restricted" "full")) -}}
{{- fail (printf "executor.networkClass: ожидается \"none\", \"restricted\" или \"full\", получено %q" $c) -}}
{{- end -}}
{{- $c -}}
{{- end }}

{{- /* PROP-137b-2: общий ingress-блок политик сетевых классов: control plane
       (backend) и provisioner — на порт исполнителя. Селекторы подов — в том
       же namespace, что и политика (`podSelector` без `namespaceSelector`).

       Аргумент — корневой контекст (.Values/.Release), как у прочих хелперов. */ -}}
{{- define "synth.executor.netClassIngress" -}}
- from:
    - podSelector:
        matchLabels:
          {{- include "synth.backend.selectorLabels" . | nindent 10 }}
    - podSelector:
        matchLabels:
          {{- include "synth.provisioner.selectorLabels" . | nindent 10 }}
  ports:
    - protocol: TCP
      port: {{ .Values.executor.service.targetPort }}
{{- end }}

{{- /* ADR-077: адрес Service пула исполнителей (control plane ходит сюда). */ -}}
{{- define "synth.executor.serviceUrl" -}}
{{- printf "http://%s:%d" (include "synth.executor.fullname" .) (.Values.executor.service.port | int64) -}}
{{- end }}

{{- /* ADR-077: общий том workspace включён? (управляется чартом). */ -}}
{{- define "synth.executor.workspaceEnabled" -}}
{{- $w := .Values.executor.workspace | default dict -}}
{{- if $w.enabled -}}true{{- end -}}
{{- end }}

{{- /* ADR-077: claim общего тома workspace (существующий или созданный чартом). */ -}}
{{- define "synth.executor.workspaceClaim" -}}
{{- $w := .Values.executor.workspace | default dict -}}
{{- $w.existingClaim | default $w.claimName | default (printf "%s-workspace" (include "synth.executor.fullname" .)) -}}
{{- end }}

{{- /* ADR-077: режим исполнения (fail-closed на неизвестном значении). */ -}}
{{- define "synth.execution.mode" -}}
{{- $m := (((.Values.execution | default dict).mode) | default "inline") | toString -}}
{{- if not (has $m (list "inline" "remote")) -}}
{{- fail (printf "execution.mode: ожидается \"inline\" или \"remote\", получено %q" $m) -}}
{{- end -}}
{{- $m -}}
{{- end }}

{{- /* ADR-077: удалённый режим (split-топология) включён? */ -}}
{{- define "synth.execution.isRemote" -}}
{{- if eq (include "synth.execution.mode" .) "remote" -}}true{{- end -}}
{{- end }}

{{- /* PROP-137 Ф2: итоговый `readOnlyRootFilesystem` компонента.
       Возвращает "true"/"false" (строка — как отдаёт `include`).

       Источники (по убыванию приоритета):
         * `<component>.readOnlyRootFilesystem` — верхний переключатель чарта
           (по умолчанию `true`): им можно выключить read-only корневую ФС,
           не трогая `containerSecurityContext`;
         * `containerSecurityContext.readOnlyRootFilesystem` — узкий переключатель
           самого контейнера (по умолчанию тоже `true`).

       Итог = И (оба должны быть истинны). Так выключить read-only rootfs
       можно ЛЮБЫМ из двух ключей, а лишние значения (например, `false` в
       `containerSecurityContext`) не ломают рендер.

       Аргумент: dict с полями `flag` (bool) и `ctx` (map containerSecurityContext). */ -}}
{{- define "synth.readOnlyRootFilesystem" -}}
{{- $flag := .flag | default false -}}
{{- $ctx := .ctx | default dict -}}
{{- $ctxValue := true -}}
{{- if hasKey $ctx "readOnlyRootFilesystem" -}}
{{- $ctxValue = $ctx.readOnlyRootFilesystem -}}
{{- end -}}
{{- if and $flag $ctxValue -}}true{{- else -}}false{{- end -}}
{{- end -}}

{{- /* ADR-077: поведение при недоступном исполнителе (fail-closed по умолчанию). */ -}}
{{- define "synth.execution.failMode" -}}
{{- $fm := ((((.Values.execution | default dict).remote | default dict).failMode) | default "fail") | toString -}}
{{- if not (has $fm (list "fail" "inline-fallback")) -}}
{{- fail (printf "execution.remote.failMode: ожидается \"fail\" или \"inline-fallback\", получено %q" $fm) -}}
{{- end -}}
{{- $fm -}}
{{- end }}

{{- /* ADR-077: список адресов исполнителей (через запятую — формат env).
       Пусто → адрес Service пула (если executor.enabled), иначе — ошибка
       рендера (fail-closed: без адреса удалённый режим не поднимется). */ -}}
{{- define "synth.execution.remoteUrls" -}}
{{- $r := (.Values.execution | default dict).remote | default dict -}}
{{- $raw := $r.url | default list -}}
{{- $urls := $raw -}}
{{- if kindIs "string" $raw -}}
{{- $urls = list $raw -}}
{{- end -}}
{{- if not $urls -}}
{{- if .Values.executor.enabled -}}
{{- $urls = list (include "synth.executor.serviceUrl" .) -}}
{{- else -}}
{{- fail "execution.mode: remote — задайте execution.remote.url (список адресов исполнителей) или включите executor.enabled: true (тогда чарт подставит адрес Service пула)" -}}
{{- end -}}
{{- end -}}
{{- $urls | join "," -}}
{{- end }}

{{- /* ADR-077: Secret с токеном доверия — один на control plane и исполнителя. */ -}}
{{- define "synth.execution.tokenSecretName" -}}
{{- $t := .Values.executor.token | default dict -}}
{{- $t.existingSecret | default .Values.secrets.existingSecret -}}
{{- end }}

{{- /* ADR-077: ключ токена внутри Secret. */ -}}
{{- define "synth.execution.tokenKey" -}}
{{- $t := .Values.executor.token | default dict -}}
{{- $t.secretKey | default "SYNTH_EXECUTION_TOKEN" -}}
{{- end }}

{{- /* ADR-077: каталог монтирования Secret с токеном в backend. */ -}}
{{- define "synth.execution.tokenMountDir" -}}
/etc/synth/executor
{{- end }}

{{- /* ADR-077: путь к файлу с токеном (control plane читает токен из файла —
       значение токена в env/ConfigMap не попадает, инвариант 13). */ -}}
{{- define "synth.execution.tokenFilePath" -}}
{{- include "synth.execution.tokenMountDir" . }}/token
{{- end }}

{{- /* Режим файлов в Secret-томах (TLS/CA, токен исполнителя).
       kubelet монтирует Secret-том как root:root; при заданном fsGroup он же
       переводит группу файлов на этот fsGroup и добавляет её процессу в
       supplemental groups — тогда достаточно 0440 (владелец root, чтение
       группы, запись не нужна: том readOnly). Без fsGroup (например,
       `fsGroup: null` ради NFS-workspace — см. README §«NFS-том и смена
       владельца») группа остаётся root, поэтому читать может только
       «остальные» — 0444 (совместимость с прежним поведением чарта).
       Аргумент — соответствующий podSecurityContext (backend/executor),
       чтобы режим считался от того же fsGroup, что применит kubelet.
       Возвращает "0440" или "0444"; печатать БЕЗ кавычек — это YAML-октал. */ -}}
{{- define "synth.secretVolumeMode" -}}
{{- $pse := . | default dict -}}
{{- if and $pse.fsGroup (gt (int $pse.fsGroup) 0) -}}0440{{- else -}}0444{{- end -}}
{{- end -}}

{{- /* PROP-135 Ф4b-2b: provisioner пулов исполнения — отдельный процесс
       (Deployment/Service), который по запросу control plane выдаёт адрес и
       токен пула. Своей конфигурации у него нет: только env. */ -}}
{{- define "synth.provisioner.fullname" -}}
{{- if .Values.provisioner.fullnameOverride }}
{{- .Values.provisioner.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- default "synth-provisioner" .Values.provisioner.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "synth.provisioner.selectorLabels" -}}
app.kubernetes.io/name: {{ include "synth.name" . }}
app.kubernetes.io/component: provisioner
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- /* Адрес Service provisioner'а (control plane ходит сюда). */ -}}
{{- define "synth.provisioner.serviceUrl" -}}
{{- printf "http://%s:%d" (include "synth.provisioner.fullname" .) (.Values.provisioner.service.port | int64) -}}
{{- end }}

{{- /* Провайдер пулов (неизвестное значение → ошибка рендера, fail-closed). */ -}}
{{- define "synth.provisioner.provider" -}}
{{- $p := (((.Values.provisioner | default dict).provider) | default "static") | toString -}}
{{- if not (has $p (list "static" "kubernetes")) -}}
{{- fail (printf "provisioner.provider: ожидается \"static\" или \"kubernetes\", получено %q" $p) -}}
{{- end -}}
{{- $p -}}
{{- end }}

{{- /* Secret с токеном provisioner'а (значение в values не хранится, инвариант 13). */ -}}
{{- define "synth.provisioner.tokenSecretName" -}}
{{- $t := .Values.provisioner.token | default dict -}}
{{- $t.existingSecret | default .Values.secrets.existingSecret -}}
{{- end }}

{{- /* Ключ токена внутри Secret. */ -}}
{{- define "synth.provisioner.tokenKey" -}}
{{- $t := .Values.provisioner.token | default dict -}}
{{- $t.secretKey | default "SYNTH_PROVISIONER_TOKEN" -}}
{{- end }}

{{- /* Каталог монтирования Secret с токеном в backend. */ -}}
{{- define "synth.provisioner.tokenMountDir" -}}
/etc/synth/provisioner-token
{{- end }}

{{- /* Путь к файлу токена (control plane читает токен из файла — значение
       в env/ConfigMap не попадает, инвариант 13). */ -}}
{{- define "synth.provisioner.tokenFilePath" -}}
{{- include "synth.provisioner.tokenMountDir" . }}/token
{{- end }}

{{- /* ServiceAccount provisioner'а (ему нужен доступ к API Kubernetes —
       поды/секреты пулов в namespace релиза). */ -}}
{{- define "synth.provisioner.serviceAccountName" -}}
{{- $sa := .Values.provisioner.serviceAccount | default dict -}}
{{- $sa.name | default (include "synth.provisioner.fullname" .) -}}
{{- end }}

{{- /* Находка аудита S6/F19: режим egress политики backend'а
       (`allow-all` | `restricted`, `networkPolicy.backend.egress.mode`).

       Проверяется **всегда** (даже при `networkPolicy.enabled: false`) —
       опечатка в values не должна проходить молча и превращаться в
       «default-allow» (fail-closed, как у `synth.executor.networkClass`).

       allow-all  — egress НЕ ограничивается (`policyTypes` без `Egress`, как у
                    сетевого класса пула `full`): адреса LLM-провайдеров,
                    MCP-серверов, IdP, SMTP и прокси произвольны и селекторами
                    NetworkPolicy не выражаются;
       restricted — DNS (kube-system) + поды своего namespace + PostgreSQL +
                    внешние `externalPorts` + `backend.egress.allowed`. */ -}}
{{- define "synth.networkPolicy.backendEgressMode" -}}
{{- $np := .Values.networkPolicy | default dict -}}
{{- $eg := ($np.backend | default dict).egress | default dict -}}
{{- $m := ($eg.mode | default "allow-all") | toString -}}
{{- if not (has $m (list "allow-all" "restricted")) -}}
{{- fail (printf "networkPolicy.backend.egress.mode: ожидается \"allow-all\" или \"restricted\", получено %q" $m) -}}
{{- end -}}
{{- $m -}}
{{- end }}

{{- define "synth.envName" -}}
{{- .name | upper | replace "-" "_" }}
{{- end }}

{{- /* ADR-096: chart-значения storage.* отличаются от дефолта (backend != file
       либо задан задел деградации) → секцию storage нужно домержить в
       config.yaml. Возвращает "true" или пустую строку. */ -}}
{{- define "synth.storage.inConfig" -}}
{{- $s := .Values.storage | default dict -}}
{{- if or (ne ($s.backend | default "file") "file") $s.degradedMode $s.fallbackDir -}}true{{- end -}}
{{- end -}}

{{- /* ADR-096/ADR-099: ConfigMap <release>-config нужен, если задан backend.config
       ИЛИ домерживаются security.tls (ADR-099) / storage.* (ADR-096). */ -}}
{{- define "synth.backend.hasConfigMap" -}}
{{- $execProfiles := (((.Values.execution | default dict).remote | default dict).profiles) | default dict -}}
{{- if or .Values.backend.config (include "synth.storage.inConfig" .) (include "synth.tls.inConfig" .) (gt (len $execProfiles) 0) -}}true{{- end -}}
{{- end -}}

{{- /* ADR-097: активен ли postgres-backend (нужен ли env с паролем БД). */ -}}
{{- define "synth.storage.isPostgres" -}}
{{- $s := .Values.storage | default dict -}}
{{- if eq ($s.backend | default "file") "postgres" -}}true{{- end -}}
{{- end -}}

{{- /* PROP-090 Ф5в: каталог deploy-плагинов внутри контейнера.
       Приоритет — backend.plugins.deployDir; если он пуст, но включён
       backend.plugins.deployVolume — путь монтирования тома (иначе плагины
       лежали бы вне каталога, который читает backend). */ -}}
{{- define "synth.plugins.deployDir" -}}
{{- $p := ((.Values.backend | default dict).plugins | default dict) -}}
{{- $vol := ($p.deployVolume | default dict) -}}
{{- if $p.deployDir -}}
{{- $p.deployDir -}}
{{- else if $vol.enabled -}}
{{- $vol.mountPath | default "/opt/synth/plugins" -}}
{{- end -}}
{{- end -}}

{{- /* PROP-090 Ф5в: нужны ли env-переменные секции plugins (deploy-каталог,
       доверие deploy-бандлов, снятие «неприкосновенности»). */ -}}
{{- define "synth.plugins.envNeeded" -}}
{{- $p := ((.Values.backend | default dict).plugins | default dict) -}}
{{- if or (include "synth.plugins.deployDir" .) $p.deployTrust (eq $p.managedReadonly false) -}}true{{- end -}}
{{- end -}}

{{- /* ADR-099: каталог монтирования Secret с CA/клиентскими сертификатами. */ -}}
{{- define "synth.backend.tlsMountDir" -}}
/etc/synth/tls
{{- end -}}

{{- /* ADR-099: Secret с CA/клиентскими сертификатами монтируется в backend. */ -}}
{{- define "synth.tls.mounted" -}}
{{- $t := .Values.security.tls | default dict -}}
{{- if $t.existingSecret -}}true{{- end -}}
{{- end -}}

{{- /* ADR-099: секция security.tls задана → её нужно домержить в config.yaml. */ -}}
{{- define "synth.tls.inConfig" -}}
{{- $t := .Values.security.tls | default dict -}}
{{- if or $t.existingSecret $t.caFile $t.certFile $t.keyFile $t.rejectUnauthorized -}}true{{- end -}}
{{- end -}}

{{- /* ADR-099: секция security.tls для config.yaml — ТОЛЬКО пути внутри
       контейнера (никаких PEM/ключей, инвариант 13). Явный путь приоритетнее
       выведенного из ключа Secret. Пустая секция → пустой dict. */ -}}
{{- define "synth.security.tlsYaml" -}}
{{- $t := .Values.security.tls | default dict -}}
{{- $dir := include "synth.backend.tlsMountDir" . -}}
{{- $mounted := include "synth.tls.mounted" . -}}
{{- $ca := $t.caFile -}}
{{- if and (not $ca) $mounted $t.caKey -}}{{- $ca = printf "%s/%s" $dir $t.caKey -}}{{- end -}}
{{- $cert := $t.certFile -}}
{{- if and (not $cert) $mounted $t.certKey -}}{{- $cert = printf "%s/%s" $dir $t.certKey -}}{{- end -}}
{{- $key := $t.keyFile -}}
{{- if and (not $key) $mounted $t.keyKey -}}{{- $key = printf "%s/%s" $dir $t.keyKey -}}{{- end -}}
{{- $tls := dict -}}
{{- with $ca }}{{ $_ := set $tls "caFile" . }}{{ end -}}
{{- with $cert }}{{ $_ := set $tls "certFile" . }}{{ end -}}
{{- with $key }}{{ $_ := set $tls "keyFile" . }}{{ end -}}
{{- with $t.rejectUnauthorized -}}
{{- $v := lower (toString .) -}}
{{- if eq $v "true" }}{{ $_ := set $tls "rejectUnauthorized" true -}}
{{- else if eq $v "false" }}{{ $_ := set $tls "rejectUnauthorized" false -}}
{{- else }}{{ fail (printf "security.tls.rejectUnauthorized: ожидается \"true\" или \"false\", получено %q" .) }}{{ end -}}
{{- end -}}
{{- toYaml $tls -}}
{{- end }}

{{- /* ADR-096: итоговый config.yaml backend = backend.config, поверх которого
       домерживается секция storage (chart-значения storage.* приоритетнее
       backend.config.storage.*). Пароль БД сюда НЕ попадает (инвариант 13) —
       он идёт только в env SYNTH_POSTGRES_PASSWORD из Secret.
       ADR-099: так же домерживается security.tls (только пути).
       PROP-135: метаданные профилей execution.remote.profiles (description/
       image/network/resources/runtimeClass/mcpServers) рендерятся в
       config.yaml — env их не передаёт; адреса исполнителей по-прежнему идут
       через SYNTH_EXECUTION_* (инвариант 13). */ -}}
{{- define "synth.backend.configYaml" -}}
{{- /* Без chart-значений storage + security.tls + execution.remote.profiles
       итоговый config.yaml = backend.config как есть (поведение чарта не
       меняется, включая строковую форму от --set-file). */ -}}
{{- $cfg := .Values.backend.config | default dict -}}
{{- $storageMerge := include "synth.storage.inConfig" . -}}
{{- $tlsMerge := include "synth.tls.inConfig" . -}}
{{- $execProfiles := (((.Values.execution | default dict).remote | default dict).profiles) | default dict -}}
{{- $execProfilesMerge := gt (len $execProfiles) 0 -}}
{{- if or $storageMerge $tlsMerge $execProfilesMerge -}}
{{- /* Перед домержем нужен объект: от --set-file backend.config приходит
       строкой YAML — парсим; модифицировать .Values нельзя (deepCopy). */ -}}
{{- if kindIs "string" $cfg -}}
{{- $parsed := $cfg | fromYaml -}}
{{- if not (kindIs "map" $parsed) -}}
{{- fail "backend.config: строка не является YAML-объектом — секции chart-значений домержить некуда" -}}
{{- end -}}
{{- if hasKey $parsed "Error" -}}
{{- /* sprig fromYaml возвращает {Error: "…"} при невалидном YAML. */ -}}
{{- fail (printf "backend.config: невалидный YAML (%v)" (index $parsed "Error")) -}}
{{- end -}}
{{- $cfg = $parsed -}}
{{- else -}}
{{- $cfg = deepCopy $cfg -}}
{{- end -}}
{{- if $storageMerge -}}
{{- $s := .Values.storage | default dict -}}
{{- $isPg := eq ($s.backend | default "file") "postgres" -}}
{{- $pgSrc := $s.postgres | default dict -}}
{{- $pg := dict -}}
{{- if $isPg -}}
{{- with $pgSrc.host }}{{ $_ := set $pg "host" . }}{{ end -}}
{{- with $pgSrc.port }}{{ $_ := set $pg "port" . }}{{ end -}}
{{- with $pgSrc.database }}{{ $_ := set $pg "database" . }}{{ end -}}
{{- with $pgSrc.user }}{{ $_ := set $pg "user" . }}{{ end -}}
{{- with $pgSrc.schema }}{{ $_ := set $pg "schema" . }}{{ end -}}
{{- with $pgSrc.poolMax }}{{ $_ := set $pg "poolMax" . }}{{ end -}}
{{- if $pgSrc.ssl }}{{ $_ := set $pg "ssl" true }}{{ end -}}
{{- end -}}
{{- $storageCfg := dict "backend" ($s.backend | default "file") -}}
{{- if $pg }}{{ $_ := set $storageCfg "postgres" $pg }}{{ end -}}
{{- with $s.degradedMode }}{{ $_ := set $storageCfg "degradedMode" . }}{{ end -}}
{{- with $s.fallbackDir }}{{ $_ := set $storageCfg "fallbackDir" . }}{{ end -}}
{{- $_ := set $cfg "storage" (mergeOverwrite ($cfg.storage | default dict) $storageCfg) -}}
{{- end -}}
{{- if $tlsMerge -}}
{{- $securityCfg := mergeOverwrite ($cfg.security | default dict) (dict "tls" (include "synth.security.tlsYaml" . | fromYaml)) -}}
{{- $_ := set $cfg "security" $securityCfg -}}
{{- end -}}
{{- if $execProfilesMerge -}}
{{- /* Профили: chart-значения — база, явный backend.config.execution.remote.profiles
       приоритетнее (по полям; порядок профилей сохраняется). */ -}}
{{- $execCfg := $cfg.execution | default dict -}}
{{- $remoteCfg := $execCfg.remote | default dict -}}
{{- $profiles := mergeOverwrite (deepCopy $execProfiles) ($remoteCfg.profiles | default dict) -}}
{{- $_ := set $remoteCfg "profiles" $profiles -}}
{{- $_ := set $execCfg "remote" $remoteCfg -}}
{{- $_ := set $cfg "execution" $execCfg -}}
{{- end -}}
{{- end -}}
{{- toYaml $cfg -}}
{{- end }}
