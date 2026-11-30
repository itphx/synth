// ADR-133: HTTP-контур обновлений (`/api/v2/updates`).
//
// - `GET /check?channel=auto|stable|beta&force=1` — проверка версии по каналу.
//   `force=1` игнорирует кэш (ADR-133: явная проверка работает всегда).
//   Сетевая ошибка → 502 `UPDATE_CHECK_FAILED`.
// - `POST /apply` body `{version?, channel?: 'stable'|'beta', restart?}` —
//   SSE-поток установки `npm install -g @itphx/synth@<version> --registry <reg>`.
//   Admission-гейт `getSelfUpdateSupport()`: Docker/Helm/managed и системный
//   npm-prefix → 409 `UPDATE_UNSUPPORTED` (контейнер «обновил» бы себя до
//   перезапуска пода и потерял версию образа).
//   Если `restart: true` и рестарт поддержан — после `done` запрашивается
//   graceful restart (exit 75, ADR-092 п. 7).
// - `GET /apply/status` — снапшот идущей/последней установки (с хвостом вывода):
//   по нему UI восстанавливает прогресс после ухода из раздела.
// - `GET /apply/stream` — SSE-поток текущей/последней операции **без запуска**
//   (`readGuard`): подписка ≠ запуск. Догон прогресса идёт этим путём, поэтому
//   гонка «снапшот ещё `running`, а установка уже завершилась» не может стоить
//   второго `npm install` (D3).
// - `POST /apply/cancel` — явная отмена (SIGTERM дочернему npm), идемпотентно.
//
// Догон отдаёт накопленный хвост **одним** кадром `snapshot` сразу после `start`
// (`{type:'snapshot', lines}` заменяет лог клиента целиком), а не повтором
// `progress`: потерянный кадр `progress` оставлял у клиента пустой лог до
// перезагрузки страницы.
//
// **Установка — фоновая серверная операция** (`UpdateApplyService`): SSE-поток —
// только подписчик. Обрыв соединения (уход из раздела настроек, закрытие
// вкладки) установку не прерывает; отмена — исключительно явный `cancel()`.
// Поэтому `c.req.raw.signal` здесь больше не гасит дочерний процесс.
import { Hono } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { SYNTH_VERSION, type UpdatesConfig } from '@itphx/synth-shared';
import type { MaintenanceAuditRepository } from '../../storage/ports/maintenance-audit-repository.js';
import {
  UpdateApplyService,
  applyStartEvent,
  isUpdateApplyFinished,
  type NpmInstallContext,
  type NpmInstallOutcome,
  type UpdateApplyEvent,
  type UpdateApplySnapshot,
} from '../../maintenance/apply-service.js';
import { getSelfUpdateSupport, type SelfUpdateSupport } from '../../maintenance/self-update.js';
import { buildUpdateInstallArgs, formatNpmCommand } from '../../maintenance/update.js';
import { markUpdateApplied } from '../../update-checker.js';
import { getRestartStatus } from '../restart.js';
import {
  checkForUpdates,
  fetchAvailableVersions,
  fetchLatestVersion,
  isSemver,
  resolveUpdateChannel,
  resolveUpdatesRegistry,
  type UpdateChannel,
  type UpdateChannelChoice,
} from '../../update-checker.js';

export type { NpmInstallContext, NpmInstallOutcome } from '../../maintenance/apply-service.js';

/** Значения `?channel=` (для проверки запроса). */
const CHANNEL_VALUES: readonly UpdateChannelChoice[] = ['auto', 'stable', 'beta'];

/** Тело `POST /apply`. */
export interface UpdateApplyBody {
  version?: string;
  channel?: UpdateChannel;
  restart?: boolean;
}

type Middleware = ReturnType<typeof createMiddleware>;

/** RBAC-граница контура обновлений (инвариант 16: доступ — на границе). */
export interface UpdateRoutesOptions {
  /** Guard проверки; по умолчанию — `auth.requireAuth`. */
  readGuard?: Middleware;
  /** Guard установки; по умолчанию — `auth.requireAuth`. */
  writeGuard?: Middleware;
}

