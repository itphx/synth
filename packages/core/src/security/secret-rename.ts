/**
 * ADR-153 §5: **переименование записи vault распространяется на историю сессий**.
 *
 * Плейсхолдер `⟦SYNTH_SECRET:<адрес>⟧` (ADR-153 §1) несёт **имя** записи внутри
 * адреса. Значит, переименование секрета — это не только мутация записи vault:
 * прежние токены в документах сессий начинают адресовать несуществующее имя и
 * дают fail-closed (`SECRET_UNRESOLVED`) в точках потребления. Поэтому
 * `rename` распространяется на затронутые сессии тем же вызовом, что поменял имя.
 *
 * ## Инварианты
 *
 * - **Сессии ищутся по метаданным** (`obfuscationRefs` — обратный индекс,
 *   PROP-145): история читается только у тех сессий, где ссылка на запись уже
 *   есть. Для `scope:'project'` — только сессии этого проекта (проектный секрет
 *   адресуется из сессии своего проекта, ADR-153 §3), для `instance` — все
 *   видимые (включая архивные: архив — «сессия закрыта», а не «ссылок нет»).
 * - **Точечные мутации** (инвариант 2): переписывается одно сообщение
 *   (`mutateMessage`), затем одним `mutateMeta` перекладываются ключи `refs`.
 *   Полной записи документа нет — иначе снимок, прочитанный до чужой дозаписи,
 *   затёр бы её (ADR-144).
 * - **Событие на каждое изменение** (`message.updated`, инвариант 27): лента
 *   другого клиента не должна «залипать» после переименования.
 * - **Объём считается ДО изменений** и возвращается вызывающему; выше лимита
 *   (`RENAME_MAX_SESSIONS`) операция не начинается — нужен явный `force`.
 * - **Идемпотентность:** повторный вызов (refs уже указывают на новое имя)
 *   ничего не меняет и возвращает нули.
 * - **Сбой одной сессии не отменяет остальные** (это не транзакция: имена уже
 *   разные в разных документах), но попадает в отчёт `failed[]` и в журнал.
 * - **Значений нет нигде**: ни в ответе, ни в журнале, ни в событиях — только
 *   имя/id записи и числа (ADR-151 «метаданные наружу»).
 *
 * Модуль сознательно не знает `SessionManager`: он принимает **структурный**
 * источник (тот же приём, что у `security/vault-refs.ts`), поэтому им
 * пользуются и HTTP-граница (`PATCH /api/v2/secrets/:id`), и агентский тул
 * `synth_secret_update`, и тесты.
 */
import type { Message, ObfuscationSecretRef, SessionMeta, VaultSecretScope } from '@itphx/synth-shared';
import { formatVaultSecretToken, parseVaultSecretToken } from '@itphx/synth-shared';
import { collectSecretTokens, rewriteSecretTokens } from '../engine/gateway/obfuscator.js';
import type {
  MutateMessageOptions,
  MutateMessageResult,
  MutateMetaOptions,
  MutateMetaResult,
} from '../storage/ports/session-repository.js';
import { isObfuscationSecretRef } from './vault-refs.js';
import { recordVaultAudit } from './vault-audit.js';
import type { SecurityAuditRepository } from '../storage/ports/security-audit-repository.js';
import { warning } from '../logger.js';

/**
 * Потолок числа сессий в одной операции переименования.
 *
 * Переименование — проход по документам сессий: на инстансе с тысячами сессий
 * это уже не «правка метаданных», а миграция, и запускать её молча нельзя
 * (клиент должен подтвердить объём). Выше лимита операция **не начинается**;
 * явный `force` (`?force=1` / `force: true`) выполняет её без потолка.
 */
export const RENAME_MAX_SESSIONS = 200;

/** Машинный код отказа «объём переименования выше лимита». */
export const SECRET_RENAME_TOO_LARGE = 'SECRET_RENAME_TOO_LARGE' as const;

/** Сессия в объёме переименования (метаданные, история не читается). */
export interface RenameSessionHolder {
  id?: string;
  title?: string;
  projectId?: string;
  obfuscationRefs?: Record<string, ObfuscationSecretRef>;
}

/**
 * Источник сессий для распространения переименования.
 *
 * Методы — метод-стиль (не свойства-стрелки): параметры методов в TS
 * бивариантны, поэтому `SessionManager` подходит к этому источнику структурно,
 * без обёрток и приведений.
 */
