/**
 * Служебные user-сообщения истории сессии — **единый источник истины** для ядра
 * и UI.
 *
 * В историю попадают не только реплики человека: уведомления фоновых прогонов
 * (ADR-111/ADR-113), сообщения шедулера (ADR-051), срабатывания таймеров
 * (PROP-141), запись причины остановки хода (ADR-150), результат возобновления
 * саб-агента (ADR-149), инструкции продолжения после лимита вывода (ADR-041) и
 * прочие записи движка тоже имеют `role: 'user'` — иначе модель их не увидит.
 *
 * Классификация живёт здесь, а не в ядре, потому что нужна **двум** сторонам:
 *  - ядро (`sessions/user-messages.ts`) — авто-тайтл, границы хода, статистика
 *    автора: служебная запись не считается второй репликой пользователя;
 *  - UI (`components/chat/ChatMessage.tsx`) — служебная запись рисуется
 *    системным блоком (`Notice`), а не пузырём человека.
 *
 * Раньше список был скопирован в двух местах и разъезжался: тип, добавленный в
 * ядре, но не в UI, показывался пользователю как **его собственная реплика** с
 * машинным текстом движка (репорт владельца: `subagent_resumed_result` с сырым
 * конвертом `<task_result>` в пузыре). Новый тип служебной записи добавляется
 * **только здесь** — UI получает его автоматически (общая ветка-фоллбек).
 */
import { STEER_METADATA_KEY } from './steering.js';

/**
 * `metadata.type` служебных user-сообщений.
 *
 * Список — по `metadata.type`; маркеры-флаги (`metadata.scheduler`,
 * `metadata.source === 'tool-attachment'`, `metadata.schedule_id`) проверяются
 * отдельно в `isServiceUserMessage`.
 */
export const SERVICE_USER_MESSAGE_TYPES = new Set<string>([
  /** ADR-111/ADR-113: завершение фонового прогона (процесс/саб-агент). */
  'background_run_result',
  /** PROP-141 (Часть B): срабатывание таймера/будильника. */
  'timer_fired',
  /** PROP-141 (Часть D): перенос сессии между проектами. */
  'session_moved',
  /** ADR-150: durable-запись причины остановки хода. */
  'execution_stopped',
  /** ADR-041 × task: диагностика повторного пустого ответа саб-агента. */
  'empty_response_notice',
  /** ADR-041 × continuation: инструкция продолжить после лимита вывода. */
  'output_limit_notice',
  /**
   * ADR-149 × ADR-155: результат возобновления саб-агента
   * (успех/провал/остановка).
   *
   * legacy: ядро больше не пишет такие записи (ADR-155) — resume возвращает
   * итог вызывающему (результатом тула/портом), а не в историю родителя
   * (запись `user` между `assistant(tool_calls)` и `tool`-результатами рвала
   * пару и провайдер отвечал `400`). Тип остаётся ради исторических данных.
   */
  'subagent_resumed_result',
  /** ADR-149: служебное сообщение-продолжение после «Стопа»/падения. */
  'resume_notice',
  /**
   * ADR-155 (аддендум): ответ на вопрос получен после восстановления —
   * служебная реплика, которая поднимает ход. **Не** реплика человека: без
   * этого типа лента рисовала бы её пузырём пользователя (класс дефекта
   * `subagent_resumed_result`).
   */
  'question_answer_notice',
]);

/** Поля сообщения, нужные для классификации (структурно совместимо с `Message`). */
export interface ServiceUserMessageLike {
  author?: string | null;
  ephemeral?: boolean;
  metadata?: Record<string, unknown> | null;
}

/**
 * Служебное user-сообщение: не является репликой пользователя в диалоге.
 *
 * Признаки (любой): `ephemeral` (локальный ответ `/`-команды), `synthetic`
 * (системные state-сообщения), steer-инъекция (`metadata.steer`), тип из
 * `SERVICE_USER_MESSAGE_TYPES`, сообщение шедулера (`metadata.scheduler` /
 * `metadata.schedule_id` / `author === 'Scheduler'`), вложение тула
 * (`metadata.source === 'tool-attachment'`).
 */
export function isServiceUserMessage(message: ServiceUserMessageLike): boolean {
  if (message.ephemeral) return true;
  const meta = message.metadata;
  if (meta) {
    if (meta.synthetic === true) return true;
    if (meta[STEER_METADATA_KEY] === true) return true;
    if (typeof meta.type === 'string' && SERVICE_USER_MESSAGE_TYPES.has(meta.type)) return true;
    if (meta.scheduler === true) return true;
    if (meta.schedule_id !== undefined) return true;
    if (meta.source === 'tool-attachment') return true;
  }
  if (message.author === 'Scheduler') return true;
  return false;
}

/**
 * Машиночитаемые блоки конверта `<task_result>` (результат прогона саб-агента
 * для модели). В человекочитаемый текст они попадать не должны.
 */
const TASK_RESULT_MACHINE_BLOCKS = [
  'summary',
  'status',
  'child_session_id',
  'attempts',
  'steps_completed',
  'routed_by',
  'quality',
  'partial_output',
  'todos',
] as const;

/**
 * Компактная выжимка длинного текста для служебной записи.
 *
 * Результат возобновлённого саб-агента — это **его** финальный отчёт (полный
 * ответ ребёнка). Копировать его целиком в ленту родителя нельзя: сообщение
 * ребёнка уже есть в его собственной сессии, а в чате родителя получается
 * второй экземпляр того же текста (репорт владельца: «в чат основной сессии
 * прилетело сообщение, относящееся к восстановленной сессии саб-агента»).
 *
 * Выжимка — первый непустой абзац (до `max` символов, с `…`), остальное
 * доступно по ссылке на сессию ребёнка (`metadata.child_session_id`).
 */
export function compactText(text: string, max = 400): string {
  const normalized = typeof text === 'string' ? text.trim() : '';
  if (!normalized) return '';
  const firstParagraph = normalized.split(/\n\s*\n/).find((p) => p.trim().length > 0) ?? normalized;
  const collapsed = firstParagraph.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max).trimEnd()}…`;
}

/**
 * Человекочитаемая часть конверта `<task_result>`.
 *
 * Конверт — машинный формат результата саб-агента (`engine/tools/task`): в нём
 * лежат `<summary>`, `<status>`, `<child_session_id>`, `<attempts>` и, для
 * провала, человеческая фраза причины (`Subagent execution error "fixer" after
 * 3 attempt(s): TypeError: fetch failed`). В служебную запись родителя (и в UI)
 * конверт целиком попадать не должен — иначе пользователь видит XML в ленте.
 *
 * Возвращает: для конверта — остаток после вырезания машинных блоков (причина
 * провала); для обычного текста — текст как есть.
 */
export function readableTaskResult(content: string): string {
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text.startsWith('<task_result')) return text;
  let inner = text
    .replace(/^<task_result[^>]*>/, '')
    .replace(/<\/task_result>\s*$/, '');
  for (const tag of TASK_RESULT_MACHINE_BLOCKS) {
    inner = inner.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g'), ' ');
  }
  return inner.replace(/\s+/g, ' ').trim();
}