/** Инъекция операций (тесты): без spawn/npm и без реального рестарта. */
export interface UpdateRoutesDeps {
  /** Эффективная секция `updates` (реестры каналов). */
  updates?: Partial<UpdatesConfig>;
  /** Аудит обслуживания (`update.applied`/`update.failed`). */
  audit?: MaintenanceAuditRepository;
  /** Admission-гейт self-update (тесты). */
  selfUpdateSupport?: () => Promise<SelfUpdateSupport> | SelfUpdateSupport;
  /**
   * Установка (тесты): код возврата либо `{code, stderr}` (stderr — для
   * диагностики TLS/ETARGET); при задании spawn не используется.
   */
  npmInstall?: (
    version: string,
    registry: string,
    context: NpmInstallContext,
  ) => Promise<number | NpmInstallOutcome>;
  /**
   * Env дочернего npm (ADR-099): CA инстанса (`security.tls`) и прокси-маршрут
   * реестра. По умолчанию — `resolveNpmInstallEnvironment`; монтирование
   * передаёт его явно.
   */
  npmEnvironment?: (registryUrl: string) => Promise<Record<string, string>>;
  /** Версия npm для события `start` (тесты). По умолчанию — `npm --version`. */
  npmVersion?: () => Promise<string | undefined>;
  /** Запрос рестарта (тесты). */
  requestRestart?: () => Promise<unknown>;
  /** Статус рестарта (тесты). */
  getRestartStatus?: () => { supported: boolean };
  /** Env (тесты). */
  env?: NodeJS.ProcessEnv;
  /**
   * Готовый сервис установки (тесты/композиция). По умолчанию фабрика создаёт
   * свой экземпляр: глобального singleton нет — состояние изолировано по app.
   */
  applyService?: UpdateApplyService;
  /**
   * Отметка успешной установки в кэше проверки (`markUpdateApplied`); по
   * умолчанию — запись в `{dataDir}/update-check.json`.
   */
  markApplied?: (input: { channel: UpdateChannel; version: string }) => Promise<unknown>;
}

function _parseChannel(raw: string | undefined): UpdateChannelChoice | undefined {
  if (raw === undefined || raw === '') return undefined;
  return (CHANNEL_VALUES as readonly string[]).includes(raw)
    ? (raw as UpdateChannelChoice)
    : undefined;
}

/** Финальный кадр завершённой операции (догон уже закончившейся установки). */
function finalEventOf(snapshot: UpdateApplySnapshot): UpdateApplyEvent {
  if (snapshot.state === 'done') {
    return {
      type: 'done',
      version: snapshot.version ?? '',
      channel: snapshot.channel ?? 'stable',
      registry: snapshot.registry ?? '',
      restartScheduled: snapshot.restartScheduled === true,
      message: snapshot.message ?? '',
    };
  }
  return {
    type: 'error',
    message: snapshot.error ?? snapshot.message ?? 'Установка завершилась без результата',
  };
}

/**
 * Приёмник кадров SSE (структурный контракт). Выделен, чтобы обрыв записи
 * проверялся тестом: брошенное `write` — сигнал «клиент отключился».
 */
export interface ApplyStreamSink {
  /** Записать кадр (`data: {...}\n\n`). Исключение = обрыв потока. */
  write: (chunk: string) => void;
  /** Закрыть поток; на уже закрытом не бросает. */
  close: () => void;
}

/**
 * Подписка на поток установки: снапшот (догон) + live-события сервиса.
 *
 * Поток — **только подписчик**: закрытие клиентом отписывает слушателя и **не**
 * трогает ни сервис, ни дочерний npm. Ошибка записи (`write` бросил, например
 * закрытый контроллер) снимает подписку и закрывает приёмник (D4): иначе
 * слушатель оставался бы в сервисе до завершения операции.
 *
 * @returns идемпотентная функция закрытия: и отписка, и закрытие приёмника
 * выполняются **ровно один раз** — повторные вызовы (после финального кадра,
 * `cancel()` потока, поздний `stop()`) ничего не делают и не бросают.
 */