export interface SecretRenameSessions {
  /** Лёгкий список (метаданные без истории): `SessionManager.listSessions`. */
  listSessions?(
    filter?: { projectId?: string },
    options?: { includeArchived?: boolean },
  ): Promise<readonly RenameSessionHolder[]>;
  /** Порт хранения, когда менеджера под рукой нет (CLI/doctor). */
  listLight?(filter?: { projectId?: string }): Promise<readonly RenameSessionHolder[]>;
  /** История одной сессии — нужна только затронутым (по метаданным). */
  getSession(sessionId: string): Promise<{ messages?: readonly Message[] } | null>;
  /** Точечная правка сообщения (ADR-144). */
  mutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
    opts?: MutateMessageOptions,
  ): Promise<MutateMessageResult<T>>;
  /** Точечная правка метаданных — re-key ссылок. */
  mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>>;
}

/**
 * Приёмник событий шины: `message.updated` в канал сессии (инвариант 27).
 * Структурно — `EventBus` (тот же метод `publish`).
 */
export interface SecretRenameEventSink {
  publish(sessionId: string, type: string, data?: Record<string, unknown>): void;
}

/** Вход распространения переименования. */
export interface SecretRenameRequest {
  /** Скоуп записи: `project` — только сессии проекта, `instance` — все видимые. */
  scope: VaultSecretScope;
  /** Проект записи (`scope: 'project'`); для `instance` — `null`. */
  projectId: string | null;
  /** id записи vault (по нему ищутся ссылки в `obfuscationRefs`). */
  secretId: string;
  /** Прежнее имя — только для проверки «имя не изменилось» (no-op). */
  fromName: string;
  /** Новое имя (его адрес пишется в токены). */
  toName: string;
  /**
   * Выполнить без потолка сессий. Проверку объёма делает вызывающий
   * ({@link SecretRenameService.preview}) **до** изменения имени — иначе отказ
   * 409 приходил бы уже после мутации записи.
   */
  force?: boolean;
  /**
   * Не повторять проверку лимита (вызывающий уже вызвал `preview` с тем же
   * входом). Гонка «объём вырос между проверкой и применением» в этом случае
   * не приводит ко второму отказу: имя уже изменено, отменять нечего.
   */
  skipLimitCheck?: boolean;
  /** Актор (человек) — для журнала `scope:'vault'`. */
  actor?: string;
}

/** Объём переименования (считается ДО изменений). */
export interface SecretRenameVolume {
  /** Сессии, в которых есть что переписать (сообщения или ключи `refs`). */
  sessions: number;
  /** Сообщения, где встречается прежний токен. */
  messages: number;
  /** Сколько различных токенов (плейсхолдеров) переписано в сообщениях. */
  placeholders: number;
}

/** Итог распространения переименования. */
export interface SecretRenameResult {
  /** Фактически выполненный объём (при `noop` — нули). */
  affected: SecretRenameVolume;
  /** Сессии, которые не удалось обновить (без значений: id + машинная причина). */
  failed: { sessionId: string; reason: string }[];
  /** `true` — изменений не требовалось (повторный вызов). */
  noop?: boolean;
}

/** Оценка объёма + признак превышения лимита (для отказа 409 до изменений). */
export interface SecretRenamePreview extends SecretRenameVolume {
  /** Потолок сессий в одной операции. */
  limit: number;
  /** `true` — объём выше потолка: нужен `force`. */
  tooLarge: boolean;
}

/** Типизированная ошибка переименования (HTTP-граница маппит её в 409). */
export class SecretRenameError extends Error {
  constructor(
    readonly code: typeof SECRET_RENAME_TOO_LARGE,
    message: string,
    readonly status: number,
    readonly details: SecretRenameVolume & { limit: number },
  ) {
    super(message);
    this.name = 'SecretRenameError';
  }
}

/** Зависимости сервиса (инъекция — тесты работают с фейками/реальным менеджером). */
export interface SecretRenameServiceDeps {
  /** Источник сессий и точечных мутаций. */
  sessions: SecretRenameSessions;
  /** Шина событий: `message.updated` (инвариант 27). */
  eventBus?: SecretRenameEventSink;
  /** Журнал безопасности (`scope:'vault'`), только числа и имена. */
  audit?: SecurityAuditRepository;
}

