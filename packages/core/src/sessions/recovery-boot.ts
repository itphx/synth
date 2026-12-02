/**
 * ADR-149/ADR-155 п. 6: планировщик автовосстановления прерванных ходов при
 * старте инстанса (boot).
 *
 * Модуль — **чистый**: решение принимается по входным данным (сессии +
 * бюджет), без доступа к хранилищу, шине и оркестратору. Boot-контур
 * (`server/app/deps.ts` в core и `backend/app/deps.ts`) применяет план
 * (`recovery-boot-apply.ts`):
 *
 * - `resume-main` — основная (корневая) сессия: **сначала** доигрывание
 *   открытых `task`-вызовов (`orchestrator.replayOpenTaskCalls`), затем —
 *   обычный процессор очереди с resume-сообщением;
 * - `replay-by-parent` — дочерняя сессия, чей вызов у родителя ещё **открыт**:
 *   сама не запускается — её доиграет родитель (дерево от корня, ADR-155 п. 6);
 * - `repair-only` — «сиротская» дочерняя сессия (вызов родителя уже закрыт или
 *   `parentCallId` неизвестен): открытые вызовы закрываются tombstone'ами, в
 *   историю пишется остановка (`restart`), но прогон **не** запускается —
 *   результат родителю уже не нужен, а продолжение инициирует человек
 *   (`task.resume_session_id`);
 * - `deny` — отказ по бюджету (попытки на ход / crash-loop / выключенное
 *   автовосстановление): ход терминализируется, след остаётся в истории
 *   (`engine/stop-record.ts`).
 *
 * Бюджет у ребёнка — **тот же**, что у основной сессии (счётчик живёт в
 * сессии, `status.recovery`), поэтому цикл «рестарт → возобновление» не
 * становится бесконечным ни для основной сессии, ни для саб-агента.
 */

import type { SessionRecoveryState } from '@itphx/synth-shared';
import type { RecoveryConfig } from '@itphx/synth-shared/config';
import { evaluateRecovery, type RecoveryBudgetConfig, type RecoveryDenyReason } from './recovery.js';
import type { RecoveryRuntimeSettings } from '../storage/runtime-settings.js';
import { resolveRecoverySettings } from '../storage/runtime-settings.js';

/**
 * План восстановления одной сессии при старте инстанса.
 *
 * - `resume-main` — возобновить: доиграть детей и продолжить обычным
 *   процессором очереди;
 * - `replay-by-parent` — дочерняя, её открытый вызов доиграет родитель;
 * - `repair-only` — дочерняя-сирота: закрыть вызовы и записать остановку, но
 *   не запускать;
 * - `deny` — не возобновлять (бюджет исчерпан), причина — в `reason`.
 */
export type BootRecoveryPlan =
  | { action: 'resume-main'; sessionId: string }
  | { action: 'replay-by-parent'; sessionId: string }
  | { action: 'repair-only'; sessionId: string }
  | { action: 'deny'; sessionId: string; reason: RecoveryDenyReason };

/** Сессия во входе планировщика (только поля, нужные для решения). */
export interface BootRecoverySession {
  /** Id сессии. */
  id: string;
  /** Родитель сессии (задана — сессия дочерняя). */
  parentId?: string;
  /** Происхождение сессии (`subagent` — дочерняя сессия саб-агента). */
  sessionOrigin?: string;
  /**
   * Durable-связка «вызов родителя ↔ ребёнок» (ADR-155 п. 5): id `task`-вызова,
   * которым родитель создал эту сессию. Без неё после рестарта невозможно
   * сопоставить открытый `tool_call_id` с ребёнком.
   */
  parentCallId?: string;
  /**
   * Открытые (оставшиеся без результата) tool-вызовы в хвосте истории
   * **родителя** — факты о другой сессии, которые планировщик сам не прочитает
   * (он чистый).
   *
   * Почему список id, а не готовый флаг `parentCallOpen`: решение «доиграет ли
   * родитель этого ребёнка» — правило классификации, и оно должно проверяться
   * там же, где остальные правила (юнит-тест без хранилища, единый порядок
   * приоритетов). Готовый флаг перенёс бы правило в boot-контур, и две копии
   * неминуемо разъехались бы.
   */
  parentOpenCalls?: string[];
  /** Durable-счётчик автовосстановления (`status.recovery`). */
  recovery?: SessionRecoveryState;
}

