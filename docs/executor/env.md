# Env-конфигурация

| Переменная | Обязательна | По умолчанию | Назначение |
|---|---|---|---|
| `SYNTH_EXECUTOR_TOKEN` | **да** | — | bearer-токен доступа к API исполнителя |
| `SYNTH_EXECUTOR_WORKSPACE` | **да** | — | корень workspace (граница containment'а) |
| `SYNTH_EXECUTOR_HOST` | нет | `0.0.0.0` | адрес прослушивания |
| `SYNTH_EXECUTOR_PORT` | нет | `5100` | порт прослушивания |
| `SYNTH_EXECUTOR_MAX_CONCURRENCY` | нет | `4` | лимит одновременных команд |
| `SYNTH_EXECUTOR_MAX_TIMEOUT_MS` | нет | `86400000` | потолок таймаута команды (сутки) |
| `SYNTH_EXECUTOR_MAX_OUTPUT_BYTES` | нет | `10485760` | потолок буфера вывода |
| `SYNTH_EXECUTOR_MCP_SERVERS` | нет | `[]` | MCP-серверы, которые хостит исполнитель: JSON-массив `{name,command,args,env}`; fail-closed на невалидном, `''` = серверов нет (отключает дефолт образа; у flavor'ов с браузером дефолт — Playwright MCP) |
| `SYNTH_EXECUTOR_BACKGROUND_MAX` | нет | `8` | лимит живых фоновых процессов (ADR-077, шаг 7c) |
| `SYNTH_EXECUTOR_BACKGROUND_LOG_MAX_BYTES` | нет | `10485760` | лимит журнала фонового процесса на поток, байт |
| `SYNTH_EXECUTOR_BACKGROUND_LOG_DIR` | нет | `<tmp>/synth-exec-bg` | каталог журналов фоновых процессов |
| `SYNTH_EXECUTOR_TLS_CA_FILE` | нет | — | файл CA доверия git (`http.sslCAInfo`): путь в окружении исполнителя; задан, но файл не читается — **ошибка старта** (fail-closed) |
| `SYNTH_EXECUTOR_METRICS_ENABLED` | нет | `false` | экспорт метрик исполнителя (`GET /metrics`): строгий bool; `false` → эндпоинт отвечает `404` (ADR-094 п. 4) |
| `SYNTH_EXECUTOR_PTY` | нет | `1` | контур PTY-сессий включён (протокол 8); `0` → все PTY-роуты отвечают `501 pty_unsupported`; строгий bool |
| `SYNTH_EXECUTOR_PTY_MAX` | нет | `4` | лимит **живых** PTY-сессий исполнителя (превышение → `429 pty_limit`) |
| `SYNTH_EXECUTOR_PTY_IDLE_MS` | нет | `172800000` | порог простоя PTY-сессии, мс (2 дня) — idle-reaper закрывает забытый терминал |
| `SYNTH_EXECUTOR_PTY_INPUT_MAX_BYTES` | нет | `16384` | потолок тела ввода PTY, байт (больше → `413 payload_too_large`) |

Без токена или без корня workspace процесс **не стартует** (fail-closed);
невалидные числа — тоже ошибка (явная настройка оператора не должна молча
превращаться в дефолт).

Запуск: `node dist/main.js` (в образе — `/app/dist/main.js` через цепочку
`synth-init` (`docker/init.sh`: reaping PID 1) → `dist/init.js` (проброс сигналов
всей process group и кода выхода) → `dist/main.js`; см. `docs/MAINTENANCE.md`
§«PID 1 и зомби»). Graceful shutdown
по `SIGINT`/`SIGTERM`: сервер закрывается, **фоновые процессы останавливаются**
(`SIGTERM` → `SIGKILL`).
