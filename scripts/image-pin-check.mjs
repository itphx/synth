#!/usr/bin/env node
/**
 * scripts/image-pin-check.mjs — обязательные digest-пины базовых образов в `docker/Dockerfile*`.
 *
 * Зачем: `FROM node:22-alpine` — изменяемая ссылка: тот же тег завтра может означать другие
 * байты, и сборка перестаёт быть воспроизводимой (а в закрытом контуре — ещё и неожиданно
 * тянет новое). Внутренний аудит (`AUDIT-SYNTH-0134.md`, S5/F18) требует закрепить базовые
 * образы digest'ом и следить, чтобы пины не откатились обратно на «плавающий» тег. Этот гейт —
 * машинная защита от откатa: пока в `docker/Dockerfile*` есть внешний `FROM` без `@sha256:`,
 * он красный.
 *
 * Что проверяется: каждая инструкция `FROM` в файлах `docker/Dockerfile*`:
 *   * `FROM <ранее объявленный stage> [AS <name>]` (например `FROM core AS dev`, где
 *     `core` объявлен выше) — это не внешний образ, проверка пропускается;
 *   * `FROM scratch` — специальный пустой образ, digest у него не бывает, пропускается;
 *   * всё остальное — внешняя ссылка, обязана нести `@sha256:<64 hex>`.
 * Ссылка через переменную (`FROM ${BASE_IMAGE}`) тоже считается нарушением: digest статически
 * не проверить, значит и гарантии воспроизводимости нет.
 *
 * Кто вызывает: CI — `.gitverse/workflows/ci.yaml`, джоба «Линтинг + Typecheck»;
 * локально — `pnpm images:pin`.
 *
 * Использование:
 *   node scripts/image-pin-check.mjs
 *   node scripts/image-pin-check.mjs --help
 *   pnpm images:pin
 *
 * Коды возврата: 0 — все внешние `FROM` запинены digest'ом, 1 — есть незапиненные ссылки
 * (печатается список «файл:строка» и как получить digest), 2 — ошибка запуска
 * (нет каталога `docker/` или в нём нет ни одного `Dockerfile*`).
 *
 * Зависимостей нет: только `node:*` (инвариант 12). Контекст решения — ADR-137
 * (изоляция исполнителя), сборка образов — docs/PUBLISHING.md.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Корень репозитория — от расположения скрипта (`scripts/..`), а не от cwd.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOCKER_DIR = resolve(ROOT, 'docker');
/** Digest-пин: `@sha256:` и 64 hex-символа (полный digest манифеста). */
const DIGEST = /@sha256:[0-9a-f]{64}\b/i;
/** Специальный «пустой» базовый образ: digest'а не имеет по определению. */
const SCRATCH = 'scratch';
/** Имя stage в Dockerfile. */
const STAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`image-pin — digest-пины базовых образов в docker/Dockerfile*

Использование:
  node scripts/image-pin-check.mjs

Проверяет каждый FROM в файлах docker/Dockerfile*:
  * ссылка на ранее объявленный stage (FROM <stage> [AS <name>]) — пропускается;
  * FROM scratch — пропускается (digest'а не имеет);
  * внешняя ссылка обязана нести @sha256:<64 hex>.

Коды возврата: 0 — все внешние FROM запинены; 1 — есть незапиненные ссылки;
2 — нет каталога docker/ или в нём нет ни одного Dockerfile*.`);
  process.exit(0);
}

/**
 * Логические инструкции Dockerfile: склеивает переносы строк (`\` в конце), отбрасывает
 * комментарии и пустые строки. Возвращает `{ line, text }`, где `line` — номер строки
 * начала инструкции в файле (1-based) для сообщений «файл:строка».
 */
function instructions(text) {
  const out = [];
  const rawLines = text.split(/\r?\n/);
  let buffer = null;
  let startLine = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (buffer === null) {
      buffer = trimmed;
      startLine = i + 1;
    } else {
      buffer += ` ${trimmed}`;
    }

    if (buffer.endsWith('\\')) {
      buffer = buffer.slice(0, -1).trimEnd();
      continue;
    }
    out.push({ line: startLine, text: buffer.replace(/\s+/g, ' ') });
    buffer = null;
  }
  if (buffer !== null) out.push({ line: startLine, text: buffer.replace(/\s+/g, ' ') });
  return out;
}

/**
 * Разбор инструкции FROM: `FROM [--flag[=value] …] <image> [AS <stage>]`.
 * `image` — ссылка как написана (может содержать `${...}`), `stage` — имя stage или `null`.
 */