/**
 * Дочерняя ли сессия (саб-агент).
 *
 * Признак — любой из двух: `parentId` задан (сессия создана как дочерняя) или
 * `sessionOrigin === 'subagent'`. Основная сессия пользователя не является
 * дочерней ни по одному из признаков.
 */
export function isChildSession(session: {
  parentId?: string;
  sessionOrigin?: string;
}): boolean {
  if (session.parentId) return true;
  return session.sessionOrigin === 'subagent';
}

/**
 * Доиграет ли открытый вызов ребёнка родитель (ADR-155 п. 6).
 *
 * Признак один: `parentCallId` ребёнка входит в **открытые** вызовы родителя.
 * Вызова нет (legacy-сессия до durable-связки), он уже закрыт результатом или
 * родитель нечитаем — родителю результат не нужен: ребёнок — «сирота».
 */
export function isReplayedByParent(session: {
  parentCallId?: string;
  parentOpenCalls?: string[];
}): boolean {
  const callId = session.parentCallId?.trim();
  if (!callId) return false;
  return (session.parentOpenCalls ?? []).includes(callId);
}

/**
 * План восстановления для списка сессий.
 *
 * Правила (приоритет сверху вниз):
 * 1. бюджет проверяется **одинаково** для всех видов (`evaluateRecovery`): при
 *    отказе план `deny` с причиной (`disabled`/`attempts`/`crash_loop`) — до
 *    любой классификации; иначе исчерпанный бюджет одного ребёнка не мешал бы
 *    поднимать остальных;
 * 2. корень (`parentId`/`sessionOrigin !== 'subagent'`) → `resume-main`;
 * 3. ребёнок, чей `parentCallId` открыт у родителя → `replay-by-parent` (сам не
 *    запускается: его доиграет родитель);
 * 4. остальные дети (вызов закрыт / связка неизвестна) → `repair-only`;
 * 5. порядок планов совпадает с порядком сессий во входе.
 *
 * `now` — текущее время (окно crash-loop считается по нему); не задано —
 * системное время.
 */
export function planBootRecovery(input: {
  sessions: BootRecoverySession[];
  config: RecoveryBudgetConfig;
  now?: Date;
}): BootRecoveryPlan[] {
  const now = input.now ?? new Date();
  return input.sessions.map((session) => {
    const decision = evaluateRecovery(session.recovery, input.config, now);
    if (!decision.allowed) {
      return { action: 'deny', sessionId: session.id, reason: decision.reason };
    }
    if (!isChildSession(session)) {
      return { action: 'resume-main', sessionId: session.id };
    }
    if (isReplayedByParent(session)) {
      return { action: 'replay-by-parent', sessionId: session.id };
    }
    return { action: 'repair-only', sessionId: session.id };
  });
}

/**
 * Бюджет восстановления по умолчанию — как дефолты секции `recovery`
 * (`shared/config/types.ts`): автовосстановление включено, 3 попытки на ход,
 * crash-loop — 3 рестарта за 10 минут.
 */
export const DEFAULT_RECOVERY_BUDGET: RecoveryBudgetConfig = {
  autoResume: true,
  maxAttempts: 3,
  windowMinutes: 10,
  maxRestarts: 3,
};

/** Секция `recovery` в не-нормализованном виде (из конфига). */
interface RecoverySectionLike {
  autoResume?: unknown;
  maxAttempts?: unknown;
  crashLoop?: unknown;
}

/**
 * Достать секцию `recovery` из произвольного объекта.
 *
 * Поддерживаются три формы (источник значения в конфиге инстанса):
 * 1. сама секция (`{autoResume, maxAttempts, crashLoop}`);
 * 2. объект с полем `recovery` (или `recoveryConfig`);
 * 3. объект с полем `synth`, внутри которого — `recovery`.
 *
 * Секция не найдена — `undefined` (бюджет берётся из дефолтов).
 */
function readRecoverySection(source: unknown): RecoverySectionLike | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const obj = source as Record<string, unknown>;
  for (const key of ['recovery', 'recoveryConfig'] as const) {
    const value = obj[key];
    if (value && typeof value === 'object') return value as RecoverySectionLike;
  }
  const synth = obj.synth;
  if (synth && typeof synth === 'object') {
    const value = (synth as Record<string, unknown>).recovery;
    if (value && typeof value === 'object') return value as RecoverySectionLike;
  }
  // Сама секция: у неё есть характерные поля.
  if ('autoResume' in obj || 'maxAttempts' in obj || 'crashLoop' in obj) {
    return obj as RecoverySectionLike;
  }
  return undefined;
}

