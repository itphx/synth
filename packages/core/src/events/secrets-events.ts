/**
 * Событие шины `secrets.updated` — **слой секретов vault изменился**
 * (ADR-151 / PROP-145).
 *
 * ## Зачем единый шов
 *
 * Мутировать vault можно двумя путями: HTTP-роуты (`createSecretsRoutes`:
 * `POST /secrets`, `PATCH /:id`, `/:id/rotate|revoke|restore`, `DELETE /:id`) и
 * тулы `synth_secret_create|update|rotate|revoke|restore|delete`
 * (`engine/tools/instance-secrets.ts`). Без события панель «Секреты»
 * (`SecretsTab`) перечитывала списки только после локальных мутаций того же
 * клиента: секрет, созданный/отозванный/повёрнутый другим пользователем или
 * агентом в чате, не появлялся у другого клиента до перезагрузки страницы.
 * Поэтому публикация — здесь, один помощник на оба пути.
 *
 * ## Контракт
 *
 * - канал — **инстансный** (`EventBus.publishInstance`, `INSTANCE_EVENT_CHANNEL`,
 *   ADR-118): vault — общий слой секретов инстанса (с проектной областью
 *   записей); новых транспортных каналов не заводим (инвариант 6 `AGENTS.md`);
 * - payload минимальный **по построению** — только `{ action }`
 *   (`SecretsUpdatedEventData`): без адресации объекта (`scope`, `projectId`,
 *   `secretId`), событие — лишь сигнал «перечитать списки» (`GET /api/v2/secrets`);
 * - **значения и маски секретов в событие не попадают никогда** (инвариант 13
 *   `AGENTS.md`). Это свойство типа payload'а, а не соглашение вызывающих;
 * - хук публикации **необязателен**: без шины (тесты, сторонние потребители)
 *   фабрика/тулы работают как раньше — событие не публикуется, падений нет.
 */
import type { SecretsChangeAction, SecretsUpdatedEventData } from '@itphx/synth-shared';
// Контракт шины переиспользуем у соседнего шва (`mcp.updated`) — тот же
// минимум (`publishInstance`), дублировать тип незачем.
import type { InstanceEventPublisherLike } from './agents-events.js';

export type { InstanceEventPublisherLike };

/**
 * Что изменилось в слое секретов — информация **входного** хука публикации.
 *
 * Адресация записи (`scope`, `projectId`, `secretId`) остаётся у вызывающего и
 * в событие шины **не публикуется**: payload `secrets.updated` — только
 * `{ action }` (см. `SecretsUpdatedEventData`).
 */
export interface SecretsChangedInfo {
  /** Вид мутации. */
  action: SecretsChangeAction;
  /** Скоуп записи (`instance` — общая для инстанса, `project` — проекта). */
  scope?: 'instance' | 'project';
  /** Проект записи (`scope: 'project'`). */
  projectId?: string | null;
  /** id записи vault, которой коснулась мутация. */
  secretId?: string;
}

/**
 * Хук «слой секретов изменился» — вызывается **после** успешной записи;
 * `createSecretsRoutes` и тулы `synth_secret_*` передают его в
 * `publishSecretsUpdated`.
 */
export type SecretsChangedHook = (info: SecretsChangedInfo) => void;

/**
 * Опубликовать `secrets.updated` в инстансный канал шины.
 *
 * `bus` не задан — no-op (хук необязателен, поведение прежнее). В payload
 * уходит **только** вид мутации (`{ action }`): ни адресации объекта, ни
 * значения, ни маски секрета в событие не попадают.
 */
export function publishSecretsUpdated(
  bus: InstanceEventPublisherLike | undefined | null,
  info: SecretsChangedInfo,
): void {
  // Шина может прийти урезанной (тесты/встраивания передают только `publish`
  // для `message.updated`) — без `publishInstance` событие пропускаем, не падаем.
  if (!bus || typeof bus.publishInstance !== 'function') return;
  const data: SecretsUpdatedEventData = { action: info.action };
  bus.publishInstance('secrets.updated', data);
}

/** Готовый хук для фабрики роутов/тулов: `onSecretsChanged` поверх шины. */
export function secretsChangedPublisher(
  bus: InstanceEventPublisherLike | undefined | null,
): SecretsChangedHook {
  return (info) => publishSecretsUpdated(bus, info);
}