function parseFrom(text) {
  const tokens = text.split(' ').slice(1);
  const imageTokens = [];
  let stage = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.startsWith('--')) continue; // --platform=…, --link и прочие флаги
    if (/^as$/i.test(token) && i + 1 < tokens.length) {
      stage = tokens[i + 1];
      break;
    }
    imageTokens.push(token);
  }
  return { image: imageTokens.join(' '), stage };
}

/** Файлы `docker/Dockerfile*` (обычные файлы, без рекурсии). */
function dockerfiles() {
  return readdirSync(DOCKER_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith('Dockerfile'))
    .map((entry) => entry.name)
    .sort();
}

let files;
try {
  if (!statSync(DOCKER_DIR).isDirectory()) throw new Error('не каталог');
  files = dockerfiles();
} catch (err) {
  console.error(`ОШИБКА: не удалось прочитать каталог docker/: ${err.message}`);
  console.error(`Ожидался каталог с файлами Dockerfile*: ${DOCKER_DIR}`);
  process.exit(2);
}

if (files.length === 0) {
  console.error('ОШИБКА: в каталоге docker/ нет ни одного файла Dockerfile*.');
  console.error('Проверять нечего — это ошибка конфигурации гейта, а не «чисто».');
  process.exit(2);
}

console.log('=== Проверка digest-пинов базовых образов (scripts/image-pin-check.mjs) ===');

const violations = [];
let checkedFrom = 0;
let pinned = 0;
let stageRefs = 0;

for (const name of files) {
  const rel = `docker/${name}`;
  let text;
  try {
    text = readFileSync(resolve(DOCKER_DIR, name), 'utf8');
  } catch (err) {
    console.error(`ОШИБКА: не удалось прочитать ${rel}: ${err.message}`);
    process.exit(2);
  }

  // Stage объявляется по ходу файла: ссылаться можно только на уже объявленный
  // (`FROM core AS dev` после `… AS core`), поэтому набор заполняется по порядку.
  const declaredStages = new Set();
  let fileFrom = 0;

  for (const { line, text: instruction } of instructions(text)) {
    if (!/^from\s/i.test(instruction)) continue;
    const { image, stage } = parseFrom(instruction);
    fileFrom += 1;
    checkedFrom += 1;

    if (stage && STAGE_NAME.test(stage)) declaredStages.add(stage.toLowerCase());

    if (!image) {
      violations.push({
        rel,
        line,
        image: instruction,
        reason: 'не удалось разобрать ссылку на образ',
      });
      continue;
    }

    if (declaredStages.has(image.toLowerCase())) {
      // Ссылка на ранее объявленный stage (в т.ч. `FROM core AS dev`).
      stageRefs += 1;
      continue;
    }

    if (image.toLowerCase() === SCRATCH) continue;

    if (image.includes('$')) {
      violations.push({
        rel,
        line,
        image,
        reason:
          'ссылка через переменную: digest статически не проверить — закрепите образ явно с @sha256:',
      });
      continue;
    }

    if (DIGEST.test(image)) {
      pinned += 1;
      continue;
    }

    violations.push({ rel, line, image, reason: 'нет digest-пина @sha256:' });
  }

  console.log(`  ${rel}: инструкций FROM — ${fileFrom}`);
}

if (violations.length) {
  console.error(`\nОШИБКА: внешних FROM без digest-пина — ${violations.length}:`);
  for (const v of violations) {
    console.error(`  ✗ ${v.rel}:${v.line} — ${v.image} (${v.reason})`);
  }
  console.error('\nКак получить digest:');
  console.error('  docker manifest inspect <image> | grep -m1 digest    # или');
  console.error("  docker buildx imagetools inspect <image> --format '{{json .Manifest.Digest}}'");
  console.error('Закрепляется в FROM:');
  console.error('  FROM <image>@sha256:<digest>');
  console.error(
    'Причина: тег образа — изменяемая ссылка; digest делает сборку и закрытый контур воспроизводимыми (S5/F18).',
  );
  console.error(
    `Итого: внешних FROM — ${checkedFrom - stageRefs}, запинено — ${pinned}, ` +
      `без пина — ${violations.length}.`,
  );
  process.exit(1);
}

console.log(
  `image-pin OK: внешних образов ${pinned}, все с digest; ссылок на stage — ${stageRefs}.`,
);
process.exit(0);
