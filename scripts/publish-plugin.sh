#!/usr/bin/env bash
#
# publish-plugin.sh — публикация ТОЛЬКО плагина памяти (`@itphx/synth-plugin-memory`).
#
# Плагин получает независимую semver-версию (ADR-160) и публикуется отдельно от
# 8 пакетов Synth: версия берётся из packages/plugin-memory/package.json.
#
# Идемпотентность: если версия уже видна в реестре (`pnpm view <name>@<ver> version`),
# публикация пропускается (exit 0); `--force` — не пропускать (публиковать как есть).
#
# Токен: если в окружении задан GITEA_NPM_TOKEN / GITEA_TOKEN / GV_GITEA_TOKEN,
# собирается временный npmrc (`@itphx:registry=…` + `_authToken` для реестра) и
# выставляется NPM_CONFIG_USERCONFIG; если env-токена нет — используется уже
# настроенный npm config (как в CI после `npm config set`). В `--dry-run` токен
# не нужен.
#
# Использование:
#   scripts/publish-plugin.sh [registry-url] [--tag <t>] [--dry-run] [--force] [--no-verify]
#
# Реестр по умолчанию: https://git.itphx.ru/api/packages/itphx/npm/
#
# Шаги:
#   1. проверка идемпотентности (`pnpm view`);
#   2. сборка: pnpm --filter @itphx/synth-plugin-memory build (fail-fast);
#   3. публикация: (cd packages/plugin-memory && pnpm publish --access public
#      --no-git-checks --registry "$REGISTRY" [--tag "$TAG"]);
#   4. проверка видимости версии в реестре (до ~2 мин, короткие ретраи;
#      отключается `--no-verify`).
#
# Требования: bash, node, pnpm. Сети нет только в --dry-run.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

DEFAULT_REGISTRY="https://git.itphx.ru/api/packages/itphx/npm/"
PKG_NAME="@itphx/synth-plugin-memory"
PKG_DIR="packages/plugin-memory"
PKG_JSON="$ROOT/$PKG_DIR/package.json"
VERIFY_TIMEOUT=120   # общий бюджет проверки видимости, с (~2 мин)
VERIFY_DELAY=5       # шаг опроса, с
VIEW_TIMEOUT=30      # таймаут одного запроса к реестру, с

die() { echo "ОШИБКА: $*" >&2; exit 1; }

usage() {
    cat <<'EOF'
publish-plugin.sh — публикация плагина памяти @itphx/synth-plugin-memory

Использование:
  scripts/publish-plugin.sh [registry-url] [--tag <t>] [--dry-run] [--force] [--no-verify]

Аргументы/флаги:
  registry-url    npm-реестр (по умолчанию https://git.itphx.ru/api/packages/itphx/npm/)
  --tag <t>       dist-tag публикации (например beta); по умолчанию — latest (ставит npm)
  --dry-run       показать план без сборки и публикации (токен не нужен)
  --force         не пропускать публикацию, даже если версия уже есть в реестре
  --no-verify     не проверять видимость версии в реестре после публикации
  -h, --help      эта справка

Версия берётся из packages/plugin-memory/package.json (независимая semver-версия).
Токен: GITEA_NPM_TOKEN / GITEA_TOKEN / GV_GITEA_TOKEN — собирается временный npmrc;
без env-токена используется уже настроенный npm config.
EOF
}

DRY_RUN=0
FORCE=0
NO_VERIFY=0
TAG=""
REGISTRY=""
POSITIONAL=()

while [ "$#" -gt 0 ]; do
    case "$1" in
        --tag)
            [ "$#" -ge 2 ] || die "--tag требует значение (например, --tag beta)"
            TAG="$2"; shift 2 ;;
        --tag=*)
            TAG="${1#*=}"; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        --force) FORCE=1; shift ;;
        --no-verify) NO_VERIFY=1; shift ;;
        -h|--help) usage; exit 0 ;;
        --*)
            die "неизвестный аргумент: $1 (см. --help)" ;;
        *)
            POSITIONAL+=("$1"); shift ;;
    esac
done

