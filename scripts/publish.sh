#!/usr/bin/env bash
#
# publish.sh — публикация всех 8 npm-пакетов Synth и плагина памяти в реестры
#
# 1. Выполняет сборку (build.sh) если не собрано
# 2. Проверяет авторизацию в npm
# 3. Публикует пакеты в строгом порядке зависимостей:
#    shared → core → executor → storage-postgres → ui → backend → sdk → synth
#    затем — плагин памяти @itphx/synth-plugin-memory по его собственной
#    независимой semver-версии (ADR-160)
#
# Использование:
#   ./publish.sh                          — сборка + публикация (оба реестра)
#   ./publish.sh --dry-run                — проверка без реальной публикации
#   ./publish.sh --no-build               — публикация без пересборки
#   ./publish.sh --registry=npmjs         — только npmjs.org
#   ./publish.sh --registry=gitverse      — только GitVerse Package Registry
#   ./publish.sh --registry=both          — оба реестра (по умолчанию)
#   ./publish.sh --docker                 — также опубликовать Docker-образ (только версионный тег, без latest)
#   ./publish.sh --docker-tag=<tag>       — тег Docker-образа (по умолчанию — версия пакета)
#
# Переменные окружения:
#   NPM_TOKEN                       — токен для npmjs.org
#   NPM_REGISTRY                    — URL npm-реестра (по умолчанию: https://registry.npmjs.org)
#   GV_TOKEN                        — токен для GitVerse (npm registry, API релизов)
#   GITEA_TOKEN                     — токен Gitea для docker push (локально; в CI — секрет GT_TOKEN)
#   DOCKER_REGISTRY                 — реестр образов (по умолчанию: git.itphx.ru)

set -o pipefail

die() { echo "ОШИБКА: $*" >&2; exit 1; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SYNTH="$ROOT"

NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
GITVERSE_NPM_REGISTRY="${GITVERSE_NPM_REGISTRY:-https://gitverse.ru/api/packages/itphx/npm/}"
# Реестр образов — публичный Gitea; прежнее имя переменной принимается для совместимости.
DOCKER_REGISTRY="${DOCKER_REGISTRY:-${GITVERSE_DOCKER_REGISTRY:-git.itphx.ru}}"

DRY_RUN=false
NO_BUILD=false
REGISTRY="both"
PUBLISH_DOCKER=false
DOCKER_TAG=""

for arg in "$@"; do
    case "$arg" in
        --dry-run) DRY_RUN=true ;;
        --no-build) NO_BUILD=true ;;
        --registry=*)
            REGISTRY="${arg#*=}"
            ;;
        --docker) PUBLISH_DOCKER=true ;;
        --docker-tag=*)
            PUBLISH_DOCKER=true
            DOCKER_TAG="${arg#*=}"
            ;;
    esac
done

# Порядок публикации строго по иерархии зависимостей:
# shared ← core ← backend, ui ← shared, sdk ← shared, storage-postgres ← core (peer),
# executor ← core (peer) + shared, synth ← core+ui+shared
PACKAGES=(shared core executor storage-postgres ui backend sdk synth)
# Плагин памяти — независимая semver-версия (ADR-160), не входит в PACKAGES.
PLUGIN_DIR="plugin-memory"

# Имя npm-пакета по каталогу
pkg_name() {
    node -e "console.log(require('$SYNTH/packages/$1/package.json').name)"
}

PKG_VERSION=$(node -e "console.log(require('$SYNTH/packages/synth/package.json').version)")
PLUGIN_VERSION=$(node -e "console.log(require('$SYNTH/packages/$PLUGIN_DIR/package.json').version)")

echo "━━━ Synth: публикация ━━━"
echo ""
echo "  Версия: $PKG_VERSION"
echo "  Реестр: $REGISTRY"
echo "  Пакеты (порядок публикации):"
for p in "${PACKAGES[@]}"; do
    echo "    $(pkg_name "$p")"
done
echo "  Плагин памяти (независимая версия): $(pkg_name "$PLUGIN_DIR")@$PLUGIN_VERSION"
echo ""

# Шаг 1: Сборка
if $NO_BUILD; then
    echo "[1/4] Пропуск сборки (--no-build)"
else
    echo "[1/4] Сборка..."
    bash "$ROOT/scripts/build.sh" || die "Сборка не удалась"
fi
echo ""