/** План по одной сессии: что переписать и сколько. */
interface SessionPlan {
  sessionId: string;
  /** `старый токен → новый токен` (адрес и/или имя изменились). */
  replacements: Map<string, string>;
  /** id сообщений, в которых встречается прежний токен. */
  messageIds: string[];
  /**
   * Число переименованных плейсхолдеров — **различных токенов** в сообщениях (не
   * вхождений: текст сообщения дублируется в `content` и `parts[].text`, и
   * «два вхождения одного токена» — это один плейсхолдер).
   */
  placeholders: number;
  /** Сколько ключей `obfuscationRefs` будет переложено. */
  rekeyed: number;
}

/**
 * Какие из заменяемых токенов реально есть в сообщении (различные, в порядке
 * появления). Используется и на подсчёте объёма, и при записи — иначе счёт
 * разошёлся бы с фактом.
 */
function _matchedTokens(
  message: unknown,
  replacements: ReadonlyMap<string, string>,
): Map<string, string> {
  const matched = new Map<string, string>();
  for (const token of collectSecretTokens(message)) {
    const next = replacements.get(token);
    if (next !== undefined) matched.set(token, next);
  }
  return matched;
}

/** Пустой объём (no-op). */
function emptyVolume(): SecretRenameVolume {
  return { sessions: 0, messages: 0, placeholders: 0 };
}

/**
 * Токен адреса `{scope, projectId, name [, key]}`; `null` — имя/адрес невалидны
 * (импорт, ручная правка хранилища) — молча пропускаем: собрать заведомо
 * нечитаемую ссылку хуже, чем оставить прежнюю.
 */
function safeToken(projectId: string | null, name: string, key: string | null): string | null {
  try {
    return formatVaultSecretToken({ projectId, name, key });
  } catch {
    return null;
  }
}

function errorReason(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code !== '') return code;
  const message = err instanceof Error ? err.message : String(err);
  // Причина без значений: текст порта/менеджера их не содержит, но и имя
  // секрета сюда не подставляем — только машинный код/короткий текст.
  return message.slice(0, 200);
}

/**
 * Сервис распространения переименования секрета на документы сессий.
 *
 * Две фазы, вызывающий использует их по порядку:
 * 1. {@link preview} — объём **до** изменений (нужен для 409/подтверждения);
 * 2. {@link propagate} — переписать токены и переложить ссылки.
 */
export class SecretRenameService {
  constructor(private readonly _deps: SecretRenameServiceDeps) {}

  /** Оценка объёма переименования — ничего не меняет. */
  async preview(request: SecretRenameRequest): Promise<SecretRenamePreview> {
    const plans = await this._plan(request);
    const volume = this._volumeOf(plans);
    return { ...volume, limit: RENAME_MAX_SESSIONS, tooLarge: volume.sessions > RENAME_MAX_SESSIONS };
  }

  /**
   * Распространить переименование: переписать токены в затронутых сообщениях
   * (по одному `mutateMessage`), переложить ключи `obfuscationRefs` одним
   * `mutateMeta`, опубликовать `message.updated`, записать журнал.
   */
  async propagate(request: SecretRenameRequest): Promise<SecretRenameResult> {
    const plans = await this._plan(request);
    const planned = this._volumeOf(plans);

    if (!request.skipLimitCheck && !request.force && planned.sessions > RENAME_MAX_SESSIONS) {
      throw this._tooLargeError(planned);
    }

    if (plans.length === 0) {
      // Повторный вызов: refs уже указывают на новое имя — менять нечего.
      return { affected: emptyVolume(), failed: [], noop: true };
    }

    const failed: SecretRenameResult['failed'] = [];
    const applied: SecretRenameVolume = emptyVolume();
    let renamedPlaceholders = 0;

    for (const plan of plans) {
      try {
        const changed = await this._applyPlan(plan);
        renamedPlaceholders += changed.placeholders;
        if (changed.messages > 0 || changed.placeholders > 0) {
          applied.sessions += 1;
          applied.messages += changed.messages;
          applied.placeholders += changed.placeholders;
        }
      } catch (err) {
        // Сбой одной сессии не отменяет остальные: имя уже переименовано, и
        // «оставить как было» здесь нельзя — сессия попадёт в отчёт и в журнал.
        failed.push({ sessionId: plan.sessionId, reason: errorReason(err) });
      }
    }

    await this._audit(request, planned, applied, renamedPlaceholders, failed);

    return { affected: applied, failed, ...(applied.sessions === 0 && applied.messages === 0 ? { noop: true } : {}) };
  }