if [ -n "$TAG" ] && [ -z "${TAG// }" ]; then
    die "--tag требует непустое значение"
fi

if [ "${#POSITIONAL[@]}" -gt 1 ]; then
    die "слишком много позиционных аргументов: ${POSITIONAL[*]}"
fi

REGISTRY="${POSITIONAL[0]:-$DEFAULT_REGISTRY}"
[ -n "$REGISTRY" ] || die "реестр не задан"

# Нормализация: валидный http(s)-URL и ровно один завершающий слэш.
case "$REGISTRY" in
    http://*|https://*) ;;
    *) die "реестр должен начинаться с http:// или https:// (получено: $REGISTRY)" ;;
esac
REGISTRY_BASE="${REGISTRY%/}"
[ -n "$REGISTRY_BASE" ] || die "некорректный реестр: $REGISTRY"
if ! printf '%s' "$REGISTRY_BASE" | grep -Eq '^https?://[^/]+'; then
    die "некорректный реестр (нет хоста): $REGISTRY"
fi
REGISTRY="${REGISTRY_BASE}/"
REGISTRY_NOPROTO="${REGISTRY_BASE#http://}"
REGISTRY_NOPROTO="${REGISTRY_NOPROTO#https://}"
REGISTRY_NOPROTO="${REGISTRY_NOPROTO%/}/"

command -v node >/dev/null 2>&1 || die "Node.js не найден в PATH"
command -v pnpm >/dev/null 2>&1 || die "pnpm не найден в PATH"

[ -f "$PKG_JSON" ] || die "не найден $PKG_JSON"
VERSION="$(node -e '
    const pkg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (typeof pkg.version !== "string" || !pkg.version.trim()) {
        console.error("нет поля version");
        process.exit(1);
    }
    process.stdout.write(pkg.version.trim());
' "$PKG_JSON")" || die "не удалось прочитать version из $PKG_JSON"

# Обёртка над pnpm view с таймаутом (если доступна команда timeout).
view_registry() {
    if command -v timeout >/dev/null 2>&1; then
        timeout "$VIEW_TIMEOUT" pnpm view "$@" --registry "$REGISTRY"
    else
        pnpm view "$@" --registry "$REGISTRY"
    fi
}

echo "━━━ publish-plugin ━━━"
echo "  Пакет:    $PKG_NAME"
echo "  Версия:   $VERSION"
echo "  Реестр:   $REGISTRY"
[ -n "$TAG" ] && echo "  Тег:      $TAG (dist-tag)"
[ "$DRY_RUN" = "1" ] && echo "  Режим:    dry-run (только план)"
[ "$FORCE" = "1" ] && echo "  Режим:    --force (идемпотентность не проверяется)"
[ "$NO_VERIFY" = "1" ] && echo "  Режим:    --no-verify (без проверки видимости)"
echo ""

if [ "$DRY_RUN" = "1" ]; then
    echo "План (ничего не выполняется):"
    echo "  1. проверка идемпотентности: pnpm view \"$PKG_NAME@$VERSION\" version --registry \"$REGISTRY\""
    echo "     (если версия уже опубликована — пропуск с exit 0; --force отключает проверку)"
    echo "  2. сборка: pnpm --filter $PKG_NAME build"
    echo "  3. публикация: (cd $PKG_DIR && pnpm publish --access public --no-git-checks --registry \"$REGISTRY\"${TAG:+ --tag \"$TAG\"})"
    if [ "$NO_VERIFY" = "1" ]; then
        echo "  4. проверка видимости: пропущена (--no-verify)"
    else
        echo "  4. проверка видимости: pnpm view \"$PKG_NAME@$VERSION\" version --registry \"$REGISTRY\" (до ~${VERIFY_TIMEOUT} с)"
    fi
    echo ""
    echo "━━━ dry-run завершён: публикации не было ━━━"
    exit 0
fi

# ─── Токен и временный npmrc ──────────────────────────────────────────────────
# Настраивается ДО проверки идемпотентности: `pnpm view` приватного пакета тоже
# требует авторизации.
ENV_TOKEN="${GITEA_NPM_TOKEN:-${GITEA_TOKEN:-${GV_GITEA_TOKEN:-}}}"
TMP_DIR=""
cleanup() {
    local rc=$?
    [ -n "$TMP_DIR" ] && rm -rf "$TMP_DIR"
    return "$rc"
}
trap cleanup EXIT INT TERM

