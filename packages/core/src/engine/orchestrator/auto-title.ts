/**
 * ADR-095 (шаг O9f): авто-именование сессии — ранний триггер, ручная
 * регенерация и триггер после раннего ответа хода.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Публичный член фасада (`regenerateTitle`) остался тонким делегатом с той же
 * сигнатурой — публичная поверхность класса не меняется.
 *
 * Инварианты: ADR-070 §2.6 (заголовок — отдельный LLM-вызов через
 * `GatewayProvider`, инвариант 3), ADR-102 (расход заголовка — aux-бакет
 * `title`, не смешивается с моделью сессии), ADR-118 §4 (публикуется только
 * сводка `session.updated` с именем).
 */
import type { Session } from '@itphx/synth-shared';
import type { BaseProvider } from '../../providers/base.js';
import { autoTitleSession } from '../../sessions/auto-title.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import { recordAuxUsageForSession } from './misc.js';

/**
 * Авто-именование сессии (ранний триггер): вызывается сразу после
 * подготовки запроса (провайдер уже выбран роутером) — до `turn.started`.
 *
 * Fire-and-forget: LLM-вызов заголовка не блокирует ход. План (первое
 * сообщение / диалог / пропуск) считает `shouldAutoTitle`; приветствие
 * первого сообщения LLM не зовёт вовсе.
 */
export function maybeAutoTitle(
  source: OrchestratorDepsSource,
  session: Session, provider: BaseProvider, providerName: string,
): void {
  const cfg = source.autoTitle;
  if (!cfg.enabled) return;
  const titleAgentDef = source.agentRegistry?.get('title');
  let titleProvider = provider;
  // Температура/размышления title-агента применяются и без своего
  // reasoningLevel. Gateway-обёртка уже есть в обоих случаях (инвариант 3).
  if (
    titleAgentDef
    && (titleAgentDef.reasoningLevel || titleAgentDef.temperature !== undefined)
    && providerName
  ) {
    const tp = source.getProvider(
      providerName, session, titleAgentDef.reasoningLevel,
      { temperature: titleAgentDef.temperature },
    );
    if (tp) titleProvider = tp;
  }
  void autoTitleSession(session, source.sessionManager, titleProvider, {
    config: cfg,
    onUsage: (usage, meta) => recordAuxUsageForSession(source, {
      sessionId: session.id,
      usage,
      ...(meta?.provider ? { provider: meta.provider } : {}),
      ...(meta?.model ? { model: meta.model } : {}),
      agent: 'title',
      source: 'title',
    }),
  })
    .then((title) => {
      if (title) {
        source.eventBus.publish(session.id, 'session.updated', {
          session_id: session.id,
          name: title,
        });
      }
    })
    .catch(() => {});
}

/**
 * Ручная регенерация заголовка сессии (`PATCH /api/v2/sessions/:id {title:""}`).
 *
 * Заголовок строится по диалогу (force) и **перетирает** текущий — в том
 * числе заданный пользователем. Возвращает обновлённую сессию; `null` —
 * сессии нет либо заголовок сформировать не удалось.
 */
export async function regenerateTitle(
  source: OrchestratorDepsSource,
  sessionId: string,
): Promise<Session | null> {
  const session = await source.sessionManager.getSession(sessionId);
  if (!session) return null;
  const providerName = session.settings.provider ?? '';
  const titleAgentDef = source.agentRegistry?.get('title');
  const provider = source.getProvider(
    providerName, session, titleAgentDef?.reasoningLevel,
    { temperature: titleAgentDef?.temperature },
  );
  if (!provider) return null;
  const title = await autoTitleSession(session, source.sessionManager, provider, {
    config: source.autoTitle,
    force: true,
    onUsage: (usage, meta) => recordAuxUsageForSession(source, {
      sessionId: session.id,
      usage,
      ...(meta?.provider ? { provider: meta.provider } : {}),
      ...(meta?.model ? { model: meta.model } : {}),
      agent: 'title',
      source: 'title',
    }),
  });
  if (!title) return null;
  return source.sessionManager.getSession(sessionId);
}

/**
 * ADR-070 §2.6: авто-именование сессии после **раннего** ответа хода
 * (микро-слой/локальная команда): провайдера хода ещё нет — резолвим его из
 * сессии для авто-имени. Гарды `shouldAutoTitle` отсекают приветствие,
 * служебные сообщения и `/`-команды.
 */
export function autoTitleAfterEarlyResponse(
  source: OrchestratorDepsSource,
  session: Session,
): void {
  const earlyTitleAgentDef = source.agentRegistry?.get('title');
  const earlyProviderName = session.settings.provider ?? '';
  const earlyProvider = source.getProvider(
    earlyProviderName, session, earlyTitleAgentDef?.reasoningLevel,
    { temperature: earlyTitleAgentDef?.temperature },
  );
  if (earlyProvider) maybeAutoTitle(source, session, earlyProvider, earlyProviderName);
}
