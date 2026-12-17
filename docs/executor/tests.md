# Тесты и сборка

- Тесты колокейт: `src/**/*.test.ts` (Vitest);
  `pnpm --filter @itphx/synth-executor test`.
  - `server.test.ts` — аутентификация (401/200), успех/ненулевой код/ENOENT/
    таймаут/лимит вывода, containment (абсолютный путь, `..`, симлинк наружу и
    внутрь), лимит параллельности (429), `capabilities`/`health`; **PTY-роуты
    (протокол 8)**: открытие → ввод → поток вывода (NDJSON-кадр с данными),
    идемпотентное повторное открытие (200), `501 pty_unsupported` при выключенном
    контуре, `400` на размеры терминала вне диапазона и на `cwd` вне workspace,
    `429 pty_limit`, `404 pty_not_found`, 401 без токена, `features.pty`;
    **проба переднего плана (протокол 9)**: `GET /pty/:id/foreground` → `200
    {foreground}`, неизвестная сессия → `404 pty_not_found`, выключенный контур →
    `501 pty_unsupported`, без токена → `401`;
  - `background.test.ts` — сервис фоновых процессов: запуск (`proc_`-id, pid),
    раздельные логи stdout/stderr, статусы `exited`/`failed`/`killed`,
    `stop()` (идемпотентность), таймаут, лимит живых процессов, усечение
    журнала (`truncated`, процесс не убит), containment `cwd`, отрезки журнала
    (offset/limit), `prune()` (терминальные записи и файлы — удаляются, живые —
    нет);
  - `pty-service.test.ts` — **PTY-сервис (протокол 8)**: открытие сессии
    (id/размеры), лимит живых сессий (`pty_limit`), containment `cwd`
    (`cwd_outside_workspace`, терминал не заводится), закрытие (сигнал группе,
    сессия помечается завершённой, слот освобождается), идемпотентность
    открытия по `id` (терминал второй раз не заводится), буфер повтора и
    чтение с номера `since`, потолок ввода, `resize`, `dispose()` (закрывает
    все сессии), `inspect()` (нет сессии → `null`; живая — делегирует хэндлу) —
    на поддельном провайдере (нативный модуль не нужен);
  - `pty-client.test.ts` — клиент PTY удалённого порта (`RemotePtyClient`):
    признак `pty` по `features.pty` и протоколу ≥ 8 (протокол 7 → `EPTY`),
    открытие сессии и чтение кадров потока, `input`/`resize`/`close` по своим
    путям, идемпотентный `close`, `501 pty_unsupported` →
    `EPTY`/`dependency_missing`, обрыв потока → `onExit` один раз
    (`stream_lost`, сессия мёртвая), вывод до подписки не теряется, **проба
    переднего плана (протокол 9)**: протокол 8 → `handle.inspect` отсутствует,
    протокол 9 → `inspect()` дёргает `GET /pty/:id/foreground` и отдаёт факт,
    после `close()` — `null`;
  - `server-background.test.ts` — HTTP-контур фоновых процессов: `spawn`
    (201/`proc_`/pid), статус (`running`→`exited`/`failed`), логи (stdout и
    stderr раздельно, offset/limit, `truncated`), `stop` (200 `stopping` →
    `killed`, идемпотентность), 401 без токена, 404 неизвестного процесса,
    400 невалидного тела и `cwd` вне workspace, 429 лимита процессов,
    `capabilities` (`protocol: 10`, `features.background`, `features.sshAgent`,
    `features.secretsSpawn`, `features.backgroundRetime`, `limits`), `retime`
    (срок переставлен/снят, 404 — no-op), прежний `POST /exec`;
  - `client.test.ts` — round-robin, failover на следующий адрес, `failMode`
    (`fail`/`inline-fallback`), отмена по `AbortSignal`, очередь по
    `concurrency`, реконструкция ошибок сервера; **инвентарь пула и маршрутизация
    (ADR-077 шаг A)**: `probe` по составу пула, команда с `requires` уходит в
    адрес с нужной программой, отсутствие программы → `dependency_missing`/
    `EDEPENDENCY`, не ответивший адрес выпадает из маршрутизации, пул целиком
    недоступен → `EUNREACHABLE`, сводка пула (`missing`/`total`/`unreachable`);
    **фоновый запуск (ADR-077 шаг 7c)**: `proc_`-id и pid, вывод stdout/stderr
    потоком, `exited.exitCode === 0`, ненулевой код, `stop()` → killed с
    непустым `signal`, недоступный адрес → ошибка запуска, исчезновение
    исполнителя → `exited` резолвится (`exitCode: -1`), исполнитель протокола
    v2 → `EBACKGROUND`, маршрутизация фонового запуска по `requires`;
    **лимиты исполнителя**: терпимый разбор `limits` в `/capabilities` (старый
    исполнитель без поля → `undefined`) и минимум по ответившим адресам
    (`poolLimits()`), clamp `Math.min` не меняется;
  - `toolchain.test.ts` — состав toolchain'а: базовый словарь core + допсведения,
    различение `ENOENT` и «есть, но не поддержал `--version`»;
  - `mcp.test.ts` — MCP-хостинг: ленивый старт (реальный stdio-сервер на SDK —
    фикстура `test-fixtures/mcp-stdio-server.mjs`), `idle`→`up`, `down` с
    причиной, переподнятие, circuit breaker, таймауты, усечение, `redactSecrets`,
    `close()` завершает дочерний процесс; **вложения (ADR-115, протокол 5)** —
    `collectMcpContent` (`image`/`audio`/`resource.blob` → `attachments`, битый
    base64 и превышение капов пропускаются, `isError` → без вложений);
  - `mcp-routes.test.ts` — `/mcp/servers|tools|call` под bearer: 401, 404
    (`not_found`), 400, `down` после неудачного спавна (ENOENT), секреты не
    попадают в ответ; ответ с вложениями несёт `attachments`, текстовый — без поля;
  - `config.test.ts` — fail-closed разбор env (в т.ч. `SYNTH_EXECUTOR_MCP_SERVERS`:
    строгий JSON, `''` = пустой список; `SYNTH_EXECUTOR_TLS_CA_FILE` — файл должен
    быть читаемым, иначе ошибка старта);
  - `secrets.test.ts` — **секреты вызова (протокол 4; режим `agent` — протокол 6)**:
    каталог `0700`/ключ `0600`
    (по `stat`), `GIT_SSH_COMMAND` с путём внутри своего tmp, askpass
    (`SSH_ASKPASS`/`SSH_ASKPASS_REQUIRE`/`NumberOfPasswordPrompts=1`), файл ключа
    существует **во время** команды и удалён после успеха и после ошибки команды,
    частично созданный каталог убран при сбое подготовки, `sweepStaleSshDirs`
    удаляет старый каталог и не трогает свежий; **режим `agent`**: `SSH_AUTH_SOCK`/
    `SSH_AGENT_PID` в окружении, приватный ключ и askpass удалены с диска сразу
    после `ssh-add`, `owner.pid` записан (владелец — критерий уборки reaper'а);
  - `protocol.test.ts` — разбор `secrets[]` в `POST /exec` (валидный кейс, > 4
    записей, чужой `kind`, пустой/слишком длинный `privateKey`, слишком длинный
    `passphrase` → `invalid_request`), `mode` (`git`/`agent` принимаются, неизвестное
    значение → `invalid_request`) и **приём `secrets[]` в `POST /exec/spawn`** —
    тот же разбор, что у `POST /exec` (протокол 6);
  - `exec-service.test.ts` — окружение вызова: `tlsCaFile` → `GIT_CONFIG_COUNT=1`/
    `GIT_CONFIG_KEY_0=http.sslCAInfo`/`GIT_CONFIG_VALUE_0=<путь>`, без `tlsCaFile` —
    этих ключей нет, `env` вызова мержится (не заменяет базовое окружение) и не
    перекрывает CA, секреты не попадают в тело ошибки.
  - `metrics.test.ts` — **метрики исполнителя (ADR-094)**: `synth_executor_commands_total{outcome}`,
    `synth_executor_inflight`, `synth_executor_exec_duration_seconds`,
    `synth_executor_mcp_servers{status}`; экспорт `/metrics` — 404 (выключено), 401 (без токена),
    200 + `no-store` (с токеном).

  **Контрактного набора проверок в пакете нет** — источник истины один: контрактный
  suite порта живёт в core (`packages/core/src/execution/contract/execution.ts`), прогон
  против удалённого исполнителя — в core (`packages/core/src/execution/contract/remote.test.ts`),
  как прогон драйвера хранилища (`packages/core/src/storage/contract/postgres.test.ts`).
  Дублировать набор проверок здесь нельзя: иначе remote и inline разойдутся по набору
  проверок.
- Сборка: `pnpm --filter @itphx/synth-executor build` (`tsc -p tsconfig.build.json`).
  Порядок релизной сборки — `shared → core → executor → …` (скрипт
  `scripts/build.sh` правит релизный агент).