export function openApplyStream(
  service: Pick<UpdateApplyService, 'subscribe' | 'getSnapshot'>,
  sink: ApplyStreamSink,
): () => void {
  let closed = false;
  let sinkClosed = false;
  let replaying = true;
  let unsubscribe: (() => void) | null = null;
  const buffered: UpdateApplyEvent[] = [];

  /**
   * Единый teardown: отписка и закрытие приёмника — каждое **ровно один раз**
   * (D4). `sinkClosed` — отдельный флаг, а не переиспользование `closed`:
   * при обрыве записи `closed` поднимается в этом же вызове, и без флага
   * последующие `stop()` закрывали бы приёмник повторно.
   */
  const closeAll = (): void => {
    if (!closed) {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
    }
    if (sinkClosed) return;
    sinkClosed = true;
    try {
      sink.close();
    } catch {
      // Поток уже закрыт клиентом — закрывать нечего.
    }
  };

  const write = (event: UpdateApplyEvent): void => {
    if (closed) return;
    try {
      sink.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      // Клиент уже отключился: без подписки и без исключений на закрытом потоке.
      closeAll();
    }
  };
  const deliver = (event: UpdateApplyEvent): void => {
    write(event);
    if (event.type === 'done' || event.type === 'error') closeAll();
  };

  // Подписка раньше снапшота: live-события между ними не теряются, порядок
  // восстанавливается буфером (снапшот → накопленный хвост → буфер).
  unsubscribe = service.subscribe((event) => {
    if (replaying) {
      buffered.push(event);
      return;
    }
    deliver(event);
  });

  /**
   * Снапшот (догон) — **один** кадр: накопленный хвост заменяет лог клиента
   * целиком (`start` лог больше не очищает — его сбрасывает только явный запуск
   * в UI). Live-строки (`progress`/`stderr`) идут только новыми — повторного
   * воспроизведения накопленного вывода здесь нет.
   */
  const snapshot = service.getSnapshot();
  const startEvent = applyStartEvent(snapshot);
  if (startEvent) {
    write(startEvent);
    write({ type: 'snapshot', lines: [...snapshot.lines] });
  }
  replaying = false;
  for (const event of buffered.splice(0)) deliver(event);
  if (closed) return closeAll;

  if (isUpdateApplyFinished(snapshot.state)) {
    deliver(finalEventOf(snapshot));
    return closeAll;
  }
  if (snapshot.state === 'idle') {
    // Установки нет вовсе (или она сброшена) — поток закрываем пустым.
    closeAll();
  }

  return closeAll;
}

/**
 * SSE-поток установки поверх `ReadableStream`: снапшот (догон) + live-события.
 * Запуска установки здесь нет — поток только читает состояние сервиса.
 */
function createApplyStream(service: UpdateApplyService): Response {
  let stop: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      stop = openApplyStream(service, {
        write: (chunk) => controller.enqueue(encoder.encode(chunk)),
        close: () => controller.close(),
      });
    },
    cancel() {
      // Отписка клиента: слушатель снимается, установка продолжается.
      stop?.();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    },
  });
}

