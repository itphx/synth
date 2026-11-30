#!/usr/bin/env bash
#
# dev.sh — быстрый запуск Synth (монорепо) для локальной разработки
#
# Использование:
#   ./dev.sh            — запустить backend + UI
#   ./dev.sh backend    — только бэкенд
#   ./dev.sh ui         — только UI
#   ./dev.sh core       — synth-core standalone (без UI)
#   ./dev.sh all        — backend + UI + core
#
# Логи пишутся в tmp/backend.log, tmp/ui.log, tmp/core.log.
# При Ctrl+C показываются пути к логам. При перезапуске логи очищаются.

set -o pipefail

# Неинтерактивный режим для pnpm (без TTY может упасть при удалении node_modules)
export CI=true

die() { echo "ОШИБКА: $*" >&2; exit 1; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SYNTH="$ROOT"
LOGDIR="$ROOT/tmp"
BACKEND_CHILD_FILE="$LOGDIR/backend.pid"
CORE_CHILD_FILE="$LOGDIR/core.pid"

# Restart из UI: в dev процесс завершается с кодом 75, цикл-супервизор ниже
# поднимает его снова. Другие значения (disabled/process) — без перезапуска.
export SYNTH_RESTART_MODE="${SYNTH_RESTART_MODE:-supervisor}"

# Каталог логов — чтобы backend/UI могли читать логи сервисов (эндпоинт /api/v2/logs)
export SYNTH_LOG_DIR="$LOGDIR"

# NODE_ENV — всегда development, независимо от окружения вызывающего shell.
# Унаследованный `NODE_ENV=production` ломает dev: Vite считает конфиг
# production (`config.isProduction`), `@vitejs/plugin-react` из-за этого
# перестаёт вставлять Fast Refresh preamble в HTML, а OXC-трансформ всё равно
# инжектит `$RefreshReg$` в модули → UI падает с
# `ReferenceError: $RefreshReg$ is not defined` (белый экран, backend при этом
# живой). Снятие переменной в оболочке тоже работает, но полагаться на это
# нельзя — скрипт сам обеспечивает dev-режим.
export NODE_ENV=development

# Режим разработки: debug-аутентификация с тестовыми пользователями
export SYNTH_AUTH_DEBUG=true
# Плагины (ADR-090): dev включает исполнение кода плагинов и ставит in-tree
# плагин памяти (scripts/dev-plugins.sh). Выключить: SYNTH_PLUGINS_EXECUTION_ENABLED=false.
export SYNTH_PLUGINS_EXECUTION_ENABLED="${SYNTH_PLUGINS_EXECUTION_ENABLED:-true}"
# Эмбеддинги памяти (М2): локальная ollama — без внешних расходов.
# Модель должна быть в инстансе (data/models/ollama/nomic-embed-text:latest).
export SYNTH_PLUGINS_EMBEDDING_PROVIDER="${SYNTH_PLUGINS_EMBEDDING_PROVIDER:-ollama}"
export SYNTH_PLUGINS_EMBEDDING_MODEL="${SYNTH_PLUGINS_EMBEDDING_MODEL:-nomic-embed-text:latest}"

# Каталог данных — вне репозитория; по умолчанию <repo>/../data, переопределяется env
export SYNTH_DATA_DIR="${SYNTH_DATA_DIR:-$ROOT/../data}"

# Конфиг backend. dev.sh запускает backend с cwd=synth/, а findConfigPath()
# ищет config.yaml только в cwd (в dev-режиме → null), поэтому mcp.servers из
# packages/backend/config.yaml не читается. Указываем путь явно, только если
# файл существует (иначе не задаём — чтобы не сломать запуск).
if [ -f "$SYNTH/packages/backend/config.yaml" ]; then
    export SYNTH_CONFIG="$SYNTH/packages/backend/config.yaml"
fi

# Порты компонентов
export SYNTH_PORT="${SYNTH_PORT:-5000}"
export SYNTH_CORE_PORT="${SYNTH_CORE_PORT:-4300}"
export SYNTH_RUNNER_PORT="${SYNTH_RUNNER_PORT:-5200}"

# Хост для всех сервисов (0.0.0.0 — доступ с других машин, localhost — только локально)
export SYNTH_HOST="${SYNTH_HOST:-0.0.0.0}"
export VITE_HOST="${VITE_HOST:-$SYNTH_HOST}"

export VITE_BACKEND_URL="${VITE_BACKEND_URL:-http://${SYNTH_HOST}:5000}"
export VITE_PORT="${VITE_PORT:-5002}"

# Доступ с других ПК: разрешённые хосты Vite и CORS origin
export VITE_ALLOWED_HOSTS="${VITE_ALLOWED_HOSTS:-true}"
export SYNTH_CORS_ORIGIN="${SYNTH_CORS_ORIGIN:-}"

# CORS backend по умолчанию fail-closed (пустой белый список НЕ разрешает все
# origin). Для локальной разработки UI (другой порт) открываем CORS явно.
export SYNTH_CORS_ALLOW_ALL="${SYNTH_CORS_ALLOW_ALL:-true}"

# Cookie сессии — `Secure` по умолчанию; локальная разработка идёт по http,
# поэтому явно отключаем флаг только в dev.
export SYNTH_COOKIE_INSECURE="${SYNTH_COOKIE_INSECURE:-true}"

mkdir -p "$LOGDIR"
rm -f "$BACKEND_CHILD_FILE" "$CORE_CHILD_FILE"

# Очистка занятых портов (если предыдущий запуск завершился некорректно)
for p in $SYNTH_PORT $SYNTH_CORE_PORT $VITE_PORT; do
    pid=$(fuser $p/tcp 2>/dev/null || true)
    [ -n "$pid" ] && kill $pid 2>/dev/null || true
done

_cleaned=false

# Сигнал процессу/группе. Если процесс в отдельной группе (setsid) — бьём всю
# группу (tsx/node — дерево процессов), иначе только сам PID (не задеть dev.sh).
_kill_tree() {
    local pid="${1:-}"
    local sig="${2:-TERM}"
    [ -n "$pid" ] || return 0
    kill -0 "$pid" 2>/dev/null || return 0
    local pgid script_pgid
    pgid=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')
    script_pgid=$(ps -o pgid= -p $$ 2>/dev/null | tr -d ' ')
    if [ -n "$pgid" ] && [ "$pgid" != "$script_pgid" ]; then
        kill -"$sig" "-$pgid" 2>/dev/null || true
    else
        kill -"$sig" "$pid" 2>/dev/null || true
    fi
}

# Текущий дочерний PID супервизора (файл пишется при каждом старте).
_supervised_child() {
    local pidfile="${1:-}"
    [ -n "$pidfile" ] && [ -f "$pidfile" ] && cat "$pidfile" 2>/dev/null || true
}

cleanup() {
    if $_cleaned; then return; fi
    _cleaned=true
    echo ""
    echo "Остановка сервисов..."
    for pid in $BACKEND_PID $UI_PID $CORE_PID $( _supervised_child "$BACKEND_CHILD_FILE" ) $( _supervised_child "$CORE_CHILD_FILE" ); do
        _kill_tree "$pid" TERM
    done
    sleep 3
    for pid in $BACKEND_PID $UI_PID $CORE_PID $( _supervised_child "$BACKEND_CHILD_FILE" ) $( _supervised_child "$CORE_CHILD_FILE" ); do
        _kill_tree "$pid" KILL
    done
    for pid in $BACKEND_PID $UI_PID $CORE_PID; do
        [ -n "$pid" ] && wait "$pid" 2>/dev/null || true
    done
    rm -f "$BACKEND_CHILD_FILE" "$CORE_CHILD_FILE"
    echo ""
    echo "Логи сохранены:"
    [ -n "$BACKEND_PID" ] && echo "  backend: $LOGDIR/backend.log"
    [ -n "$UI_PID" ]      && echo "  ui:      $LOGDIR/ui.log"
    [ -n "$CORE_PID" ]    && echo "  core:    $LOGDIR/core.log"
    echo ""
    echo "Готово."
}

trap cleanup EXIT INT

# Супервизор: запускает команду и поднимает её снова при:
#   * exit 75 (EX_TEMPFAIL) — запрос рестарта из UI;
#   * exit 69 (EX_UNAVAILABLE) — БД недоступна (A1 «Старт без БД»): старт ждал БД
#     и сдался; в dev докер с постгресом часто поднимается позже — без этого
#     правила dev-цикл умирал бы навсегда.
# Любой другой код — выход (фатальная ошибка/штатное завершение).
# Лог обнуляет вызывающий старт-хелпер; рестарты дописываются.
_start_supervised() {
    local name="$1"
    local logfile="$2"
    local pidfile="$3"
    shift 3
    local child code
    while true; do
        # Отдельная сессия/группа — чтобы cleanup гасил всё дерево процесса.
        if command -v setsid >/dev/null 2>&1; then
            setsid "$@" >>"$logfile" 2>&1 &
        else
            "$@" >>"$logfile" 2>&1 &
        fi
        child=$!
        echo "$child" > "$pidfile"
        wait "$child"
        code=$?
        if [ "$code" -eq 75 ]; then
            echo "[supervisor] $name: restart requested (exit 75), перезапуск через 1 c" >>"$logfile"
            echo ""
            echo "[supervisor] $name: перезапуск (exit 75)"
            sleep 1
            continue
        fi
        if [ "$code" -eq 69 ]; then
            echo "[supervisor] $name: storage unavailable (exit 69), перезапуск через 5 c" >>"$logfile"
            echo ""
            echo "[supervisor] $name: БД недоступна (exit 69), перезапуск через 5 c"
            sleep 5
            continue
        fi
        rm -f "$pidfile"
        return "$code"
    done
}

# Backend резолвит shared/core/storage-postgres из dist. Собираем всю цепочку
# перед стартом: дешёвая инкрементальная сборка снимает класс ошибок «в src
# фикс есть, а в рантайме старый dist» (например, новый метод порта настроек).
_build_backend_deps() {
    pnpm --filter @itphx/synth-shared build || return 1
    pnpm --filter @itphx/synth-core build || return 1
    # Драйвер БД опционален (standalone без postgres): собираем, если он есть.
    if [ -d "$SYNTH/packages/storage-postgres" ]; then
        pnpm --filter @itphx/synth-storage-postgres build || return 1
    fi
}

start_backend() {
    echo "━━━ Synth Backend (Hono) ━━━"
    cd "$SYNTH"
    : > "$LOGDIR/backend.log"

    # Установка зависимостей (один раз, до запуска)
    echo -n "  проверка зависимостей..."
    pnpm install --silent >>"$LOGDIR/backend.log" 2>&1 || {
        echo ""
        echo "  ОШИБКА: не удалось установить зависимости. Лог:"
        tail -20 "$LOGDIR/backend.log"
        exit 1
    }
    echo " ok"

    # Backend резолвит @itphx/synth-shared, @itphx/synth-core и
    # @itphx/synth-storage-postgres из их dist — пересобираем ВСЮ цепочку
    # зависимостей перед стартом, иначе фиксы в src не попадают в работающий
    # бэкенд, а устаревшие dist дают падения на старте (например
    # «settingsStore.getRecovery is not a function»).
    echo -n "  сборка зависимостей (shared, core, storage-postgres)..."
    _build_backend_deps >>"$LOGDIR/backend.log" 2>&1 || {
        echo ""
        echo "  ОШИБКА: не удалось собрать пакеты-зависимости backend. Лог:"
        tail -20 "$LOGDIR/backend.log"
        exit 1
    }
    echo " ok"

    # Плагины: установка/обновление in-tree плагина памяти + подтверждение
    # (ADR-090). Идемпотентно и не критично для старта: без плагина память
    # деградирует (портал отвечает 503), backend работает.
    echo -n "  плагины..."
    bash "$SYNTH/scripts/dev-plugins.sh" "$LOGDIR/plugins.log" >/dev/null 2>&1 || true
    echo " ok (лог: $LOGDIR/plugins.log)"

    # Супервизор-цикл: code 75 из UI-restart → перезапуск (SYNTH_RESTART_MODE).
    # Запускаем tsx напрямую — минуем pnpm, чтобы избежать повторной проверки deps.
    _start_supervised backend "$LOGDIR/backend.log" "$BACKEND_CHILD_FILE" \
        "$SYNTH/node_modules/.bin/tsx" packages/backend/src/main.ts &
    BACKEND_PID=$!

    echo "  http://$SYNTH_HOST:$SYNTH_PORT  (pid $BACKEND_PID)"
    echo "  restart: $SYNTH_RESTART_MODE"
    echo "  лог: $LOGDIR/backend.log"

    # Ждём пока бэкенд поднимется (до 30 секунд)
    echo -n "  ожидание запуска"
    for i in $(seq 1 60); do
        if curl -s http://$SYNTH_HOST:$SYNTH_PORT/health >/dev/null 2>&1; then
            echo " готово"
            return 0
        fi
        kill -0 $BACKEND_PID 2>/dev/null || {
            echo ""
            echo "  ОШИБКА: бэкенд не запустился. Лог:"
            tail -20 "$LOGDIR/backend.log"
            exit 1
        }
        echo -n "."
        sleep 0.5
    done
    echo ""
    echo "  ОШИБКА: таймаут запуска бэкенда. Лог:"
    tail -20 "$LOGDIR/backend.log"
    exit 1
}

start_ui() {
    echo "━━━ Synth UI (React) ━━━"
    cd "$SYNTH/packages/ui"
    : > "$LOGDIR/ui.log"

    # Запускаем vite напрямую — минуем pnpm
    ./node_modules/.bin/vite >>"$LOGDIR/ui.log" 2>&1 &
    UI_PID=$!

    echo "  http://$SYNTH_HOST:$VITE_PORT  (pid $UI_PID)"
    echo "  лог: $LOGDIR/ui.log"
}

start_core() {
    echo "━━━ Synth Core (standalone) ━━━"
    cd "$SYNTH"
    : > "$LOGDIR/core.log"

    pnpm --filter @itphx/synth-core build >"$LOGDIR/core.log" 2>&1
    _start_supervised core "$LOGDIR/core.log" "$CORE_CHILD_FILE" \
        node packages/core/dist/main.js serve --port "$SYNTH_CORE_PORT" --data-dir "$SYNTH_DATA_DIR" &
    CORE_PID=$!

    echo "  http://$SYNTH_HOST:$SYNTH_CORE_PORT  (pid $CORE_PID)"
    echo "  restart: $SYNTH_RESTART_MODE"
    echo "  лог: $LOGDIR/core.log"
}

case "${1:-all}" in
    backend)
        echo "Запуск backend..."
        start_backend
        ;;
    ui)
        echo "Запуск UI..."
        start_ui
        ;;
    core)
        echo "Запуск core..."
        start_core
        ;;
    all)
        echo "Запуск backend + UI + core..."
        echo ""
        start_backend
        start_ui
        start_core
        ;;
    *)
        echo "Запуск backend + UI..."
        echo ""
        start_backend
        start_ui
        ;;
esac

echo ""
echo "Нажми Ctrl+C для остановки."
echo "Логи: $LOGDIR/*.log"
wait