# Шаг 2: Проверка авторизации (однократно на реестр)
echo "[2/4] Проверка авторизации..."

check_auth() {
    local registry_url="$1"
    local token="${2:-}"
    local label="$3"

    if [ -n "$token" ]; then
        npm config set "//${registry_url#https://}/:_authToken" "$token"
    fi

    if ! npm whoami --registry "$registry_url" &>/dev/null; then
        # GitVerse npm-реестр не поддерживает endpoint /-/whoami (404).
        # Это не признак отсутствия авторизации — токен проверяется реальной публикацией.
        if [ "$label" = "GitVerse Package Registry" ]; then
            echo "  ВНИМАНИЕ: $label не поддерживает whoami — авторизация проверится при публикации"
            return 0
        fi
        echo "  ПРЕДУПРЕЖДЕНИЕ: не удалось авторизоваться в $label"
        if $DRY_RUN; then
            echo "  Продолжаем --dry-run..."
            return 0
        fi
        echo "  Пропускаем $label (нет авторизации)"
        return 1
    fi

    echo "  Авторизован как: $(npm whoami --registry "$registry_url") ($label)"
    return 0
}

NPMJS_OK=false
GITVERSE_OK=false

case "$REGISTRY" in
    npmjs) NPMJS_OK=true ;;
    gitverse) GITVERSE_OK=true ;;
    both) NPMJS_OK=true; GITVERSE_OK=true ;;
    *) die "Неизвестный реестр: $REGISTRY (допустимо: npmjs, gitverse, both)" ;;
esac

if $NPMJS_OK; then
    if check_auth "$NPM_REGISTRY" "${NPM_TOKEN:-}" "npmjs.org"; then
        NPMJS_OK=true
    else
        NPMJS_OK=false
    fi
fi

if $GITVERSE_OK; then
    if check_auth "$GITVERSE_NPM_REGISTRY" "${GV_TOKEN:-}" "GitVerse Package Registry"; then
        GITVERSE_OK=true
    else
        GITVERSE_OK=false
    fi
fi

echo ""

# Шаг 3: Публикация пакетов
publish_to_npmjs() {
    local dir="packages/$1"
    local name ver
    name=$(pkg_name "$1")
    ver=$(node -e "console.log(require('$SYNTH/$dir/package.json').version)")

    if $DRY_RUN; then
        echo "  --dry-run: $name@$ver"
        (cd "$SYNTH/$dir" && pnpm publish --dry-run --access public --registry "$NPM_REGISTRY" --no-git-checks) \
            || die "dry-run $name не удался"
    else
        echo "  Публикация $name@$ver..."
        (cd "$SYNTH/$dir" && pnpm publish --access public --registry "$NPM_REGISTRY" --no-git-checks) \
            || die "Публикация $name в npmjs.org не удалась"
        echo "  Опубликовано: $name@$ver → npmjs.org"
    fi
}

publish_to_gitverse() {
    local dir="packages/$1"
    local name ver
    name=$(pkg_name "$1")
    ver=$(node -e "console.log(require('$SYNTH/$dir/package.json').version)")

    if $DRY_RUN; then
        echo "  --dry-run: $name@$ver"
        (cd "$SYNTH/$dir" && pnpm publish --dry-run --access public --registry "$GITVERSE_NPM_REGISTRY" --no-git-checks) \
            || die "dry-run $name не удался"
    else
        echo "  Публикация $name@$ver..."
        (cd "$SYNTH/$dir" && pnpm publish --access public --registry "$GITVERSE_NPM_REGISTRY" --no-git-checks) \
            || die "Публикация $name в GitVerse не удалась"
        echo "  Опубликовано: $name@$ver → GitVerse"
    fi
}

echo "[3/4] Публикация пакетов..."

# Лицензии для пакетов: LICENSE/LICENSE.ru.md хранятся в корне репозитория
# (единственный источник). npm/pnpm не упаковывают файлы-симлинки, поэтому на
# время публикации материализуем копии в каждом пакете. Пути — в .gitignore.
LICENSE_FILES=(LICENSE LICENSE.ru.md)

materialize_licenses() {
    local p f
    for p in "${PACKAGES[@]}" "$PLUGIN_DIR"; do
        for f in "${LICENSE_FILES[@]}"; do
            cp "$SYNTH/$f" "$SYNTH/packages/$p/$f"
        done
    done
}