export function createUpdateRoutes(
  auth: { requireAuth: Middleware },
  dataDir: string,
  deps: UpdateRoutesDeps = {},
  opts: UpdateRoutesOptions = {},
): Hono {
  const app = new Hono();
  const env = deps.env ?? process.env;
  const readGuard = opts.readGuard ?? auth.requireAuth;
  const writeGuard = opts.writeGuard ?? auth.requireAuth;

  // Установка — фоновая операция, живущая вне SSE-подписчика (per-app сервис).
  const service = deps.applyService ?? new UpdateApplyService({
    ...(deps.audit ? { audit: deps.audit } : {}),
    ...(deps.npmInstall ? { npmInstall: deps.npmInstall } : {}),
    ...(deps.npmEnvironment ? { npmEnvironment: deps.npmEnvironment } : {}),
    ...(deps.npmVersion ? { npmVersion: deps.npmVersion } : {}),
    ...(deps.requestRestart ? { requestRestart: deps.requestRestart } : {}),
    // После успешной установки кэш проверки больше не предлагает эту версию.
    markApplied: deps.markApplied ?? ((input) => markUpdateApplied(dataDir, input)),
    env,
  });

  app.get('/check', readGuard, async (c) => {
    const channelRaw = c.req.query('channel');
    const channel = _parseChannel(channelRaw);
    if (channelRaw !== undefined && channelRaw !== '' && channel === undefined) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `channel: ожидается ${CHANNEL_VALUES.join('|')}`,
        },
      }, 400);
    }
    const forceRaw = c.req.query('force');
    const force = forceRaw === '1' || forceRaw === 'true';

    try {
      const info = await checkForUpdates(dataDir, {
        ...(channel ? { channel } : {}),
        ...(deps.updates ? { updates: deps.updates } : {}),
        force,
      });
      return c.json(info);
    } catch (err) {
      return c.json({
        error: {
          code: 'UPDATE_CHECK_FAILED',
          message: err instanceof Error ? err.message : 'Ошибка проверки обновлений',
        },
      }, 502);
    }
  });

  /** Снапшот установки: восстановление состояния UI после ухода из раздела. */
  app.get('/apply/status', readGuard, (c) => c.json(service.getSnapshot()));

  /**
   * SSE-поток текущей/последней операции **без запуска** (D3): подписка ≠
   * запуск. UI догоняет прогресс отсюда, поэтому «снапшот `running`, а установка
   * уже завершилась» не может привести ко второму `npm install`.
   */
  app.get('/apply/stream', readGuard, () => createApplyStream(service));

  /** Явная отмена установки; идемпотентно — при простое вернёт `state:'idle'`. */
  app.post('/apply/cancel', writeGuard, (c) => c.json(service.cancel()));

  app.post('/apply', writeGuard, async (c) => {
    // Догон: установка уже идёт — второй npm не запускаем, отдаём поток текущей
    // операции (снапшот + накопленный хвост + live-события). Проверки версии и
    // реестра для повторного подключения не нужны: операция уже разрешена.
    // Чистая подписка (без риска гонки) — `GET /apply/stream`.
    if (service.getSnapshot().state === 'running') {
      return createApplyStream(service);
    }

    const body = (await c.req.json().catch(() => ({}))) as UpdateApplyBody;

    if (body.channel !== undefined && body.channel !== 'stable' && body.channel !== 'beta') {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: "channel: ожидается 'stable'|'beta'" },
      }, 400);
    }

    // Версия: явная (валидируется) или dist-tag канала.
    let requestedVersion: string | undefined;
    if (body.version !== undefined) {
      const normalized = String(body.version).trim().replace(/^v/, '');
      if (!isSemver(normalized)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `version: ожидается точная версия X.Y.Z (получено «${body.version}»); dist-tag не принимается`,
          },
        }, 400);
      }
      requestedVersion = normalized;
    }

    // ADR-133: admission-гейт — self-update только в standalone-поставке.
    const support = await (deps.selfUpdateSupport
      ? deps.selfUpdateSupport()
      : getSelfUpdateSupport({ env }));
    if (!support.supported) {
      return c.json({
        error: {
          code: 'UPDATE_UNSUPPORTED',
          message: 'Self-update на этом инстансе недоступен',
          reason: support.reason ?? 'обновление выполняется образом/выпуском',
        },
      }, 409);
    }

    const channel = body.channel ?? resolveUpdateChannel(SYNTH_VERSION);
    const registry = resolveUpdatesRegistry(channel, deps.updates);

    // Целевая версия проверяется **до** стрима: ошибки — обычным HTTP-ответом.
    let target: string;
    try {
      if (requestedVersion) {
        const versions = await fetchAvailableVersions(registry);
        if (!versions.includes(requestedVersion)) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `версия ${requestedVersion} не найдена в реестре канала ${channel}`,
            },
          }, 400);
        }
        target = requestedVersion;
      } else {
        target = await fetchLatestVersion(channel, registry);
      }
    } catch (err) {
      return c.json({
        error: {
          code: 'UPDATE_CHECK_FAILED',
          message: err instanceof Error ? err.message : 'Ошибка проверки версии',
        },
      }, 502);
    }

    const restartStatus = (deps.getRestartStatus ?? getRestartStatus)();
    const willRestart = body.restart === true && restartStatus.supported;

    // Scoped-ключ, не `--registry`: публичные зависимости должны ставиться
    // из реестра по умолчанию (в Gitea их нет — иначе 404).
    const installArgs = buildUpdateInstallArgs(target, registry, true);
    const installCommand = formatNpmCommand(installArgs);

    // Аудит и рестарт выполняет сервис по завершении npm — независимо от того,
    // остался ли хоть один подписчик SSE.
    await service.start({
      version: target,
      channel,
      registry,
      args: installArgs,
      command: installCommand,
      restart: willRestart,
    });

    return createApplyStream(service);
  });

  return app;
}