  // ── Внутреннее ───────────────────────────────────────────────────────────

  /** Объём плана (сёссии/сообщения/вхождения). */
  private _volumeOf(plans: readonly SessionPlan[]): SecretRenameVolume {
    const volume = emptyVolume();
    for (const plan of plans) {
      volume.sessions += 1;
      volume.messages += plan.messageIds.length;
      volume.placeholders += plan.placeholders;
    }
    return volume;
  }

  /** Отказ 409: объём выше потолка (клиент повторит с `force`). */
  private _tooLargeError(volume: SecretRenameVolume): SecretRenameError {
    return new SecretRenameError(
      SECRET_RENAME_TOO_LARGE,
      `SECRET_RENAME_TOO_LARGE: ${volume.sessions} sessions reference the secret (limit ${RENAME_MAX_SESSIONS}, messages: ${volume.messages}); repeat with force`,
      409,
      { ...volume, limit: RENAME_MAX_SESSIONS },
    );
  }

  /**
   * План переименования: сессии по метаданным → карта замен → объём по истории.
   *
   * Прежнее имя берётся из **самого токена** в `obfuscationRefs` (`addr.name`), а
   * не из `request.fromName`: авторитетно соответствие «токен → secretId», и
   * если имя в токене уже другое, переписывать надо именно его. `fromName` нужен
   * лишь для no-op (имя не изменилось).
   */
  private async _plan(request: SecretRenameRequest): Promise<SessionPlan[]> {
    const fromName = request.fromName.trim();
    const toName = request.toName.trim();
    if (toName === '' || fromName === toName) return [];

    const scopeProjectId = request.scope === 'project' ? request.projectId : null;
    if (request.scope === 'project' && !scopeProjectId) return [];

    const holders = await this._listSessions(request);
    const plans: SessionPlan[] = [];

    for (const holder of holders) {
      const sessionId = (holder.id ?? '').trim();
      if (sessionId === '') continue;
      const refs = holder.obfuscationRefs;
      if (!refs || typeof refs !== 'object') continue;

      const replacements = new Map<string, string>();
      let rekeyed = 0;
      for (const [token, ref] of Object.entries(refs)) {
        if (!isObfuscationSecretRef(ref) || ref.secretId !== request.secretId) continue;
        const address = parseVaultSecretToken(token);
        // Legacy-номер (`⟦SYNTH_SECRET_N⟧`) имени не несёт — переименование его
        // не касается (значение подставляется по `refs`, ADR-153 §4).
        if (!address) continue;
        if ((address.projectId ?? null) !== scopeProjectId) continue;
        if (address.name === toName) continue;
        const next = safeToken(scopeProjectId, toName, address.key);
        if (!next || next === token) continue;
        replacements.set(token, next);
        rekeyed += 1;
      }
      if (replacements.size === 0) continue;

      const session = await this._deps.sessions.getSession(sessionId).catch(() => null);
      const messages = session?.messages ?? [];
      const messageIds: string[] = [];
      let placeholders = 0;
      for (const message of messages) {
        const matched = _matchedTokens(message, replacements);
        if (matched.size === 0) continue;
        messageIds.push(message.id);
        placeholders += matched.size;
      }

      plans.push({ sessionId, replacements, messageIds, placeholders, rekeyed });
    }

    return plans;
  }

