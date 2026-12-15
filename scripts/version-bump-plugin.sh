#!/usr/bin/env bash
#
# version-bump-plugin.sh — поднять независимую semver-версию плагина памяти
# (`@itphx/synth-plugin-memory`, ADR-160).
#
# Версия плагина не связана с версией Synth: она живёт в двух файлах и обязана
# совпадать в них (это же проверяет гейт scripts/plugin-host-check.mjs, код
# version_mismatch):
#   1. packages/plugin-memory/package.json — поле version;
#   2. packages/plugin-memory/synth.pack    — поле version.
#
# Использование:
#   scripts/version-bump-plugin.sh <X.Y.Z>
#
# Правила:
#   * новая версия — строго semver X.Y.Z (три числовых компонента);
#   * новая версия обязана быть строго больше текущей (сравнение по числам) —
#     понижение/повтор отклоняется с кодом 1;
#   * если версии в package.json и synth.pack разъехались, берётся текущая из
#     package.json (расхождение всё равно исправится записью новой версии в оба);
#   * скрипт ничего не коммитит и не создаёт тегов.
#
# Требования: Node.js (для правки JSON), bash.

set -euo pipefail

ROOT="$(cd "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")/.." && pwd)"
PLUGIN_DIR="$ROOT/packages/plugin-memory"
PKG_JSON="$PLUGIN_DIR/package.json"
PACK_JSON="$PLUGIN_DIR/synth.pack"

die() { echo "ОШИБКА: $*" >&2; exit 1; }

usage() {
    cat <<'EOF'
version-bump-plugin.sh — поднять независимую версию плагина памяти Synth

Использование:
  scripts/version-bump-plugin.sh <X.Y.Z>

Правит:
  packages/plugin-memory/package.json  — version
  packages/plugin-memory/synth.pack    — version

Новая версия обязана быть строго больше текущей (сравнение по числам).
Скрипт ничего не коммитит.
EOF
}

case "${1:-}" in
    --help|-h) usage; exit 0 ;;
esac

if [ "$#" -ne 1 ]; then
    die "укажите ровно одну новую версию X.Y.Z (например: scripts/version-bump-plugin.sh 0.3.0)"
fi

NEW_VERSION="$1"

# Semver X.Y.Z: три числовых компонента, без ведущих нулей (как semver).
if ! printf '%s' "$NEW_VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; then
    die "некорректная версия «$NEW_VERSION»: ожидается semver X.Y.Z (например, 0.3.0)"
fi

[ -f "$PKG_JSON" ] || die "не найден $PKG_JSON"
[ -f "$PACK_JSON" ] || die "не найден $PACK_JSON"
command -v node >/dev/null 2>&1 || die "Node.js не найден в PATH"

CURRENT_VERSION="$(node -e '
    const fs = require("fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (typeof pkg.version !== "string" || !pkg.version.trim()) {
        console.error("нет поля version: " + process.argv[1]);
        process.exit(1);
    }
    process.stdout.write(pkg.version.trim());
' "$PKG_JSON")" || die "не удалось прочитать текущую версию из $PKG_JSON"

# Сравнение по числам (major.minor.patch), без лексикографии строк.
compare_versions() {
    local cur="$1" new="$2" cM cm cp nM nm np
    IFS='.' read -r cM cm cp <<< "$cur"
    IFS='.' read -r nM nm np <<< "$new"
    # Текущая версия могла быть с prerelease-хвостом — отбрасываем его у patch.
    cp="${cp%%-*}"; cp="${cp%%+*}"
    if (( nM != cM )); then [ "$nM" -gt "$cM" ] && return 1 || return -1; fi
    if (( nm != cm )); then [ "$nm" -gt "$cm" ] && return 1 || return -1; fi
    if (( np != cp )); then [ "$np" -gt "$cp" ] && return 1 || return -1; fi
    return 0
}

if ! printf '%s' "$CURRENT_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+].*)?$'; then
    die "текущая версия в package.json «$CURRENT_VERSION» не похожа на semver — правка невозможна"
fi

# compare_versions возвращает 1, если новая > текущей.
set +e
compare_versions "$CURRENT_VERSION" "$NEW_VERSION"
CMP=$?
set -e
if [ "$CMP" -ne 1 ]; then
    die "новая версия $NEW_VERSION должна быть строго больше текущей $CURRENT_VERSION (сравнение по числам)"
fi

echo "━━━ version-bump-plugin ━━━"
echo "  Текущая версия: $CURRENT_VERSION"
echo "  Новая версия:   $NEW_VERSION"
echo ""

node -e '
    const fs = require("fs");
    const [file, version] = process.argv.slice(1);
    const obj = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof obj.version !== "string") {
        console.error("нет поля version: " + file);
        process.exit(1);
    }
    obj.version = version;
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n");
' "$PKG_JSON" "$NEW_VERSION" || die "не удалось обновить $PKG_JSON"
echo "  ✓ packages/plugin-memory/package.json → $NEW_VERSION"

node -e '
    const fs = require("fs");
    const [file, version] = process.argv.slice(1);
    const obj = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof obj.version !== "string") {
        console.error("нет поля version: " + file);
        process.exit(1);
    }
    obj.version = version;
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n");
' "$PACK_JSON" "$NEW_VERSION" || die "не удалось обновить $PACK_JSON"
echo "  ✓ packages/plugin-memory/synth.pack → $NEW_VERSION"

echo ""
echo "Готово: версия плагина памяти $CURRENT_VERSION → $NEW_VERSION (коммит не создавался)."
