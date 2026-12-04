/**
 * Перепись шва авто-возобновления (ADR-149 × ADR-150 × ADR-155).
 *
 * Правило, которое держит этот файл: **«ход продолжен после рестарта» пишется
 * в одном месте** — `packages/core/src/sessions/restart-resume.ts`. В связку
 * входят три эффекта, и они обязаны жить вместе:
 *
 *  1. info-блок `restart_resumed` (роль INFO, `metadata.i18n`);
 *  2. метка `superseded_by_resume` на записи остановки (ADR-150: durable-факт
 *     остаётся, меняется только его статус);
 *  3. запуск продолжения хода — единственное, что зависит от контура.
 *
 * Почему перепись, а не «договорённость»: связка уже была скопирована в двух
 * boot-контурах (`packages/core/src/server/app/deps.ts` и
 * `packages/backend/src/app/deps.ts`), и внутри каждого — дважды (применение
 * плана восстановления + автоскан очередей с in-flight репликой): три копии на
 * контур. Копии расходились молча — пометку «остановка продолжена» добавили
 * только в одну из них. Теперь любая новая копия (новый контур, новый путь
 * восстановления) роняет этот тест.
 *
 * Стиль — как у `approval-ws.test.ts`: перепись снимается **по исходникам**
 * пакетов (эти пути не Hono-роуты, смонтированное приложение их не покажет).
 *
 * Третья проверка — про UI: правило «помеченная остановка не ошибка» читается
 * ровно в одном модуле (`packages/ui/src/lib/stopRecord.ts`), иначе плашка
 * «Продолжить» и лента снова начнут решать это по-разному.
 */
import { describe, it, expect } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень монорепозитория (по расположению этого файла). */
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

/** Все файлы пакета с указанными расширениями (без тестов). */
async function sourceFiles(pkg: string, extensions: string[] = ['.ts']): Promise<string[]> {
  const root = join(REPO_ROOT, 'packages', pkg, 'src');
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!extensions.some((ext) => entry.name.endsWith(ext))) continue;
      if (/\.test\.tsx?$/.test(entry.name)) continue;
      out.push(relative(REPO_ROOT, full).split(sep).join('/'));
    }
  };
  await walk(root);
  return out;
}

/** Файлы, в которых встречается шаблон (содержимое читается как текст). */
async function filesMatching(pkgs: string[], pattern: RegExp, extensions: string[] = ['.ts']): Promise<string[]> {
  const found: string[] = [];
  for (const pkg of pkgs) {
    for (const file of await sourceFiles(pkg, extensions)) {
      const content = await readFile(join(REPO_ROOT, file), 'utf-8');
      if (pattern.test(content)) found.push(file);
    }
  }
  return found.sort();
}

/** Шов авто-возобновления — единственный писатель связки. */
const SEAM_FILE = 'packages/core/src/sessions/restart-resume.ts';

/** Писатель durable-записи остановки (и её метки) — слой движка. */
const STOP_RECORD_WRITER = 'packages/core/src/engine/stop-record.ts';

/** Boot-контуры, которые обязаны звать шов, а не повторять его код. */
const BOOT_CONTOURS = [
  'packages/core/src/server/app/deps.ts',
  'packages/backend/src/app/deps.ts',
];

describe('ADR-149: перепись мест записи «ход продолжен после рестарта»', () => {
  it('маркер `restart_resumed` пишется только швом', async () => {
    // Литерал в кавычках: упоминания в комментариях (`` `restart_resumed` ``)
    // переписью не считаются — проверяется именно запись значения.
    const found = await filesMatching(['core', 'backend'], /['"]restart_resumed['"]/);
    expect(found).toEqual([SEAM_FILE]);
  });

  it('метку `superseded_by_resume` ставит только писатель стоп-записей', async () => {
    const found = await filesMatching(['core', 'backend'], /superseded_by_resume:\s*true/);
    expect(found).toEqual([STOP_RECORD_WRITER]);
  });

  it('`markLastStopRecordSuperseded` вызывается только швом', async () => {
    // Совпадение с `(`: определение (`export async function …(`) и вызов.
    const found = await filesMatching(['core', 'backend'], /markLastStopRecordSuperseded\s*\(/);
    expect(found).toEqual([SEAM_FILE, STOP_RECORD_WRITER].sort());
    // В писателе это определение, а не вызов: сам себя он не зовёт.
    const writer = await readFile(join(REPO_ROOT, STOP_RECORD_WRITER), 'utf-8');
    expect(writer).toMatch(/export async function markLastStopRecordSuperseded\(/);
  });

  it('оба boot-контура зовут шов', async () => {
    for (const file of BOOT_CONTOURS) {
      const content = await readFile(join(REPO_ROOT, file), 'utf-8');
      expect(content, file).toMatch(/resumeInterruptedTurn\s*\(/);
      // Копий эффектов в контуре нет: ни info-блока, ни пометки по месту.
      expect(content, file).not.toMatch(/['"]restart_resumed['"]/);
      expect(content, file).not.toMatch(/markLastStopRecordSuperseded\s*\(/);
      expect(content, file).not.toMatch(/superseded_by_resume:\s*true/);
    }
  });

  it('в применении boot-плана нет мёртвой опции «info-блок» (эффект ушёл в шов)', async () => {
    const apply = await readFile(
      join(REPO_ROOT, 'packages/core/src/sessions/recovery-boot-apply.ts'),
      'utf-8',
    );
    // Колбэк `addRestartResumedNotice` удалён вместе с копиями в контурах:
    // параметр, который никто не обязан реализовать, — приглашение к третьей
    // реализации шва.
    expect(apply).not.toMatch(/addRestartResumedNotice/);
    expect(apply).toMatch(/resumeInterruptedTurn\(\{/);
  });
});

describe('ADR-150: перепись чтения метки «остановка продолжена» в UI', () => {
  /** Модуль, где правило «помеченная остановка не ошибка» читается. */
  const UI_STOP_RECORD = 'packages/ui/src/lib/stopRecord.ts';

  it('`superseded_by_resume` сравнивается только в хелпере', async () => {
    // Именно сравнение (`=== true`) — объявления/комментарии не в счёт.
    const found = await filesMatching(['ui'], /superseded_by_resume\s*===\s*true/, ['.ts', '.tsx']);
    expect(found).toEqual([UI_STOP_RECORD]);
  });

  it('потребители правила зовут хелпер, а не повторяют проверку', async () => {
    for (const consumer of [
      'packages/ui/src/components/chat/ChatTab.tsx',
      'packages/ui/src/components/chat/ChatMessage.tsx',
    ]) {
      const content = await readFile(join(REPO_ROOT, consumer), 'utf-8');
      expect(content, consumer).toMatch(/from '@\/lib\/stopRecord'/);
      expect(content, consumer).toMatch(/isSupersededStopRecord/);
      expect(content, consumer).not.toMatch(/superseded_by_resume\s*===\s*true/);
    }
  });
});