  /**
   * Применить план к одной сессии: re-key ссылок одной мутацией метаданных и
   * поштучная перезапись сообщений с событием `message.updated`.
   */
  private async _applyPlan(plan: SessionPlan): Promise<{ messages: number; placeholders: number }> {
    const { sessionId, replacements } = plan;

    // 1. Re-key ссылок: один `mutateMeta` на сессию (не полная запись).
    const metaResult = await this._deps.sessions.mutateMeta(sessionId, (meta) => {
      const refs = meta.obfuscationRefs;
      if (!refs || typeof refs !== 'object') return { rekeyed: 0 };
      const next: Record<string, ObfuscationSecretRef> = {};
      let rekeyed = 0;
      for (const [token, ref] of Object.entries(refs)) {
        const replacement = replacements.get(token);
        if (replacement === undefined) {
          next[token] = ref;
          continue;
        }
        next[replacement] = ref;
        rekeyed += 1;
      }
      if (rekeyed > 0) meta.obfuscationRefs = next;
      return { rekeyed };
    }, { touchUpdatedAt: false, shouldWrite: (value) => value.rekeyed > 0 });
    if (!metaResult.found) throw new Error('session_not_found');

    // 2. Сообщения: точечная правка каждого затронутого (ADR-144), затем событие.
    let messages = 0;
    let placeholders = 0;
    for (const messageId of plan.messageIds) {
      const result = await this._deps.sessions.mutateMessage(sessionId, messageId, (message) => {
        const matched = _matchedTokens(message, replacements);
        if (matched.size === 0) return { placeholders: 0 };
        const { value } = rewriteSecretTokens(message, matched);
        // Поля `id`/`seq`/`createdAt`/`ord` иммутабельны — токенов в них нет,
        // поэтому копия поверх живого объекта их не меняет.
        Object.assign(message, value as Record<string, unknown>);
        return { placeholders: matched.size };
      }, { touchUpdatedAt: false });
      if (!result.found) continue;
      const renamed = result.value.placeholders;
      if (renamed === 0) continue;
      messages += 1;
      placeholders += renamed;
      this._publishUpdated(sessionId, result.message);
    }

    return { messages, placeholders };
  }

  /** `message.updated` в канал сессии (инвариант 27) — содержимое после правки. */
  private _publishUpdated(sessionId: string, message: Message): void {
    const sink = this._deps.eventBus;
    if (!sink) return;
    try {
      sink.publish(sessionId, 'message.updated', {
        message_id: message.id,
        // Аддитивно: клиенты, которые умеют применять содержимое, обновляют
        // ленту сразу; остальные игнорируют (как и прочие поля события).
        message,
        reason: 'secret_renamed',
      });
    } catch (err) {
      // Шина не должна отменять уже выполненную правку документа.
      warning('secret-rename', `событие message.updated не опубликовано: ${errorReason(err)}`);
    }
  }

  /** Журнал `scope:'vault'`, `action:'update'` — только имена/id и числа. */
  private async _audit(
    request: SecretRenameRequest,
    planned: SecretRenameVolume,
    applied: SecretRenameVolume,
    renamedPlaceholders: number,
    failed: SecretRenameResult['failed'],
  ): Promise<void> {
    await recordVaultAudit(this._deps.audit, {
      actor: request.actor ?? 'local',
      action: 'update',
      before: {
        secretId: request.secretId,
        scope: request.scope,
        projectId: request.projectId,
        name: request.fromName,
      },
      after: {
        secretId: request.secretId,
        scope: request.scope,
        projectId: request.projectId,
        name: request.toName,
        renamedPlaceholders,
        sessions: applied.sessions,
        messages: applied.messages,
        plannedSessions: planned.sessions,
        plannedMessages: planned.messages,
        failed: failed.length,
      },
    });
  }

  /**
   * Сессии-кандидаты по метаданным: ссылка на запись есть в `obfuscationRefs`.
   *
   * Для `scope:'project'` — только сессии проекта (проектный секрет из чужой
   * сессии не адресуется, ADR-153 §3); для `instance` — все видимые, включая
   * архивные (архив не снимает ссылку).
   */
  private async _listSessions(request: SecretRenameRequest): Promise<readonly RenameSessionHolder[]> {
    const filter = request.scope === 'project' && request.projectId
      ? { projectId: request.projectId }
      : undefined;
    const source = this._deps.sessions;
    const sessions = typeof source.listSessions === 'function'
      ? await source.listSessions(filter, { includeArchived: true })
      : typeof source.listLight === 'function'
        ? await source.listLight(filter)
        : [];
    return sessions.filter((holder) => {
      const refs = holder.obfuscationRefs;
      if (!refs || typeof refs !== 'object') return false;
      return Object.values(refs).some(
        (ref) => isObfuscationSecretRef(ref) && ref.secretId === request.secretId,
      );
    });
  }
}

/** Фабрика сервиса (точки сборки не создают класс напрямую). */
export function createSecretRenameService(deps: SecretRenameServiceDeps): SecretRenameService {
  return new SecretRenameService(deps);
}