/**
 * Собрать бюджет восстановления из конфига инстанса.
 *
 * Источник — секция `recovery` (`shared/config/types.ts`): `autoResume`
 * (мастер-выключатель), `maxAttempts` (бюджет попыток на ход),
 * `crashLoop.windowMinutes`/`crashLoop.maxRestarts` (детект crash-loop).
 *
 * Секция не найдена или поле невалидно — берётся дефолт (fail-safe: бюджет
 * действует всегда, даже если конфиг не задан).
 *
 * Runtime-патч (`settings.json`/PG) **не** учитывается — его читает
 * `resolveRecoveryBudgetFrom` (boot-контур); эта функция — частный случай без
 * runtime-слоя (совместимость и чистые вызовы).
 */
export function resolveRecoveryBudget(source: unknown): RecoveryBudgetConfig {
  return resolveRecoveryBudgetFrom({ config: source });
}

/**
 * Прочитать секцию `recovery` в виде `Partial<RecoveryConfig>` без мусорных
 * значений.
 *
 * Невалидное значение поля (`maxAttempts: '3'`, `0`, `1.5`) в частичный конфиг
 * не попадает: слой конфига для такого поля считается незаданным, и значение
 * берётся из дефолта схемы (fail-safe — как у `resolveRecoveryBudget`).
 */
function readRecoveryConfig(source: unknown): Partial<RecoveryConfig> {
  const section = readRecoverySection(source);
  if (!section) return {};
  const crashLoop =
    section.crashLoop && typeof section.crashLoop === 'object'
      ? (section.crashLoop as { windowMinutes?: unknown; maxRestarts?: unknown })
      : {};

  const config: Partial<RecoveryConfig> = {};
  if (typeof section.autoResume === 'boolean') config.autoResume = section.autoResume;
  if (typeof section.maxAttempts === 'number' && Number.isInteger(section.maxAttempts) && section.maxAttempts >= 1) {
    config.maxAttempts = section.maxAttempts;
  }
  const windowMinutes =
    typeof crashLoop.windowMinutes === 'number'
      && Number.isInteger(crashLoop.windowMinutes)
      && crashLoop.windowMinutes >= 1
      ? crashLoop.windowMinutes
      : undefined;
  const maxRestarts =
    typeof crashLoop.maxRestarts === 'number'
      && Number.isInteger(crashLoop.maxRestarts)
      && crashLoop.maxRestarts >= 1
      ? crashLoop.maxRestarts
      : undefined;
  if (windowMinutes !== undefined || maxRestarts !== undefined) {
    config.crashLoop = {
      windowMinutes: windowMinutes ?? DEFAULT_RECOVERY_BUDGET.windowMinutes,
      maxRestarts: maxRestarts ?? DEFAULT_RECOVERY_BUDGET.maxRestarts,
    };
  }
  return config;
}

/**
 * Бюджет восстановления с учётом **всех** слоёв: env > runtime > config.yaml >
 * дефолт схемы (ADR-023, инвариант 10).
 *
 * Единственная точка сборки бюджета: boot-контур (`server/app/deps.ts` в core
 * и `backend/app/deps.ts`) вызывает её при старте процесса, поэтому
 * runtime-значение (`PUT /api/v2/settings/recovery`) применяется при
 * **следующем** старте (`restartRequired: true`).
 *
 * `config` принимает три формы (как `resolveRecoveryBudget`): секция, объект с
 * полем `recovery`/`recoveryConfig` или `synth`-обёртка managed-конфига.
 */
export function resolveRecoveryBudgetFrom(params: {
  config?: unknown;
  runtime?: RecoveryRuntimeSettings;
  env?: NodeJS.ProcessEnv;
} = {}): RecoveryBudgetConfig {
  const resolved = resolveRecoverySettings({
    config: readRecoveryConfig(params.config),
    ...(params.runtime !== undefined ? { runtime: params.runtime } : {}),
    ...(params.env !== undefined ? { env: params.env } : {}),
  });
  return {
    autoResume: resolved.effective.autoResume,
    maxAttempts: resolved.effective.maxAttempts,
    windowMinutes: resolved.effective.crashLoop.windowMinutes,
    maxRestarts: resolved.effective.crashLoop.maxRestarts,
  };
}