if [ -n "$ENV_TOKEN" ]; then
    mkdir -p "$ROOT/tmp"
    TMP_DIR="$(mktemp -d "$ROOT/tmp/publish-plugin.XXXXXX")"
    NPMRC="$TMP_DIR/npmrc"
    (
        umask 077
        {
            printf '@itphx:registry=%s\n' "$REGISTRY"
            printf '//%s:_authToken=${GITEA_NPM_TOKEN}\n' "$REGISTRY_NOPROTO"
        } > "$NPMRC"
    )
    chmod 600 "$NPMRC"
    export NPM_CONFIG_USERCONFIG="$NPMRC"
    export npm_config_userconfig="$NPMRC"
    export GITEA_NPM_TOKEN="$ENV_TOKEN"
    unset ENV_TOKEN
    echo "🔑 Токен принят из окружения (не выводится); npmrc: ${NPMRC#"$ROOT"/}"
else
    echo "🔑 Env-токен не задан — используется настроенный npm config"
fi

# ─── Идемпотентность ──────────────────────────────────────────────────────────
if [ "$FORCE" = "0" ]; then
    if view_registry "$PKG_NAME@$VERSION" version >/dev/null 2>&1; then
        echo "✓ $PKG_NAME@$VERSION уже опубликован — пропускаем"
        exit 0
    fi
fi

# ─── Сборка (fail-fast) ───────────────────────────────────────────────────────
echo "🏗  Сборка $PKG_NAME ..."
pnpm --filter "$PKG_NAME" build || die "сборка $PKG_NAME не удалась"
[ -f "$ROOT/$PKG_DIR/dist/index.js" ] || die "после сборки нет $PKG_DIR/dist/index.js"
echo "  ✓ собран $PKG_DIR/dist/index.js"
echo ""

# ─── Публикация ───────────────────────────────────────────────────────────────
echo "📦 Публикация $PKG_NAME@$VERSION → $REGISTRY${TAG:+ (tag: $TAG)}"
PUBLISH_ARGS=(--access public --no-git-checks --registry "$REGISTRY")
if [ -n "$TAG" ]; then
    PUBLISH_ARGS+=(--tag "$TAG")
fi
(cd "$ROOT/$PKG_DIR" && pnpm publish "${PUBLISH_ARGS[@]}") || die "публикация $PKG_NAME@$VERSION не удалась"
echo ""

# ─── Проверка видимости ───────────────────────────────────────────────────────
if [ "$NO_VERIFY" = "1" ]; then
    echo "Проверка видимости пропущена (--no-verify)."
    exit 0
fi

echo "Проверка версии $VERSION в $REGISTRY (до ~${VERIFY_TIMEOUT} с, шаг ${VERIFY_DELAY} с)..."
DEADLINE=$(( $(date +%s) + VERIFY_TIMEOUT ))
attempt=0
while :; do
    attempt=$((attempt + 1))
    GOT="$(view_registry "$PKG_NAME@$VERSION" version 2>/dev/null || true)"
    GOT="$(printf '%s' "$GOT" | tr -d '[:space:]')"
    if [ "$GOT" = "$VERSION" ]; then
        echo "  ✓ $PKG_NAME@$VERSION подтверждён в реестре"
        exit 0
    fi
    REMAINING=$(( DEADLINE - $(date +%s) ))
    if [ "$REMAINING" -le 0 ]; then
        break
    fi
    [ "$REMAINING" -gt "$VERIFY_DELAY" ] && REMAINING="$VERIFY_DELAY"
    echo "  попытка $attempt: версия ещё не видна (получено: '${GOT:-<нет>}') — пауза ${REMAINING}с"
    sleep "$REMAINING"
done

die "версия $PKG_NAME@$VERSION не подтверждена в $REGISTRY за ${VERIFY_TIMEOUT} с — проверьте лог публикации и права токена"
