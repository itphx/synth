#!/usr/bin/env node
/**
 * Синхронизирует one-liner установщики (install.sh / install.ps1) и контрольные
 * суммы SHA256SUMS в репозиторий лендинга `synth-landing` через Gitea API —
 * чтобы synth.itphx.ru отдавал актуальные скрипты по URL /install.sh,
 * /install.ps1 и /SHA256SUMS.
 *
 * Исходники — `scripts/install/` этого репозитория (канон). Лендинг — только
 * раздача: файлы здесь руками не правятся, обновляются исключительно этим
 * скриптом на релизе (шаг create-release в .gitverse/workflows/release.yaml).
 * SHA256SUMS генерируется здесь — в формате `sha256sum -c` (два пробела между
 * хешем и именем): `<sha256>  install.sh` и `<sha256>  install.ps1`.
 *
 * Механизм (Gitea contents API, https://git.itphx.ru/api/v1):
 *   GET  /repos/{owner}/{repo}/contents/{path}?ref=main  → sha + content (если файл есть)
 *   PUT  /repos/{owner}/{repo}/contents/{path}           → create (без sha)
 *                                                          / update (с sha)
 * Тело: {content: base64, message, branch, sha?}. Идемпотентно: если содержимое
 * уже совпадает (после декодирования base64 и нормализации переводов строк),
 * PUT не выполняется — файл считается актуальным.
 *
 * После PUT (и для уже актуальных файлов тоже) выполняется проверка
 * скачиванием (GET): sha256 опубликованного файла должен совпасть с sha256
 * локального. Расхождение печатается аннотацией `::warning::…` и даёт
 * ненулевой код выхода.
 *
 * Сеть: таймаут 30 с на запрос (AbortSignal.timeout), до 3 попыток с паузой
 * 1с/2с/4с для GET и PUT (повторяются сетевые ошибки, таймауты, HTTP 429/5xx).
 * Токен передаётся только заголовком Authorization и никогда не печатается.
 *
 * Использование в CI (release.yaml, джоба create-release):
 *   GITEA_TOKEN=<GT_TOKEN> node scripts/ci-sync-installers.mjs
 *
 * Переменные окружения:
 *   GITEA_TOKEN  (обязательно) токен Gitea (логин itphx), право на запись в
 *                synth-landing
 *   GITEA_API    (default https://git.itphx.ru/api/v1) базовый URL API
 *   LANDING_REPO (default itphx/synth-landing) репозиторий назначения
 *   LANDING_BRANCH (default main) ветка назначения
 *   VERSION      (optional) версия релиза — попадает в сообщение коммита
 *
 * Коды выхода: 0 — все файлы синхронизированы (или уже актуальны) и
 * подтверждены скачиванием; 1 — хотя бы один файл не синхронизирован или
 * sha256 после синхронизации не подтверждён (детали в stderr).
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const API = (process.env.GITEA_API || 'https://git.itphx.ru/api/v1').replace(/\/+$/, '');
const TOKEN = process.env.GITEA_TOKEN;
const REPO = process.env.LANDING_REPO || 'itphx/synth-landing';
const BRANCH = process.env.LANDING_BRANCH || 'main';
const VERSION = process.env.VERSION || '';

const FILES = ['install.sh', 'install.ps1'];
const SUMS_FILE = 'SHA256SUMS';

const FETCH_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1000, 2000, 4000];

if (!TOKEN) {
  console.error('ОШИБКА: не задан GITEA_TOKEN.');
  process.exit(1);
}

function headers() {
  return {
    Authorization: `token ${TOKEN}`,
    Accept: 'application/json',
    'User-Agent': 'synth-ci-sync-installers',
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// fetch с таймаутом и ретраями: сетевые ошибки/таймауты и HTTP 429/5xx
// повторяются до MAX_ATTEMPTS попыток с паузами 1с/2с/4с.
async function fetchWithRetry(url, init, label) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 429 || res.status >= 500) {
        const body = await res.text().catch(() => '');
        throw new Error(`${label} → HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < MAX_ATTEMPTS) {
        const delay = RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
        console.error(
          `Повтор ${attempt}/${MAX_ATTEMPTS - 1} для ${label} через ${delay} мс: ${err.message ?? err}`,
        );
        await sleep(delay);
      }
    }
  }
  throw lastError;
}

// GET файла: { sha, content } или null (404). content — декодированный текст
// (или null, если API его не вернул). Массив в ответе означает каталог — ошибка.
async function getFileInfo(path) {
  const url = `${API}/repos/${REPO}/contents/${path}?ref=${encodeURIComponent(BRANCH)}`;
  const res = await fetchWithRetry(url, { headers: headers() }, `GET ${path}`);
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GET ${path} → HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  if (Array.isArray(data)) {
    throw new Error(`GET ${path}: путь указывает на каталог (API вернул массив), ожидался файл`);
  }
  if (!data || typeof data !== 'object') {
    throw new Error(`GET ${path}: неожиданный ответ API`);
  }
  let content = null;
  let bytes = null;
  if (typeof data.content === 'string') {
    if (data.encoding === 'base64' || data.encoding === undefined) {
      bytes = Buffer.from(data.content, 'base64');
      content = bytes.toString('utf8');
    } else {
      bytes = Buffer.from(data.content, 'utf8');
      content = data.content;
    }
  }
  return { sha: data.sha ?? null, content, bytes };
}

function normalizeContent(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function putFile(path, contentBase64, sha, message) {
  const url = `${API}/repos/${REPO}/contents/${path}`;
  const body = { content: contentBase64, message, branch: BRANCH };
  if (sha) body.sha = sha;
  const res = await fetchWithRetry(
    url,
    {
      method: 'PUT',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    `PUT ${path}`,
  );
  if (res.status !== 200 && res.status !== 201) {
    const text = await res.text().catch(() => '');
    throw new Error(`PUT ${path} → HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.status;
}

// Собираем локальные файлы и генерируем SHA256SUMS (sha256sum -c совместимо).
const entries = [];
for (const file of FILES) {
  const raw = await readFile(join(ROOT, 'scripts', 'install', file));
  entries.push({
    name: file,
    raw,
    text: raw.toString('utf8'),
    hash: sha256Hex(raw),
  });
}
const sumsText = `${entries.map((e) => `${e.hash}  ${e.name}`).join('\n')}\n`;
const sumsRaw = Buffer.from(sumsText, 'utf8');
entries.push({
  name: SUMS_FILE,
  raw: sumsRaw,
  text: sumsText,
  hash: sha256Hex(sumsRaw),
});

const failedFiles = new Set();
const commitMessage = VERSION
  ? `chore: sync installers from synth v${VERSION}`
  : 'chore: sync installers from synth';

for (const entry of entries) {
  const { name, text, raw, hash } = entry;
  try {
    const info = await getFileInfo(name);
    if (info && info.content !== null && normalizeContent(info.content) === normalizeContent(text)) {
      console.log(`Актуально: ${name} → ${REPO}@${BRANCH} (без изменений)`);
      continue;
    }
    const sha = info?.sha ?? null;
    const code = await putFile(name, raw.toString('base64'), sha, commitMessage);
    console.log(
      `OK: ${name} → ${REPO}@${BRANCH} (HTTP ${code}, sha ${sha ? 'update' : 'create'}, sha256 ${hash})`,
    );
  } catch (err) {
    failedFiles.add(name);
    console.error(`ОШИБКА: ${name}: ${err.message ?? err}`);
  }
}

// Подтверждение скачиванием (GET): sha256 опубликованного файла == локальному.
for (const entry of entries) {
  const { name, hash } = entry;
  try {
    const info = await getFileInfo(name);
    if (!info || info.bytes === null) {
      failedFiles.add(name);
      console.error(`::warning::${name}: не найден в ${REPO}@${BRANCH} при проверке скачиванием`);
      continue;
    }
    const remoteHash = sha256Hex(info.bytes);
    if (remoteHash !== hash) {
      failedFiles.add(name);
      console.error(
        `::warning::${name}: sha256 после синхронизации не совпал (ожидалось ${hash}, получено ${remoteHash}) — ${REPO}@${BRANCH}`,
      );
    } else {
      console.log(`Проверено: ${name} sha256=${remoteHash}`);
    }
  } catch (err) {
    failedFiles.add(name);
    console.error(`::warning::${name}: проверка скачиванием не удалась: ${err.message ?? err}`);
  }
}

if (failedFiles.size > 0) {
  console.error(
    `Итог: ${failedFiles.size} из ${entries.length} файлов не синхронизировано или не подтверждено.`,
  );
  process.exit(1);
}
console.log('Итог: все установщики и SHA256SUMS синхронизированы и подтверждены.');