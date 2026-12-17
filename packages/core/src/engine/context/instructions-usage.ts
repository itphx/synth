/**
 * Реестр **фактически использованных** проектных инструкций по сессиям.
 *
 * Зачем: таблица «Статистика → Проектные инструкции» живёт на событиях
 * `context.instructions_loaded`, но события не воспроизводятся после
 * перезагрузки страницы — стор пуст до следующего хода. Реестр держит
 * последний снимок в памяти процесса, и `GET /api/v2/context/instructions/used`
 * отдаёт его сразу (без скана каталога: скан не знает, что выбрал движок).
 *
 * Состояние — per-session, живёт до рестарта процесса (после рестарта
 * заполнится первым ходом). Запись — там же, где публикуется событие
 * (`process-setup` — merged-цепочка, `tool-loop-result` — lazy-подкаталоги).
 */

/** Файл в снимке использования (совпадает с payload события). */
export interface UsedInstructionFile {
  path: string;
  chars: number;
  truncated: boolean;
  scanned: boolean;
  blocked: boolean;
}

/** Снимок использования инструкций сессии. */
export interface InstructionsUsageSnapshot {
  /** Файлы: merged-цепочка + lazy-подкаталоги (мёрж по пути, последняя запись побеждает). */
  files: UsedInstructionFile[];
  /** Суммарный объём после обрезки (символы). */
  totalChars: number;
  /** Суммарный объём до обрезки (символы). */
  totalRawChars: number;
  /** Жёсткий лимит `totalMaxChars` сработал. */
  totalLimited: boolean;
  /** Момент последней записи (ISO). */
  updatedAt: string;
}

/** Что записывает движок (payload события `context.instructions_loaded`). */
export interface InstructionsUsageRecord {
  files: readonly UsedInstructionFile[];
  totalChars?: number;
  totalRawChars?: number;
  totalLimited?: boolean;
}

/** Реестр снимков использования (один экземпляр на процесс). */
export class InstructionsUsageRegistry {
  private readonly _bySession = new Map<string, InstructionsUsageSnapshot>();

  /**
   * Записать снимок: файлы мёржатся по пути (последняя запись побеждает —
   * файл мог быть загружен в начале хода и перезагружен лениво), суммарные
   * поля берутся из последней записи (их считает движок).
   */
  record(sessionId: string, record: InstructionsUsageRecord): void {
    if (!sessionId) return;
    const previous = this._bySession.get(sessionId);
    const merged = new Map<string, UsedInstructionFile>();
    for (const file of previous?.files ?? []) merged.set(file.path, file);
    for (const file of record.files) {
      if (file?.path) merged.set(file.path, file);
    }
    this._bySession.set(sessionId, {
      files: [...merged.values()],
      totalChars: record.totalChars ?? previous?.totalChars ?? 0,
      totalRawChars: record.totalRawChars ?? previous?.totalRawChars ?? 0,
      totalLimited: record.totalLimited ?? previous?.totalLimited ?? false,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Снимок сессии (`null` — движок ещё не писал в этой сессии). */
  get(sessionId: string): InstructionsUsageSnapshot | null {
    return this._bySession.get(sessionId) ?? null;
  }

  /** Сброс состояния сессии (удаление/завершение). */
  clear(sessionId: string): void {
    this._bySession.delete(sessionId);
  }
}
