/**
 * ADR-155: защитный слой непарных tool-пар перед отправкой истории провайдеру.
 *
 * Провайдер (DeepSeek, OpenAI-совместимые) требует жёсткого порядка: каждое
 * `assistant`-сообщение с `tool_calls` обязано **сразу** сопровождаться
 * `tool`-сообщениями на каждый `tool_call_id`. Любое сообщение между ними
 * (`user`/`system`/…) рвёт пару и даёт
 * `400 invalid_request_error: "An assistant message with 'tool_calls' must be
 * followed by tool messages responding to each 'tool_call_id'"` — после чего
 * падает **любой** следующий ход сессии (история пересобирается из хранилища).
 *
 * Откуда берутся такие истории (подтверждённый дефект): resume дочерней сессии
 * саб-агента писал в родителя `user`-сообщения с итогом возобновления, а
 * tool-результаты параллельных вызовов `task` записывались уже после них —
 * `assistant(tool_calls ×3) → user ×3 → tool ×3`.
 *
 * Модуль — **чистая функция**: вход не мутируется, история правится минимально
 * (только непарные пары), корректная история возвращается как есть
 * (`repaired: false`). Слой стоит на отправке в провайдера
 * (`engine/gateway/gateway-provider.ts`), поэтому лечит и уже сломанные
 * истории в данных, а не только предотвращает новые.
 */
import type { LLMMessage } from './base.js';
import { t as sm } from '../engine/system-messages.js';

/** Метрики ремонта: что именно пришлось поправить. */
export interface ToolPairingRepair {
  /** История изменена (порядок/синтетические результаты/отброшенные результаты). */
  repaired: boolean;
  /** Сколько посторонних сообщений переставлено за результаты вызова. */
  movedInterleaved: number;
  /** Сколько синтетических `tool`-результатов добавлено (результат потерян). */
  synthetic: number;
  /** Сколько `tool`-результатов отброшено (дубликат id или осиротевший результат). */
  droppedToolResults: number;
}

/** Итог ремонта: исправленная история и метрики. */
export interface ToolPairingRepairResult {
  messages: LLMMessage[];
  repair: ToolPairingRepair;
}

