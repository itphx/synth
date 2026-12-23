#!/usr/bin/env node
/**
 * Синхронизирует one-liner установщики (install.sh / install.ps1) в репозиторий
 * лендинга `synth-landing` через Gitea API — чтобы synth.itphx.ru отдавал
 * актуальные скрипты по URL /install.sh и /install.ps1.
 *
 * Исходники — `scripts/install/` этого репозитория (канон). Лендинг — только
 * раздача: файлы здесь руками не правятся, обновляются исключительно этим
 * скриптом на релизе (шаг create-release в .gitverse/workflows/release.yaml).
 *
 * Механизм (Gitea contents API, https://git.itphx.ru/api/v1):
 *   GET  /repos/{owner}/{repo}/contents/{path}?ref=main  → sha (если файл есть)
 *   PUT  /repos/{owner}/{repo}/contents/{path}           → create (без sha)
 *                                                          / update (с sha)
 * Тело: {content: base64, message, branch, sha?}. Идемпотентно: повторный
 * запуск с тем же содержимым не создаёт дублей (Gitea отвечает 200/201).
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
 * Коды выхода: 0 — все файлы синхронизированы (или уже актуальны);
 * 1 — хотя бы один файл не синхронизирован (детали в stderr).
 */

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

async function getSha(path) {
  const url = `${API}/repos/${REPO}/contents/${path}?ref=${encodeURIComponent(BRANCH)}`;
  const res = await fetch(url, { headers: headers() });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GET ${path} → HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  return data.sha ?? null;
}

async function putFile(path, contentBase64, sha, message) {
  const url = `${API}/repos/${REPO}/contents/${path}`;
  const body = { content: contentBase64, message, branch: BRANCH };
  if (sha) body.sha = sha;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status !== 200 && res.status !== 201) {
    const text = await res.text().catch(() => '');
    throw new Error(`PUT ${path} → HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.status;
}

let failed = 0;
for (const file of FILES) {
  try {
    const raw = await readFile(join(ROOT, 'scripts', 'install', file));
    const contentBase64 = raw.toString('base64');
    const sha = await getSha(file);
    const message = VERSION
      ? `chore: sync installers from synth v${VERSION}`
      : 'chore: sync installers from synth';
    const code = await putFile(file, contentBase64, sha, message);
    console.log(`OK: ${file} → ${REPO}@${BRANCH} (HTTP ${code}, sha ${sha ? 'update' : 'create'})`);
  } catch (err) {
    failed++;
    console.error(`ОШИБКА: ${file}: ${err.message ?? err}`);
  }
}

if (failed > 0) {
  console.error(`Итог: ${failed} из ${FILES.length} файлов не синхронизировано.`);
  process.exit(1);
}
console.log('Итог: все установщики синхронизированы.');