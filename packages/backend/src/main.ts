// Точка входа synth-backend. Тонкая обёртка над фабрикой createBackendApp
// (см. app.ts): строит приложение, слушает порт, обрабатывает graceful shutdown.
// Всё построение Hono-app (конфиг → auth → stores → orchestrator → routes)
// живёт в app.ts — это позволяет поднимать backend in-process в интеграционных
// тестах без запуска процесса.

import { createBackendApp } from './app.js';
import { detectContainer, resolveBindHost } from './lib/bind-host.js';
import {
  configureRestart,
  isStorageUnavailableError,
  resolveRestartMode,
  RESTART_EXIT_CODE,
  setSynthReady,
  STORAGE_UNAVAILABLE_EXIT_CODE,
} from '@itphx/synth-core';

// Аудит F5: вне контейнера слушаем loopback (наружу — только явным SYNTH_HOST);
// в контейнере/K8s — 0.0.0.0, иначе порт недоступен снаружи.
const host = resolveBindHost(process.env, detectContainer(process.env));

// ADR-077: fail-closed на старте (неверный `execution.mode` или `remote` —
// удалённый исполнитель ещё не реализован, шаг 7 плана) — с понятным текстом.
let handle: Awaited<ReturnType<typeof createBackendApp>>;
try {
  handle = await createBackendApp();
} catch (err) {
  // A1 «Старт без БД»: недоступное хранилище — **внешняя** причина, а не баг:
  // внятная диагностика и код **69** (`EX_UNAVAILABLE`), чтобы супервизор
  // (systemd `Restart=on-failure`, docker, dev.sh) поднял процесс заново.
  // Раньше здесь был `exit(1)` для любой ошибки — рестарт-цикл в dev.sh не
  // включался, и инстанс оставался лежать (дефект D1 живой приёмки).
  if (isStorageUnavailableError(err)) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('');
    console.error(
      `[storage] ✗ старт остановлен: хранилище недоступно (код ${STORAGE_UNAVAILABLE_EXIT_CODE}, EX_UNAVAILABLE)`,
    );
    console.error(`[storage]   причина: ${message}`);
    console.error('[storage]   что проверить:');
    console.error('[storage]     synth doctor                      — подключение/креды/схема БД');
    console.error('[storage]     journalctl --user -u synth -n 50 — журнал сервиса');
    console.error('[storage]     docker compose ps                — состояние контейнера БД');
    console.error('[storage]     synth serve --recovery           — аварийный read-only режим диагностики');
    console.error('[storage]   процесс поднимет супервизор (systemd/docker/scripts/dev.sh).');
    process.exit(STORAGE_UNAVAILABLE_EXIT_CODE);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const { app, dataDir, port, config, auth, eventHub, queueManager, sessionManager, stopEphemeralSweeper, stopEventJournalPruner, stopAnalyticsRollupPruner, stopScheduler, stopTimerService, stopLeader, stopWebhookService, stopWebhookDeliveryPruner, stopMetrics, stopQuestionPruner, stopBackgroundRunPruner, stopProcessLogPruner, stopAttachmentPruner, stopMediaTempPruner, stopTerminalService, stopStorageRuntime } = handle;

// ADR-090 (Ф5б-1): старт-активация установленных плагинов.
// `plugins.lock.json` — источник истины; `plugins.executionEnabled=false`
// (дефолт) → no-op. Ошибка плагина/рантайма **не роняет старт** (только
// предупреждение); тексты плагинов в лог не попадают (инвариант 13).
//
// Ф5в: **сначала** установка deploy-плагинов (образ/PVC, `plugins.deployDir`),
// затем активация — иначе поставленный образом плагин не попал бы в
// `plugins.lock.json` и не активировался при первом старте.
try {
  const deploy = await handle.pluginRuntime.installDeployPlugins({ actor: 'startup' });
  if (deploy.installed.length > 0 || deploy.failed.length > 0) {
    console.log(
      `[plugins] deploy: установлено ${deploy.installed.length}, ` +
        `пропущено ${deploy.skipped.length}, ошибок ${deploy.failed.length}`,
    );
  }
} catch (err) {
  console.warn(
    `[plugins] установка deploy-плагинов не выполнена: ${err instanceof Error ? err.message : String(err)}`,
  );
}
try {
  const results = await handle.pluginRuntime.activateInstalled({ actor: 'startup' });
  if (results.length > 0) {
    const activated = results.filter((item) => item.outcome === 'activated').length;
    console.log(`[plugins] активировано: ${activated}, отклонено: ${results.length - activated}`);
  }
} catch (err) {
  console.warn(
    `[plugins] старт-активация не выполнена: ${err instanceof Error ? err.message : String(err)}`,
  );
}
// ADR-160 (Ф10): состав активаций после старта — синхронизировать шаблоны
// пайплайнов плагинов (идемпотентно, ошибка не роняет старт).
try {
  await handle.syncPluginPipelines();
} catch (err) {
  console.warn(
    `[pipelines] синхронизация шаблонов плагинов не выполнена: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
}

let shuttingDown = false;

async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[Shutdown] Получен сигнал ${signal}, начинаю graceful shutdown...`);

  // ADR-094: снять readiness до остановки сервера/коллекторов — скрейп в момент
  // shutdown видит `synth_ready 0`.
  setSynthReady(handle.metrics, 0);

  server.close((err) => {
    if (err) console.error('[Shutdown] Server close error:', err);
  });
  console.log('[Shutdown] HTTP сервер больше не принимает соединения');

  eventHub.shutdown();

  wss.close((err) => {
    if (err) console.error('[Shutdown] WSS close error:', err);
  });
  console.log('[Shutdown] WebSocket-сервер остановлен');

  queueManager.stopAll();
  console.log('[Shutdown] Очередь остановлена');

  // ADR-089: остановить авто-архивацию ephemeral-сессий.
  stopEphemeralSweeper();

  // ADR-089: остановить retention-очистку журнала событий.
  stopEventJournalPruner();

  // ADR-102: остановить retention-очистку роллапов аналитики.
  stopAnalyticsRollupPruner();

  // Этап 1 roadmap 0.13 (блок 3): остановить retention-очистку вопросов и
  // освободить ожидания ответа.
  stopQuestionPruner();

  // Этап 1 roadmap 0.13 (блок 4): остановить retention-очистку реестра
  // фоновых прогонов.
  stopBackgroundRunPruner();

  // PROP-097 (блок 5b): остановить retention-очистку логов фоновых процессов.
  stopProcessLogPruner();

  // ADR-115: остановить GC осиротевших вложений сообщений.
  stopAttachmentPruner();

  // ADR-115 × ADR-077: остановить уборку временных каталогов медиа-раннера.
  stopMediaTempPruner();

  // PROP-132 (Ф3в): остановить сервис терминалов (живые PTY гасятся).
  stopTerminalService();

  // ADR-094: остановить процессные метрики и фоновые доменные коллекторы
  // (таймеры сессий/хранилища, подписка шины, decision/journal).
  stopMetrics();

  // A2 «Живой обрыв связи с БД»: снять пробу восстановления и таймер рестарта —
  // на штатном shutdown они не должны стрелять повторно.
  stopStorageRuntime();

  // ADR-051 (срез): остановить планировщик расписаний.
  stopScheduler();

  // PROP-141 (Часть B): остановить движок таймеров/будильников.
  stopTimerService();

  // ADR-051 (дополнение): остановить цикл выбора лидера и отпустить лок
  // (координатор — единственный владелец лок-а).
  //
  // A2/дефект D3: шаг трогает БД (advisory-лок), поэтому при обрыве связи он
  // бросает — и раньше ошибка обрывала shutdown до `process.exit(exitCode)`,
  // из-за чего «БД недоступна» (69) вырождалась в 75/1. Теперь шаг best-effort:
  // код выхода остаётся тем, что запросили.
  try {
    await stopLeader();
  } catch (err) {
    console.warn(
      `[Shutdown] остановка лидера не выполнена (связь с БД?): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ADR-052 (этап II): остановить движок исходящих webhooks и retention-очистку.
  stopWebhookService();
  stopWebhookDeliveryPruner();

  const drainTimeout = 10_000;
  try {
    const activeSessions = await sessionManager.listActiveSessions();
    if (activeSessions.length > 0) {
      console.log(`[Shutdown] Ожидание завершения ${activeSessions.length} активных стримов...`);
      await Promise.race([
        waitForStreamsDrain(),
        new Promise<void>((resolve) => {
          setTimeout(() => {
            console.log(`[Shutdown] Таймаут ${drainTimeout}ms истёк, завершаю принудительно`);
            resolve();
          }, drainTimeout);
        }),
      ]);
    }
  } catch (err) {
    // A2/дефект D3: чтение активных сессий идёт в БД; при обрыве связи шаг не
    // должен менять код выхода процесса.
    console.warn(
      `[Shutdown] ожидание стримов пропущено (связь с БД?): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  console.log('[Shutdown] Завершено. Выход.');
  process.exit(exitCode);
}

async function waitForStreamsDrain(): Promise<void> {
  while (true) {
    const active = await sessionManager.listActiveSessions();
    if (active.length === 0) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

// Graceful shutdown — POST /admin/shutdown (только ADMIN).
// Регистрируется здесь, т.к. требует server/gracefulShutdown.
app.post('/admin/shutdown', auth.requireAdmin, async (c) => {
  void gracefulShutdown('API');
  return c.json({ status: 'shutting_down' });
});

// Admin routes
app.get('/admin/sessions/blocked', auth.requireAdmin, (c) => c.json({ sessions: [], count: 0 }));

process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });

// Restart из UI: режим — `SYNTH_RESTART_MODE` (default `disabled`; managed-деплой
// задаёт `process` — K8s/Docker перезапускают контейнер), рестарт — graceful
// shutdown с кодом 75. `/admin/shutdown` остаётся обычным выходом с кодом 0.
configureRestart({
  mode: resolveRestartMode(process.env),
  // Код выхода — из запроса: 75 (рестарт из API) или 69 (A2: пропала связь с БД).
  request: (_restartId, exitCode) => gracefulShutdown('API', exitCode ?? RESTART_EXIT_CODE),
});

console.log(`synth-backend starting on http://${host}:${port}`);
console.log(`  data dir: ${dataDir}`);
console.log(`  debug mode: ${config.auth.debugMode}`);
if (config.auth.debugMode) {
  console.log('  test users:');
  config.auth.testUsers?.forEach((u) => {
    console.log(`    ${u.username} [${u.roles.join(', ')}] → key: ${u.apiKey.slice(0, 8)}...`);
  });
}

const { server, wss } = await handle.listen(port, host);
