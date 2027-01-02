/**
 * «Файлы сессии» — агрегированный по сессии список путей-файлов и операций
 * над ними (упоминания в сообщениях, чтения и мутации инструментами).
 *
 * Модуль **browser-safe** (только типы): DTO читает UI (панель «Файлы»),
 * собирает ядро (агрегатор сессионных событий).
 */

/** Что происходило с файлом в сессии. */
export type SessionFileOp = 'mentioned' | 'read' | 'created' | 'changed' | 'deleted';

/** Запись агрегата по одному пути. */
export interface SessionFileEntry {
  /** Нормализованный путь относительно корня workspace (с `/`). */
  path: string;
  /** Наблюдавшиеся операции, отсортированы: mentioned, read, created, changed, deleted. */
  ops: SessionFileOp[];
  /** Число событий (упоминание/чтение/мутация). */
  count: number;
  /** ISO-время последнего события; `null` — время неизвестно. */
  lastAt: string | null;
  /** Кто был последним: пользователь (упоминание) или агент (тул). */
  actor: 'user' | 'agent' | null;
}

/** Ответ роута «файлы сессии». */
export interface SessionFilesResponse {
  files: SessionFileEntry[];
}