/** id вызова из элемента `toolUse` (`id` — поле протокола, остальное служебное). */
function callId(call: Record<string, unknown>): string | undefined {
  const id = call.id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** Синтетический результат потерянного вызова (пара не должна остаться разорванной). */
function syntheticToolResult(id: string): LLMMessage {
  return {
    // Собственного id у синтетической записи нет — в историю она не пишется,
    // живёт только в запросе (как чекпоинт сжатия, `orchestrator/overflow.ts`).
    id: '',
    role: 'tool',
    toolCallId: id,
    content: sm('tool.result_lost'),
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: '',
  };
}

/**
 * Починить непарные tool-пары в истории перед отправкой провайдеру.
 *
 * Правила (по одному assistant-блоку):
 *  1. `assistant` с непустым `toolUse` открывает блок; ids берутся **в порядке
 *     `toolUse`**;
 *  2. в промежутке до следующего `assistant` собираются `tool`-результаты этих
 *     id (первый на id) и **удаляются с исходных позиций**; повторный результат
 *     того же id отбрасывается (`droppedToolResults`);
 *  3. посторонние сообщения промежутка (`user`/`system`/…) сохраняются в исходном
 *     порядке и идут **после** результатов; те, что физически стояли между
 *     `assistant` и его результатами, считаются в `movedInterleaved`;
 *  4. для id без результата добавляется синтетический `tool`-результат
 *     (`tool.result_lost`), `synthetic += 1`;
 *  5. `tool`-результат, который не удалось прикрепить к текущему `assistant`
 *     (осиротевший вызов, чужой id, дубликат, позиция после другого блока),
 *     отбрасывается (`droppedToolResults`) — держать его на проводе нельзя:
 *     провайдер отвечает `400` на `tool` без пары. Историю в хранилище слой не
 *     меняет — это только payload запроса, поэтому отброшенное не теряется.
 *
 * Корректная история возвращается без изменений (`repaired: false`, метрики по
 * нулям) — тот же массив, без копирования.
 */
export function repairToolPairing(messages: LLMMessage[]): ToolPairingRepairResult {
  const out: LLMMessage[] = [];
  let movedInterleaved = 0;
  let synthetic = 0;
  let droppedToolResults = 0;

  let index = 0;
  while (index < messages.length) {
    const message = messages[index]!;

    if (message.role !== 'assistant' || !message.toolUse || message.toolUse.length === 0) {
      // Любой `tool`-результат, дошедший сюда, для провайдера невалиден: либо его
      // вызова нет ни в одном assistant (осиротевший), либо он стоит не сразу
      // после своего assistant (позиция уже потеряна). Оставлять его — гарантированный
      // `400`, поэтому отбрасываем (в хранилище данные не трогаются, это только
      // payload запроса). Так же — внутри промежутка (ниже): «сохранить tool
      // с чужим id» на проводе всегда даёт невалидную историю, поэтому такой
      // результат тоже отбрасывается (ADR-155 п. 8: осиротевшие `tool` — вон).
      if (message.role === 'tool') {
        droppedToolResults += 1;
        index += 1;
        continue;
      }
      out.push(message);
      index += 1;
      continue;
    }

    // ─── Блок assistant(tool_calls): ids в порядке toolUse ───────────
    out.push(message);
    const ids: string[] = [];
    for (const call of message.toolUse) {
      const id = callId(call);
      // Вызов без id сопоставить не с чем — он не участвует в парах.
      if (id && !ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0) {
      index += 1;
      continue;
    }

    /** Найденные результаты: id → сообщение и его исходная позиция. */
    const results = new Map<string, { message: LLMMessage; index: number }>();
    const interleaved: Array<{ message: LLMMessage; index: number }> = [];

    let scan = index + 1;
    while (scan < messages.length && messages[scan]!.role !== 'assistant') {
      const candidate = messages[scan]!;
      const id = candidate.role === 'tool' ? candidate.toolCallId : undefined;
      if (id && ids.includes(id) && !results.has(id)) {
        results.set(id, { message: candidate, index: scan });
      } else if (id && ids.includes(id)) {
        // Повторный результат того же вызова — провайдеру он не нужен.
        droppedToolResults += 1;
      } else if (candidate.role === 'tool') {
        // `tool`-результат, который не относится к текущему блоку (чужой id,
        // осиротевший или дубликат): сразу после этого assistant он невалиден —
        // провайдер отверг бы весь запрос. Поэтому отбрасываем.
        droppedToolResults += 1;
      } else {
        interleaved.push({ message: candidate, index: scan });
      }
      scan += 1;
    }

    // ─── Сразу после assistant: результаты в порядке ids ────────────
    for (const id of ids) {
      const found = results.get(id);
      if (found) {
        out.push(found.message);
      } else {
        out.push(syntheticToolResult(id));
        synthetic += 1;
      }
    }

    // ─── Затем — посторонние сообщения промежутка (исходный порядок) ─
    // «Оказалось между assistant и его результатами» — правее него был хотя бы
    // один найденный результат: значит порядок действительно изменился.
    let lastResultIndex = -1;
    for (const found of results.values()) {
      if (found.index > lastResultIndex) lastResultIndex = found.index;
    }
    for (const item of interleaved) {
      if (item.index < lastResultIndex) movedInterleaved += 1;
      out.push(item.message);
    }

    index = scan;
  }

  const repaired = synthetic > 0 || droppedToolResults > 0 || movedInterleaved > 0;
  return {
    messages: repaired ? out : messages,
    repair: { repaired, movedInterleaved, synthetic, droppedToolResults },
  };
}