cleanup_licenses() {
    local p f
    for p in "${PACKAGES[@]}" "$PLUGIN_DIR"; do
        for f in "${LICENSE_FILES[@]}"; do
            rm -f "$SYNTH/packages/$p/$f"
        done
    done
}

trap cleanup_licenses EXIT INT TERM
materialize_licenses

for pkg in "${PACKAGES[@]}"; do
    if $NPMJS_OK; then
        publish_to_npmjs "$pkg"
    fi
    if $GITVERSE_OK; then
        publish_to_gitverse "$pkg"
    fi
done

# Плагин памяти — по собственной независимой semver-версии (ADR-160).
if $NPMJS_OK || $GITVERSE_OK; then
    echo ""
    echo "  Плагин памяти: $(pkg_name "$PLUGIN_DIR")@$PLUGIN_VERSION"
fi
if $NPMJS_OK; then
    publish_to_npmjs "$PLUGIN_DIR"
fi
if $GITVERSE_OK; then
    publish_to_gitverse "$PLUGIN_DIR"
fi

echo ""

# Шаг 4: Docker
# Публикуется только версионный тег: образы живут в публичном реестре Gitea
# (`git.itphx.ru/itphx`), тег `latest` не используется — развёртывание по версии.
publish_docker() {
    echo "[4/4] Docker ($DOCKER_REGISTRY)..."

    TAG="${DOCKER_TAG:-$PKG_VERSION}"

    # Набор образов: (имя-образа, Dockerfile). Три сервиса: synth (standalone core),
    # synth-backend (API Hub), synth-ui (SPA).
    IMAGES=(
        "$DOCKER_REGISTRY/itphx/synth:$TAG|$SYNTH/docker/Dockerfile"
        "$DOCKER_REGISTRY/itphx/synth-backend:$TAG|$SYNTH/docker/Dockerfile.backend"
        "$DOCKER_REGISTRY/itphx/synth-ui:$TAG|$SYNTH/docker/Dockerfile.ui"
    )

    if $DRY_RUN; then
        for img in "${IMAGES[@]}"; do
            name="${img%%|*}"; df="${img#*|}"
            [ -f "$df" ] || die "Dockerfile не найден: $df"
            echo "  --dry-run: $name (из $df) собран, публикация пропущена"
        done
        return 0
    fi

    if [ -n "${GITEA_TOKEN:-${GV_TOKEN:-}}" ]; then
        echo "  Вход в $DOCKER_REGISTRY..."
        echo "${GITEA_TOKEN:-${GV_TOKEN:-}}" | docker login "$DOCKER_REGISTRY" --username itphx --password-stdin || \
            die "Не удалось войти в Docker-реестр"
    else
        echo "  ПРЕДУПРЕЖДЕНИЕ: GITEA_TOKEN не задан — пропускаем публикацию Docker"
        return 1
    fi

    for img in "${IMAGES[@]}"; do
        name="${img%%|*}"; df="${img#*|}"
        [ -f "$df" ] || die "Dockerfile не найден: $df"
        echo "  Сборка $name (из $df)..."
        docker build -t "$name" -f "$df" \
            --build-arg "SYNTH_BUILD_ID=${SYNTH_BUILD_ID:-}" \
            "$SYNTH" || die "Сборка Docker-образа не удалась: $name"
        echo "  Публикация $name..."
        docker push "$name" || die "Публикация Docker-образа не удалась: $name"
        echo "  Опубликовано: $name"
    done

    echo ""
    return 0
}

if $PUBLISH_DOCKER; then
    publish_docker || true
fi

echo "━━━ Готово ━━━"
echo ""

if $DRY_RUN; then
    echo "Это был --dry-run. Реальная публикация:"
    echo "  ./publish.sh"
else
    echo "Установка:"
    echo "  npm i -g @itphx/synth@$PKG_VERSION"
    echo ""
    echo "Docker:"
    echo "  docker pull $DOCKER_REGISTRY/itphx/synth:$PKG_VERSION"
    echo "  docker pull $DOCKER_REGISTRY/itphx/synth-backend:$PKG_VERSION"
    echo "  docker pull $DOCKER_REGISTRY/itphx/synth-ui:$PKG_VERSION"
    echo "  docker run -p 4300:4300 $DOCKER_REGISTRY/itphx/synth:$PKG_VERSION"
fi
