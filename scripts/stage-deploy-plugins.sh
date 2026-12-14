#!/usr/bin/env bash
#
# stage-deploy-plugins.sh — подготовка deploy-плагинов для сборки образа.
#
# Что делает:
#   0. гейт `scripts/plugin-host-check.mjs` — ДО сборки бандла: диапазон `host` в
#      `synth.pack` обязан покрывать версию Synth из `packages/synth/package.json`;
#      не покрывает — отказ, бандл не собирается (fail-fast). Иначе в образ уехал
#      бы манифест, на котором инстанс отклоняет активацию с `plugin.host_mismatch`
#      (класс дефекта: релиз 0.14 поднял версию, верхняя граница осталась `<0.14.0`,
#      и плагин памяти молча отвалился на test);
#   1. собирает in-tree плагин (`pnpm --filter @itphx/synth-plugin-memory build`,
#      self-contained ESM-бандл: внешние только `@itphx/*` — контракт
#      `inline`-загрузчика, node_modules бандла установщик НЕ переносит);
#   2. раскладывает `synth.pack` + `dist/index.js` в
#      `docker/plugins/<name>/` — каталог, который `docker/Dockerfile.backend`
#      копирует в образ (`/opt/synth/plugins`, стадия build, без runtime RUN);
#   3. повторяет гейт `scripts/plugin-host-check.mjs` ПОСЛЕ раскладки: теперь он
#      видит и `docker/plugins/*/synth.pack`, то есть раскладка не может разъехаться
#      с версией дерева (в образ уехал бы устаревший манифест);
#   4. печатает итог и — если собран `packages/core/dist` — вердикт встроенного
#      сканера (ADR-090): `caution` означает, что на инстансе потребуется
#      подтверждение установки (`approve`, TTL 24 ч), `dangerous` — бандл не
#      встанет.
#
# Кто вызывает: `synth-deploy/scripts/build-and-publish.sh` перед сборкой образа
# backend (scope test, если образы не пропущены), вручную — из корня synth/.
#
# Идемпотентность: целевой каталог плагина очищается перед раскладкой, повторный
# запуск даёт тот же результат. Артефакты `docker/plugins/**` в git не попадают
# (.gitignore) и в репозиторий не коммитятся.
#
# Чего НЕ делает: не трогает версии (`packages/*/package.json`), не собирает
# образ, не пушит, не коммитит, не работает с секретами.
#
# Использование (из корня synth/):
#   scripts/stage-deploy-plugins.sh
#
# Требования: bash, pnpm, node.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || die "не удалось перейти в корень репозитория: $ROOT"
PLUGIN_DIR="$ROOT/packages/plugin-memory"
PLUGIN_NAME="synth-memory" # id плагина в synth.pack (ADR-160); npm-пакет — @itphx/synth-plugin-memory
OUT_DIR="$ROOT/docker/plugins"
DEST="$OUT_DIR/$PLUGIN_NAME"

die() { echo "ОШИБКА: $*" >&2; exit 1; }
info() { echo "$*"; }

[[ -d "$PLUGIN_DIR" ]] || die "каталог плагина не найден: $PLUGIN_DIR"
[[ -f "$PLUGIN_DIR/synth.pack" ]] || die "манифест не найден: $PLUGIN_DIR/synth.pack"

HOST_GATE="$ROOT/scripts/plugin-host-check.mjs"
[[ -f "$HOST_GATE" ]] || die "гейт не найден: $HOST_GATE (нужен для проверки диапазона host)"

# Гейт ДО сборки: диапазон host обязан покрывать версию Synth дерева. Fail-fast —
# собирать бандл, который инстанс отклонит с `plugin.host_mismatch`, бессмысленно.
# `--packages-only`: в `docker/plugins/` в этот момент лежит ПРОШЛАЯ раскладка (её и
# пересобираем), проверяется источник — `packages/*/synth.pack`.
info "── гейт host-диапазона (до сборки) ──"
node "$HOST_GATE" --packages-only || die "гейт plugin-host-check не прошёл: диапазон host в synth.pack не покрывает версию Synth (packages/synth/package.json) — поднимите диапазон в synth.pack, иначе активация на инстансе отклоняется с plugin.host_mismatch; бандл не собирается"

info "── сборка $PLUGIN_NAME ──"
pnpm --filter "@itphx/synth-plugin-memory" build

[[ -f "$PLUGIN_DIR/dist/index.js" ]] || die "бандл не собран: $PLUGIN_DIR/dist/index.js"

info "── раскладка в docker/plugins/$PLUGIN_NAME ──"
rm -rf "$DEST" # идемпотентность: прошлая раскладка удаляется целиком
# ADR-160: до переименования плагина раскладка лежала под старым id — убираем,
# иначе в образ уехали бы два плагина памяти (старый манифест с битыми именами тулов).
rm -rf "$OUT_DIR/synth-plugin-memory"

mkdir -p "$DEST/dist"
cp "$PLUGIN_DIR/synth.pack" "$DEST/synth.pack"
cp "$PLUGIN_DIR/dist/index.js" "$DEST/dist/index.js"

# Сверка манифеста и бандла — раскладка не должна разъезжаться с версией.
MANIFEST_NAME="$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DEST/synth.pack" | head -1)"
MANIFEST_VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DEST/synth.pack" | head -1)"
[[ "$MANIFEST_NAME" == "$PLUGIN_NAME" ]] ||
    die "имя в synth.pack («$MANIFEST_NAME») не совпадает с каталогом («$PLUGIN_NAME»)"

info "  synth.pack:  $MANIFEST_NAME@$MANIFEST_VERSION"
info "  dist/index.js: $(wc -c <"$DEST/dist/index.js" | tr -d ' ') байт"

# Повторный гейт ПОСЛЕ раскладки: он видит и `docker/plugins/*/synth.pack`, поэтому
# устаревший манифест в раскладке (или рассинхрон с версией дерева) не уедет в образ.
info "── гейт host-диапазона (после раскладки: docker/plugins) ──"
node "$HOST_GATE" || die "гейт plugin-host-check не прошёл после раскладки в docker/plugins: манифест в раскладке не покрывает версию Synth — в образ уедет плагин, который инстанс отклонит с plugin.host_mismatch"

# Вердикт встроенного сканера — предупреждение, не блокировка: `caution`
# штатно закрывается подтверждением (`approve`) на инстансе.
SCANNER="$ROOT/packages/core/dist/engine/plugins/scan/index.js"
if [[ -f "$SCANNER" ]]; then
    info "── скан бандла (встроенный сканер) ──"
    node --input-type=module -e "
import { scanPluginDirectory } from '${SCANNER}';
const r = await scanPluginDirectory('${DEST}');
console.log('  verdict:', r.verdict, '| findings:', r.findings.length);
for (const f of r.findings.slice(0, 10)) console.log('  -', f.severity, f.category, f.file + ':' + f.line);
" || die "скан бандла не выполнился"
else
    info "  (скан пропущен: $SCANNER не собран — pnpm --filter @itphx/synth-core build)"
fi

info ""
info "Готово: $DEST"
info "Дальше (образ соберётся с этим каталогом): docker build -f docker/Dockerfile.backend ."
