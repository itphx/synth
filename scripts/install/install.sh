#!/bin/sh
# shellcheck shell=bash
#
# install.sh — one-liner установщик Synth для Linux и macOS
#
# Shebang намеренно #!/bin/sh: скрипт должен запускаться и через `curl | sh`
# (dash), и как `sh install.sh`. После re-exec в bash (см. ниже) исполняется
# как bash, поэтому shellcheck анализирует его как bash.
#
# Запуск (one-liner, раздача по https://synth.itphx.ru/install.sh):
#   curl -fsSL https://synth.itphx.ru/install.sh | sh
#
# Или из файла:
#   sh install.sh [OPTIONS]
#
# Что делает:
#   1. Устанавливает Node.js >= 22, если его нет (Linux: nvm user-level,
#      fallback NodeSource через sudo; macOS: brew node@22, иначе nvm).
#   2. Гарантирует user-level npm prefix (ADR-133: self-update только при
#      user-level prefix).
#   3. Ставит пакет @itphx/synth (stable — npm-реестр; beta — реестр Gitea).
#   4. Запускает инстанс и настраивает автозапуск (Linux: systemd --user,
#      ADR-134; macOS: LaunchAgent) и печатает URL, API-ключ и команды.
#
# Идемпотентен: повторный запуск = переустановка (обновление) пакета.
# Настройки существующего юнита/LaunchAgent (порт, host, home, data-dir)
# сохраняются, если не переопределены флагами/окружением.
#
# Опции:
#   --help, -h       эта справка
#   --beta           установить beta-версию (dist-tag beta из реестра Gitea)
#   --port <port>    порт инстанса (по умолчанию 4300 или из существующего юнита)
#   --no-autostart   не включать автозапуск при входе/загрузке
#   --no-start       не запускать инстанс после установки (подразумевает --no-autostart)
#   --print-key      всегда печатать значение API-ключа
#   --no-print-key   никогда не печатать значение API-ключа (только путь)
#   --sha256 <hex>   сверить sha256 установщика перед запуском (64 hex-символа;
#                    для скачанного файла — сверка с SHA256SUMS на synth.itphx.ru)
#
# API-ключ: по умолчанию значение печатается только при выводе в терминал
# (stdout — TTY); при перенаправленном выводе печатается путь к файлу.
#
# Переменные окружения:
#   SYNTH_INSTALL_CHANNEL  канал установки (stable|beta); --beta эквивалентен beta
#   SYNTH_INSTALL_SHA256   ожидаемый sha256 установщика (как --sha256 <hex>)
#
# Примеры:
#   curl -fsSL https://synth.itphx.ru/install.sh | sh
#   curl -fsSL https://synth.itphx.ru/install.sh | sh -s -- --beta --port 4400
#   sh install.sh --no-autostart
#

# --- re-exec в bash: тело во временный файл ----------------------------------
#
# Скрипт использует возможности bash (set -euo pipefail, массивы). Если запущен
# POSIX-шеллом (dash на Debian, sh при `curl | sh`) — re-exec в bash.
#
# Тело НЕ перечитывается по сети (TOCTOU: исполнялось то, что сервер отдал в
# момент re-exec, а не то, что пользователь начал исполнять) и НЕ передаётся
# через `bash -c` (тело было видно в argv `ps`). Вместо этого тело пишется в
# приватный временный файл (mktemp, mode 700) и исполняется `bash "$tmp" "$@"`:
#   * как файл (`sh install.sh`): копируется сам $0 — байт-в-байт;
#   * из pipe (`curl -fsSL URL | sh`): тело читается из stdin.
#
# Временный файл удаляет trap EXIT в порождённом bash (переменная
# SYNTH_INSTALL_TMPFILE). Для запуска из файла копия совпадает с опубликованным
# скриптом байт-в-байт — проверка --sha256/SYNTH_INSTALL_SHA256 сверяет именно её.
#
# Из pipe под не-bash шеллом, который буферизует stdin вперёд (dash), тело может
# прийти не полностью: это распознаётся по маркерам начала/конца и приводит к
# понятному отказу с советом `curl … | bash` или сохранить файл в файл.
if [ -z "${BASH_VERSION:-}" ]; then
  _synth_tmp="$(mktemp "${TMPDIR:-/tmp}/synth-install.XXXXXX" 2>/dev/null)" || {
    printf 'Ошибка: не удалось создать временный файл (mktemp).\n' >&2
    exit 1
  }
  chmod 700 "$_synth_tmp" 2>/dev/null || true

  # Ожидаемый sha256: SYNTH_INSTALL_SHA256 или --sha256 <hex> / --sha256=<hex>.
  # Аргументы не сдвигаем — они целиком передаются в bash.
  _synth_expect="${SYNTH_INSTALL_SHA256:-}"
  _synth_pending=0
  for _synth_arg in "$@"; do
    if [ "$_synth_pending" -eq 1 ]; then
      _synth_expect="$_synth_arg"
      _synth_pending=0
      continue
    fi
    case "$_synth_arg" in
      --sha256) _synth_pending=1 ;;
      --sha256=*) _synth_expect="${_synth_arg#--sha256=}" ;;
    esac
  done

  _synth_sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "$1" 2>/dev/null | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 "$1" 2>/dev/null | awk '{print $1}'
    elif command -v openssl >/dev/null 2>&1; then
      openssl dgst -sha256 "$1" 2>/dev/null | awk '{print $NF}'
    else
      return 1
    fi
  }

  _synth_verify_file() {
    [ -n "$_synth_expect" ] || return 0
    case "$_synth_expect" in
      *[!0-9a-fA-F]*|'')
        printf 'Ошибка: некорректный ожидаемый sha256: %s (нужно 64 hex-символа).\n' "$_synth_expect" >&2
        return 1 ;;
    esac
    [ "${#_synth_expect}" -eq 64 ] || {
      printf 'Ошибка: некорректный ожидаемый sha256: %s (нужно 64 hex-символа).\n' "$_synth_expect" >&2
      return 1
    }
    _synth_expected_lc="$(printf '%s' "$_synth_expect" | tr 'A-F' 'a-f')"
    _synth_actual="$(_synth_sha256_file "$1")" || {
      printf 'Ошибка: нет инструмента для sha256 (sha256sum/shasum/openssl) — проверка целостности невозможна.\n' >&2
      return 1
    }
    _synth_actual_lc="$(printf '%s' "$_synth_actual" | tr 'A-F' 'a-f')"
    if [ "$_synth_actual_lc" = "$_synth_expected_lc" ]; then
      return 0
    fi
    printf 'Ошибка: sha256 установщика не совпал.\n  ожидалось: %s\n  получено:  %s\n' \
      "$_synth_expected_lc" "$_synth_actual_lc" >&2
    return 1
  }

  _synth_ok=0
  if [ -f "$0" ] && [ -r "$0" ]; then
    # Запущен как файл — копия байт-в-байт (sha256 совпадает с файлом).
    if cat "$0" > "$_synth_tmp" 2>/dev/null && [ -s "$_synth_tmp" ]; then
      _synth_ok=1
    fi
  fi
  if [ "$_synth_ok" -eq 0 ]; then
    # Запущен из pipe — читаем тело из stdin. Заголовок восстанавливает
    # структуру, потерянную при чтении из stdin: незакрытый `if` открывается
    # здесь и закрывается строкой `fi` из захваченного хвоста; в bash при
    # установленном BASH_VERSION тело этого блока пропускается.
    printf '#!/usr/bin/env bash\nif [ -z "${BASH_VERSION:-}" ]; then\n' > "$_synth_tmp"
    cat >> "$_synth_tmp"
    # Захват считается полным, только если пришла первая строка хвоста
    # (exec в bash) и финальная строка скрипта (`main "$@"`).
    if [ -s "$_synth_tmp" ] \
      && grep -q '^  exec bash "\$_synth_tmp" "\$@"$' "$_synth_tmp" 2>/dev/null \
      && grep -q '^main "\$@"$' "$_synth_tmp" 2>/dev/null; then
      _synth_ok=1
    fi
  fi
  if [ "$_synth_ok" -ne 1 ]; then
    rm -f "$_synth_tmp" 2>/dev/null || true
    printf 'Ошибка: не удалось прочитать тело установщика (запуск не-bash шеллом из pipe).\n' >&2
    printf 'Запустите через bash: curl -fsSL https://synth.itphx.ru/install.sh | bash\n' >&2
    printf 'или сохраните скрипт в файл и запустите: sh install.sh\n' >&2
    exit 1
  fi
  if ! _synth_verify_file "$_synth_tmp"; then
    rm -f "$_synth_tmp" 2>/dev/null || true
    exit 1
  fi
  SYNTH_INSTALL_TMPFILE="$_synth_tmp"
  export SYNTH_INSTALL_TMPFILE
  exec bash "$_synth_tmp" "$@"
fi

# Теперь мы в bash.
set -euo pipefail

# Временная копия тела (re-exec из не-bash) удаляется при выходе.
if [ -n "${SYNTH_INSTALL_TMPFILE:-}" ]; then
  trap 'rm -f -- "$SYNTH_INSTALL_TMPFILE"' EXIT HUP INT TERM
fi

# --- дефолты -----------------------------------------------------------------
PORT=4300                 # SERVICE_DEFAULT_PORT (packages/core/src/cli/service-commands.ts)
PORT_EXPLICIT=0           # 1 — --port передан явно (не перекрывать сохранённым)
HOST="127.0.0.1"
CHANNEL="stable"          # stable | beta
DO_START=1
DO_AUTOSTART=1
PRINT_KEY_MODE="auto"     # auto (только TTY) | always | never
SYNTH_PKG="@itphx/synth"
BETA_REGISTRY="https://git.itphx.ru/api/packages/itphx/npm"
DOCS_URL="https://docs.synth.itphx.ru/"
NODE_MAJOR_REQUIRED=22
# Установщик nvm v0.40.3 — пин по URL и sha256 (файл проверяется до запуска).
NVM_INSTALL_URL="https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh"
NVM_INSTALL_SHA256="2d8359a64a3cb07c02389ad88ceecd43f2fa469c06104f92f98df5b6f315275f"
# Ожидаемый sha256 самого установщика (--sha256 <hex> / SYNTH_INSTALL_SHA256);
# пусто — проверка целостности не запрошена.
SHA256_EXPECT="${SYNTH_INSTALL_SHA256:-}"

# Канал из env (флаг --beta перекрывает ниже при разборе аргументов).
case "${SYNTH_INSTALL_CHANNEL:-}" in
  beta) CHANNEL="beta" ;;
esac

OS="$(uname -s)"

# --- функции вывода ----------------------------------------------------------
info() { printf '%s\n' "$*"; }
warn() { printf 'Предупреждение: %s\n' "$*" >&2; }
die()  { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Установка Synth (one-liner).

Использование:
  curl -fsSL https://synth.itphx.ru/install.sh | sh
  sh install.sh [OPTIONS]

Опции:
  --help, -h       эта справка
  --beta           установить beta-версию (dist-tag beta из реестра Gitea)
  --port <port>    порт инстанса (по умолчанию 4300 или из существующего юнита)
  --no-autostart   не включать автозапуск при входе/загрузке
  --no-start       не запускать инстанс после установки (подразумевает --no-autostart)
  --print-key      всегда печатать значение API-ключа
  --no-print-key   никогда не печатать значение API-ключа (только путь)
  --sha256 <hex>   сверить sha256 установщика перед запуском

API-ключ: по умолчанию значение печатается только при выводе в терминал
(stdout — TTY); при перенаправленном выводе печатается путь к файлу.

Окружение:
  SYNTH_INSTALL_CHANNEL  канал установки (stable|beta)
  SYNTH_INSTALL_SHA256   ожидаемый sha256 установщика (как --sha256 <hex>)

Примеры:
  curl -fsSL https://synth.itphx.ru/install.sh | sh
  curl -fsSL https://synth.itphx.ru/install.sh | sh -s -- --beta --port 4400
  sh install.sh --no-autostart
USAGE
}

# --- разбор аргументов -------------------------------------------------------
while [ $# -gt 0 ]; do
  arg="$1"
  case "$arg" in
    --help|-h)     usage; exit 0 ;;
    --beta)        CHANNEL="beta"; shift ;;
    --port)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || die "опция --port требует значение"
      PORT="$2"; PORT_EXPLICIT=1; shift 2 ;;
    --port=*)      PORT="${1#*=}"; PORT_EXPLICIT=1; shift ;;
    --no-autostart) DO_AUTOSTART=0; shift ;;
    --no-start)    DO_START=0; DO_AUTOSTART=0; shift ;;
    --print-key)   PRINT_KEY_MODE="always"; shift ;;
    --no-print-key) PRINT_KEY_MODE="never"; shift ;;
    --sha256)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || die "опция --sha256 требует значение"
      SHA256_EXPECT="$2"; shift 2 ;;
    --sha256=*)    SHA256_EXPECT="${1#*=}"; shift ;;
    *)             die "неизвестная опция: $arg (см. --help)" ;;
  esac
done

# --- XML-экранирование для LaunchAgent (plist) -------------------------------
# Значения (пути к synth, логам, HOME) попадают в XML — экранируем &, <, >, ", ',
# иначе значение ломает plist (и может подсунуть свой XML).
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}

# --- проверка версии Node ----------------------------------------------------
# Возвращает 0, если node установлен и мажорная версия >= 22.
have_node_required() {
  command -v node >/dev/null 2>&1 || return 1
  local major
  major="$(node --version 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
  case "$major" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge "$NODE_MAJOR_REQUIRED" ]
}

# --- установка Node.js -------------------------------------------------------
# nvm — user-level (без sudo). Возвращает 0 при успехе.
setup_nvm() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  # shellcheck disable=SC1091
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
  command -v nvm >/dev/null 2>&1
}

install_node_via_nvm() {
  if ! setup_nvm; then
    info "nvm не найден — устанавливаю nvm (user-level, без sudo)..."
    local nvm_tmp nvm_actual
    nvm_tmp="$(mktemp "${TMPDIR:-/tmp}/synth-nvm-install.XXXXXX" 2>/dev/null)" || {
      warn "не удалось создать временный файл для установщика nvm"
      return 1
    }
    chmod 700 "$nvm_tmp" 2>/dev/null || true
    # Качаем в файл (не pipe в интерпретатор) и сверяем закреплённый sha256.
    if ! fetch_to_file "$NVM_INSTALL_URL" "$nvm_tmp" || [ ! -s "$nvm_tmp" ]; then
      rm -f "$nvm_tmp"
      warn "не удалось скачать установщик nvm: $NVM_INSTALL_URL"
      return 1
    fi
    nvm_actual="$(sha256_of_file "$nvm_tmp")" || nvm_actual=""
    if [ "$nvm_actual" != "$NVM_INSTALL_SHA256" ]; then
      rm -f "$nvm_tmp"
      warn "sha256 установщика nvm не совпал (ожидалось $NVM_INSTALL_SHA256, получено ${nvm_actual:-нет данных}) — отказываюсь исполнять"
      return 1
    fi
    if ! bash "$nvm_tmp"; then
      rm -f "$nvm_tmp"
      warn "установщик nvm завершился с ошибкой"
      return 1
    fi
    rm -f "$nvm_tmp"
    # После установки nvm нужно перечитать nvm.sh в текущей сессии.
    setup_nvm || return 1
  fi
  info "Устанавливаю Node.js $NODE_MAJOR_REQUIRED через nvm..."
  # nvm обращается к unset-переменным — временно снимаем set -u (nounset).
  set +u
  nvm install "$NODE_MAJOR_REQUIRED" || { set -u; return 1; }
  nvm use "$NODE_MAJOR_REQUIRED"     || { set -u; return 1; }
  nvm alias default "$NODE_MAJOR_REQUIRED" >/dev/null 2>&1 || true
  set -u
  have_node_required
}

# Загрузка URL в файл (curl -o, wget -O): без pipe в интерпретатор.
# Возвращает 1, если нет ни curl, ни wget, либо загрузка не удалась.
fetch_to_file() {
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$dest" "$url"
  else
    return 1
  fi
}

# sha256 файла в hex (нижний регистр); 1 — нет доступного инструмента.
sha256_of_file() {
  local file="$1" out=""
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(sha256sum "$file" 2>/dev/null | awk '{print $1}')" || out=""
  elif command -v shasum >/dev/null 2>&1; then
    out="$(shasum -a 256 "$file" 2>/dev/null | awk '{print $1}')" || out=""
  elif command -v openssl >/dev/null 2>&1; then
    out="$(openssl dgst -sha256 "$file" 2>/dev/null | awk '{print $NF}')" || out=""
  fi
  [ -n "$out" ] || return 1
  printf '%s' "$out" | tr 'A-F' 'a-f'
}

# Установщик NodeSource: скачиваем в файл и проверяем форму — непустой
# текстовый shell-скрипт с shebang и упоминанием nodesource.
# Известный остаточный риск: закрепить sha256 setup_NN.x нельзя — файл по
# этому URL меняется upstream (обновления репозитория NodeSource), сверка
# по фиксированному хешу ломала бы установку; проверка целостности по
# подписи/контрольной сумме на стороне NodeSource недоступна.
run_nodesource_setup() {
  local url="$1" setup_file first_line
  setup_file="$(mktemp "${TMPDIR:-/tmp}/synth-nodesource.XXXXXX" 2>/dev/null)" || {
    warn "не удалось создать временный файл для установщика NodeSource"
    return 1
  }
  chmod 700 "$setup_file" 2>/dev/null || true
  if ! fetch_to_file "$url" "$setup_file" || [ ! -s "$setup_file" ]; then
    rm -f "$setup_file"
    warn "установщик NodeSource не скачан: $url"
    return 1
  fi
  first_line="$(head -n 1 "$setup_file" 2>/dev/null || true)"
  case "$first_line" in
    \#\!*) ;;
    *)
      rm -f "$setup_file"
      warn "скачанный файл NodeSource не начинается с shebang — не похож на shell-скрипт"
      return 1 ;;
  esac
  if ! grep -qi 'nodesource' "$setup_file" 2>/dev/null; then
    rm -f "$setup_file"
    warn "скачанный файл NodeSource не содержит признаков скрипта NodeSource"
    return 1
  fi
  # Без -E: окружение пользователя не должно попадать в root-скрипт.
  if ! sudo bash "$setup_file"; then
    rm -f "$setup_file"
    warn "установщик NodeSource завершился с ошибкой"
    return 1
  fi
  rm -f "$setup_file"
  return 0
}

# NodeSource через sudo (только если sudo доступен). Возвращает 0 при успехе.
install_node_via_nodesource() {
  command -v sudo >/dev/null 2>&1 || return 1
  if command -v apt-get >/dev/null 2>&1; then
    info "Устанавливаю Node.js через NodeSource (apt, sudo)..."
    run_nodesource_setup "https://deb.nodesource.com/setup_${NODE_MAJOR_REQUIRED}.x" || return 1
    sudo apt-get install -y nodejs || return 1
  elif command -v dnf >/dev/null 2>&1; then
    info "Устанавливаю Node.js через NodeSource (dnf, sudo)..."
    run_nodesource_setup "https://rpm.nodesource.com/setup_${NODE_MAJOR_REQUIRED}.x" || return 1
    sudo dnf install -y nodejs || return 1
  else
    return 1
  fi
  have_node_required
}

# brew node@22 + keg-only PATH. Возвращает 0 при успехе.
install_node_via_brew() {
  command -v brew >/dev/null 2>&1 || return 1
  info "Устанавливаю Node.js $NODE_MAJOR_REQUIRED через brew..."
  brew install "node@${NODE_MAJOR_REQUIRED}" || return 1
  # node@22 keg-only: не линкуется в PATH — добавляем keg bin вручную.
  local keg_prefix
  keg_prefix="$(brew --prefix "node@${NODE_MAJOR_REQUIRED}" 2>/dev/null)" || keg_prefix=""
  if [ -n "$keg_prefix" ] && [ -d "$keg_prefix/bin" ]; then
    export PATH="$keg_prefix/bin:$PATH"
  else
    # Fallback на известные keg-пути (Apple Silicon / Intel).
    for p in /opt/homebrew/opt/node@${NODE_MAJOR_REQUIRED}/bin /usr/local/opt/node@${NODE_MAJOR_REQUIRED}/bin; do
      [ -d "$p" ] && export PATH="$p:$PATH"
    done
  fi
  have_node_required
}

ensure_node() {
  if have_node_required; then
    info "Node.js уже установлен: $(node --version)"
    return 0
  fi
  info "Node.js >= $NODE_MAJOR_REQUIRED не найден — устанавливаю..."
  case "$OS" in
    Linux)
      if install_node_via_nvm; then return 0; fi
      warn "nvm не справился — пробую NodeSource через sudo..."
      if install_node_via_nodesource; then return 0; fi
      die "не удалось установить Node.js >= $NODE_MAJOR_REQUIRED. Установите Node.js вручную (https://nodejs.org) или обеспечьте sudo."
      ;;
    Darwin)
      if install_node_via_brew; then return 0; fi
      warn "brew не справился — пробую nvm..."
      if install_node_via_nvm; then return 0; fi
      die "не удалось установить Node.js >= $NODE_MAJOR_REQUIRED. Установите Node.js вручную (https://nodejs.org)."
      ;;
    *)
      die "неподдерживаемая ОС: $OS (ожидается Linux или Darwin)"
      ;;
  esac
}

# --- user-level npm prefix (ADR-133) -----------------------------------------
# self-update (synth update) работает только при user-level npm prefix. Если
# текущий prefix не user-level — ставим $HOME/.npm-global и добавляем bin в PATH.
ensure_npm_prefix() {
  command -v npm >/dev/null 2>&1 || die "npm не найден после установки Node.js"
  local prefix
  prefix="$(npm config get prefix 2>/dev/null)" || prefix=""
  case "$prefix" in
    "$HOME"/*)
      info "npm prefix (user-level): $prefix"
      ;;
    *)
      info "npm prefix не user-level ('$prefix') — устанавливаю \$HOME/.npm-global"
      npm config set prefix "$HOME/.npm-global" || die "не удалось задать npm prefix"
      ;;
  esac
  # Глобальный bin npm должен быть в PATH, чтобы synth был виден в текущей сессии.
  local npm_bin
  npm_bin="$(npm config get prefix 2>/dev/null)/bin"
  case ":$PATH:" in
    *":$npm_bin:"*) ;;
    *) export PATH="$npm_bin:$PATH" ;;
  esac
}

# --- PATH в shell profile ----------------------------------------------------
# Скрипт исполняется дочерним процессом (`curl | sh` / `sh install.sh`), поэтому
# его `export PATH` не попадает в интерактивный шелл пользователя. Чтобы команды
# `synth …` (и напечатанные в итоге) работали в НОВОМ шелле, дописываем npm global
# bin (и каталог node, если он нестандартный — keg-only brew node@22) в
# существующие rc-файлы. Идемпотентно (проверка пути, в т.ч. формы $HOME/...),
# без создания новых файлов.
#
# nvm-кейс пропускаем: установочный скрипт nvm уже прописывает nvm в ~/.bashrc,
# а nvm сам добавляет в PATH bin активной версии node (вместе с global-пакетами).
ensure_path_in_profile() {
  local prefix npm_bin rc added=0
  prefix="$(npm config get prefix 2>/dev/null)" || prefix=""
  [ -n "$prefix" ] || return 0
  # nvm управляет PATH сам — не дублируем.
  case "$prefix" in
    "$HOME"/.nvm/*|"${NVM_DIR:-$HOME/.nvm}"/*) return 0 ;;
  esac
  npm_bin="$prefix/bin"
  [ -d "$npm_bin" ] || return 0

  # Каталоги для добавления: npm global bin + каталог node, если он нестандартный
  # (brew node@22 keg-only: PATH с keg-bin экспортируется только в текущем
  # процессе, и в новом шелле `#!/usr/bin/env node` его не находит).
  local -a dirs=("$npm_bin")
  local node_path node_dir
  node_path="$(command -v node 2>/dev/null)" || node_path=""
  if [ -n "$node_path" ]; then
    node_dir="$(dirname "$node_path")"
    case "$node_dir" in
      /usr/bin|/usr/local/bin|/opt/homebrew/bin|/bin) ;;
      "${NVM_DIR:-$HOME/.nvm}"/*|"$HOME"/.nvm/*) ;;
      *) dirs+=("$node_dir") ;;
    esac
  fi

  # .profile не трогаем, если есть .bash_profile/.bash_login: bash читает только
  # первый найденный из них, и запись в .profile была бы мёртвой.
  local -a rcs=("$HOME/.bashrc" "$HOME/.zshrc")
  if [ ! -f "$HOME/.bash_profile" ] && [ ! -f "$HOME/.bash_login" ]; then
    rcs+=("$HOME/.profile")
  fi

  local dir rel rc_added
  for rc in "${rcs[@]}"; do
    [ -f "$rc" ] || continue
    rc_added=0
    for dir in "${dirs[@]}"; do
      # Идемпотентность: путь уже упомянут в rc (раскрытый или $HOME/...).
      grep -qF "$dir" "$rc" 2>/dev/null && continue
      case "$dir" in
        "$HOME"/*)
          rel="${dir#"$HOME"/}"
          grep -qF "\$HOME/$rel" "$rc" 2>/dev/null && continue
          grep -qF "\${HOME}/$rel" "$rc" 2>/dev/null && continue
          ;;
      esac
      # Кавычка/$/обратная кавычка в пути сломают rc-файл — пропускаем.
      case "$dir" in
        *'"'*|*'$'*|*'`'*)
          warn "путь '$dir' содержит кавычку, \$ или обратную кавычку — не добавляю в $rc"
          continue
          ;;
      esac
      if [ "$rc_added" -eq 0 ]; then
        printf '\n# synth: PATH (добавлено install.sh)\n' >>"$rc"
        rc_added=1
      fi
      # Одинарные кавычки намеренны: в rc-файл пишется ЛИТЕРАЛ $PATH, который
      # раскроется при source rc, а не при записи (SC2016 — ожидаемо).
      # shellcheck disable=SC2016
      printf 'export PATH="%s:$PATH"\n' "$dir" >>"$rc"
      added=1
    done
  done
  if [ "$added" -eq 1 ]; then
    info "PATH (npm global bin/node) добавлен в shell profile."
  fi
}

# --- установка пакета synth --------------------------------------------------
install_synth() {
  local spec
  if [ "$CHANNEL" = "beta" ]; then
    # Только scoped-ключ --@itphx:registry (не глобальный --registry): в Gitea уходят
    # только пакеты scope @itphx, прочие зависимости резолвятся из дефолтного реестра.
    spec="$SYNTH_PKG@beta"
    info "Устанавливаю $spec (beta, реестр Gitea)..."
    npm i -g "$spec" "--@itphx:registry=$BETA_REGISTRY" || die "не удалось установить $spec"
  else
    spec="$SYNTH_PKG"
    info "Устанавливаю $spec (stable, npm-реестр)..."
    npm i -g "$spec" || die "не удалось установить $spec"
  fi
}

# --- занятость порта ---------------------------------------------------------
# Best-effort проверка: если порт занят, предупреждаем (старт может не удаться).
port_in_use() {
  local port="$1"
  local listeners
  if command -v ss >/dev/null 2>&1; then
    listeners="$(ss -ltn 2>/dev/null | awk '{print $4}')" || listeners=""
  elif command -v netstat >/dev/null 2>&1; then
    listeners="$(netstat -ltn 2>/dev/null | awk '{print $4}')" || listeners=""
  else
    # Fallback через /dev/tcp (bash): попытка соединения.
    (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && return 0
    return 1
  fi
  # Here-string вместо пайпа: grep -q в пайпе под pipefail гонится с SIGPIPE (SC2337).
  grep -Eq "[:.]$port\$" <<<"$listeners" && return 0
  return 1
}

# --- резолв dataDir ----------------------------------------------------------
# Повторяет приоритет synth (packages/shared/src/config/resolve.ts::resolveDataDir),
# чтобы напечатать точный путь к API-ключу и положить логи fallback-запуска:
#   SYNTH_DATA_DIR  >  SYNTH_HOME/data  >  существующий юнит/LaunchAgent  >  mode-дефолт.
# Mode-дефолт: docker-маркеры или root → /var/synth/data; иначе user →
# ~/.local/share/synth. Переопределение config.storage.dataDir (config.yaml) и
# SYNTH_DEPLOY_MODE здесь не учитываются — редкие случаи для one-liner установщика.
resolve_data_dir() {
  if [ -n "${SYNTH_DATA_DIR:-}" ]; then
    printf '%s\n' "$SYNTH_DATA_DIR"
    return
  fi
  if [ -n "${SYNTH_HOME:-}" ]; then
    printf '%s\n' "$SYNTH_HOME/data"
    return
  fi
  if [ -n "${SAVED_DATA_DIR:-}" ]; then
    printf '%s\n' "$SAVED_DATA_DIR"
    return
  fi
  if [ -n "${SAVED_HOME:-}" ]; then
    printf '%s\n' "$SAVED_HOME/data"
    return
  fi
  if [ -f /.dockerenv ] || [ -f /run/.containerenv ] || [ "$(id -u)" = "0" ]; then
    printf '%s\n' "/var/synth/data"
    return
  fi
  printf '%s\n' "$HOME/.local/share/synth"
}

# --- post-install: запуск + автозапуск ---------------------------------------
# Linux: systemd --user (synth service install, ADR-134); fallback nohup.
# macOS: LaunchAgent + launchctl.
start_instance() {
  if [ "$DO_START" -eq 0 ]; then
    info "--no-start: инстанс не запускаю."
    # Всё же записываем определение сервиса (без запуска и без автозапуска):
    # --no-start подразумевает --no-autostart.
    case "$OS" in
      Linux) start_instance_linux ;;
      Darwin) start_instance_macos ;;
    esac
    return 0
  fi

  if port_in_use "$PORT"; then
    warn "порт $PORT занят — инстанс может не запуститься (освободите порт или укажите другой через --port)."
  fi

  case "$OS" in
    Linux) start_instance_linux ;;
    Darwin) start_instance_macos ;;
    *) warn "неизвестная ОС '$OS' — пропускаю автозапуск" ;;
  esac

  wait_for_health
}

# Проверка /health через bash /dev/tcp (без curl): GET /health HTTP/1.0,
# ждём строку статуса 200. Возвращает 0 при 200.
health_via_dev_tcp() {
  local port="$1" status
  status="$(
    exec 2>/dev/null
    exec 3<>"/dev/tcp/127.0.0.1/$port" || exit 1
    printf 'GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' >&3
    IFS= read -r line <&3 || true
    exec 3<&- 3>&-
    printf '%s' "$line"
  )" || return 1
  case "$status" in
    "HTTP/"*" 200"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Поддерживает ли текущий bash /dev/tcp (не все сборки собраны с net-redirect).
dev_tcp_supported() {
  local err
  if LC_ALL=C "${BASH:-bash}" -c 'exec 3<>/dev/tcp/127.0.0.1/1' 2>/dev/null; then
    return 0
  fi
  err="$(LC_ALL=C "${BASH:-bash}" -c 'exec 3<>/dev/tcp/127.0.0.1/1' 2>&1 || true)"
  case "$err" in
    *"Connection refused"*|*"connect:"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Best-effort ожидание готовности инстанса (/health): сервер создаёт API-ключ
# на старте, поэтому итоговая сводка должна печатать реальный ключ, а не
# «будет создан». Таймаут 30 с; недоступность /health НЕ валит установку
# (warning) — инстанс мог стартовать медленнее или порт занят другим процессом.
wait_for_health() {
  local i
  if command -v curl >/dev/null 2>&1; then
    info "Ожидаю готовности инстанса (до 30 с)..."
    # shellcheck disable=SC2034  # счётчик нужен только для итерации
    for i in $(seq 1 30); do
      if curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
        info "Инстанс готов: http://127.0.0.1:$PORT"
        return 0
      fi
      sleep 1
    done
    warn "Инстанс не ответил на /health за 30 с — проверьте лог или synth service status."
    return 0
  fi
  if dev_tcp_supported; then
    info "Ожидаю готовности инстанса (до 30 с, /dev/tcp)..."
    # shellcheck disable=SC2034  # счётчик нужен только для итерации
    for i in $(seq 1 30); do
      if health_via_dev_tcp "$PORT"; then
        info "Инстанс готов: http://127.0.0.1:$PORT"
        return 0
      fi
      sleep 1
    done
    warn "Инстанс не ответил на /health за 30 с — проверьте лог или synth service status."
    return 0
  fi
  # /dev/tcp недоступен — фолбэк: ждём появления файла ключа (сервер создаёт его на старте).
  info "Ожидаю создания API-ключа (до 30 с)..."
  local key_path
  key_path="$(resolve_data_dir)/secrets/api-key"
  # shellcheck disable=SC2034  # счётчик нужен только для итерации
  for i in $(seq 1 30); do
    [ -s "$key_path" ] && return 0
    sleep 1
  done
  return 0
}

# linger: без него systemd --user гасит сервис при выходе из сеанса и
# автозапуск после перезагрузки не работает. `synth service install` уже
# пробует `loginctl enable-linger`, но в неинтерактивной сессии (ssh/CI)
# polkit может отказать («Access denied», проверено на Fedora 43) — тогда
# пробуем через `sudo -n` (без запроса пароля).
ensure_linger() {
  [ "$DO_AUTOSTART" -eq 1 ] || return 0
  command -v loginctl >/dev/null 2>&1 || return 0
  local user="${USER:-$(id -un)}" state
  state="$(loginctl show-user "$user" --property=Linger --value 2>/dev/null || true)"
  [ "$state" = "yes" ] && return 0
  if command -v sudo >/dev/null 2>&1 && sudo -n loginctl enable-linger "$user" >/dev/null 2>&1; then
    info "linger включён (sudo loginctl enable-linger $user)."
    return 0
  fi
  warn "linger не включён — сервис остановится при выходе из сеанса, автозапуск после перезагрузки не сработает. Включите вручную: sudo loginctl enable-linger $user"
}

start_instance_linux() {
  local -a svc_args=(service install --port "$PORT" --host "$HOST")
  # Сохранённые в существующем юните --home/--data-dir передаём, если они не
  # заданы окружением (env приоритетнее; synth service install не принимает оба).
  if [ -z "${SYNTH_HOME:-}" ] && [ -z "${SYNTH_DATA_DIR:-}" ]; then
    if [ -n "${SAVED_HOME:-}" ]; then
      svc_args+=(--home "$SAVED_HOME")
    elif [ -n "${SAVED_DATA_DIR:-}" ]; then
      svc_args+=(--data-dir "$SAVED_DATA_DIR")
    fi
  fi
  [ "$DO_AUTOSTART" -eq 0 ] && svc_args+=(--no-autostart)
  [ "$DO_START" -eq 0 ]     && svc_args+=(--no-start)

  info "Устанавливаю userspace-сервис synth.service (systemd --user)..."
  if synth "${svc_args[@]}"; then
    if [ "$DO_START" -eq 0 ]; then
      info "Сервис synth.service установлен (запуск пропущен: --no-start)."
    else
      info "Сервис synth.service установлен и запущен."
    fi
    ensure_linger
    return 0
  fi
  if [ "$DO_START" -eq 0 ]; then
    warn "synth service install не удался (--no-start: фоновый запуск не выполняю)."
    return 0
  fi
  warn "synth service install не удался — пробую фоновый запуск (nohup)."
  start_instance_nohup
}

# Fallback: nohup synth serve с PID и логом (не валит установку).
start_instance_nohup() {
  # Логи кладём в тот же dataDir, что использует synth (чтобы пользователь нашёл
  # их рядом с данными инстанса); если каталог недоступен — в $HOME.
  local log_dir
  log_dir="$(resolve_data_dir)"
  if ! mkdir -p "$log_dir" 2>/dev/null; then
    log_dir="$HOME"
  fi
  local pid_file="$log_dir/synth.nohup.pid"
  local log_file="$log_dir/synth.nohup.log"

  local -a serve_args=(serve --port "$PORT" --host "$HOST")
  if [ -z "${SYNTH_HOME:-}" ] && [ -z "${SYNTH_DATA_DIR:-}" ]; then
    if [ -n "${SAVED_HOME:-}" ]; then
      serve_args+=(--home "$SAVED_HOME")
    elif [ -n "${SAVED_DATA_DIR:-}" ]; then
      serve_args+=(--data-dir "$SAVED_DATA_DIR")
    fi
  fi

  nohup synth "${serve_args[@]}" >>"$log_file" 2>&1 &
  local pid=$!
  echo "$pid" > "$pid_file" 2>/dev/null || true
  info "Инстанс запущен в фоне (PID $pid)."
  info "  Лог:  $log_file"
  info "  PID:  $pid_file"
  info "  Остановить: kill \$(cat $pid_file)"
}

start_instance_macos() {
  local logs_dir="$HOME/Library/Logs/Synth"
  local plist="$HOME/Library/LaunchAgents/ru.itphx.synth.plist"
  mkdir -p "$logs_dir" 2>/dev/null || warn "не удалось создать $logs_dir"
  mkdir -p "$HOME/Library/LaunchAgents" 2>/dev/null || warn "не удалось создать ~/Library/LaunchAgents"

  local synth_path
  synth_path="$(command -v synth 2>/dev/null)" || synth_path=""
  if [ -z "$synth_path" ]; then
    warn "synth не найден в PATH — LaunchAgent не создан."
    return 0
  fi

  # LaunchAgent не наследует окружение установщика: явные SYNTH_HOME/SYNTH_DATA_DIR
  # (или сохранённые из старого plist) передаём аргументами serve.
  local effective_home="" effective_data_dir=""
  if [ -n "${SYNTH_DATA_DIR:-}" ]; then
    effective_data_dir="$SYNTH_DATA_DIR"
  elif [ -n "${SYNTH_HOME:-}" ]; then
    effective_home="$SYNTH_HOME"
  elif [ -n "${SAVED_DATA_DIR:-}" ]; then
    effective_data_dir="$SAVED_DATA_DIR"
  elif [ -n "${SAVED_HOME:-}" ]; then
    effective_home="$SAVED_HOME"
  fi

  if [ "$DO_AUTOSTART" -eq 0 ] && [ "$DO_START" -ne 0 ]; then
    info "--no-autostart: LaunchAgent не создаётся; запускаю разово."
    local -a serve_args=(serve --port "$PORT" --host "$HOST")
    if [ -n "$effective_home" ]; then
      serve_args+=(--home "$effective_home")
    elif [ -n "$effective_data_dir" ]; then
      serve_args+=(--data-dir "$effective_data_dir")
    fi
    nohup "$synth_path" "${serve_args[@]}" >>"$logs_dir/synth.out.log" 2>>"$logs_dir/synth.err.log" &
    info "Инстанс запущен в фоне (PID $!); логи: $logs_dir"
    return 0
  fi

  # Пути экранируются для XML (см. xml_escape).
  local p_synth p_logs p_home p_path p_extra
  p_synth="$(xml_escape "$synth_path")"
  p_logs="$(xml_escape "$logs_dir")"
  p_home="$(xml_escape "$HOME")"
  # PATH для launchd: synth — node-скрипт (shebang `#!/usr/bin/env node`), а у
  # launchd минимальный PATH; без каталога node (keg-only brew node@22) `env node`
  # его не найдёт. Добавляем каталог node и npm-global bin.
  local node_bin_dir npm_bin_dir
  node_bin_dir="$(dirname "$(command -v node 2>/dev/null)" 2>/dev/null)" || node_bin_dir=""
  npm_bin_dir="$(npm config get prefix 2>/dev/null)/bin" || npm_bin_dir=""
  p_path="$(xml_escape "$node_bin_dir:$npm_bin_dir:/usr/local/bin:/usr/bin:/bin")"

  p_extra=""
  if [ -n "$effective_home" ]; then
    p_extra="    <string>--home</string>
    <string>$(xml_escape "$effective_home")</string>"
  elif [ -n "$effective_data_dir" ]; then
    p_extra="    <string>--data-dir</string>
    <string>$(xml_escape "$effective_data_dir")</string>"
  fi

  cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ru.itphx.synth</string>
  <key>ProgramArguments</key>
  <array>
    <string>$p_synth</string>
    <string>serve</string>
    <string>--port</string>
    <string>$PORT</string>
    <string>--host</string>
    <string>$HOST</string>
$p_extra
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- Перезапуск после падения не чаще раза в 10 с (как RestartSec=10 в
       systemd-юните), чтобы падение на старте не устраивало шторм рестартов. -->
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$p_logs/synth.out.log</string>
  <key>StandardErrorPath</key><string>$p_logs/synth.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$p_home</string>
    <key>NODE_ENV</key><string>production</string>
    <key>PATH</key><string>$p_path</string>
  </dict>
</dict>
</plist>
EOF
  info "LaunchAgent создан: $plist"

  if [ "$DO_START" -eq 0 ]; then
    info "Запуск пропущен (--no-start): LaunchAgent не загружен."
    return 0
  fi

  # Перезагружаем агент: bootout (снять старый) + bootstrap (загрузить новый).
  launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
  if launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null; then
    info "LaunchAgent загружен (launchctl bootstrap)."
  elif launchctl load -w "$plist" 2>/dev/null; then
    info "LaunchAgent загружен (launchctl load -w)."
  else
    warn "не удалось загрузить LaunchAgent (загрузите вручную: launchctl bootstrap gui/$(id -u) '$plist')"
  fi
}

# --- чтение настроек существующего юнита/LaunchAgent -------------------------
# Повторный запуск установщика не должен сбрасывать настройки уже установленного
# инстанса (порт/host/home/data-dir) к дефолтам.
SAVED_PORT=""
SAVED_HOST=""
SAVED_HOME=""
SAVED_DATA_DIR=""

# Разбор строки ExecStart на слова с учётом двойных кавычек и C-escape
# (как parseUnitWords в packages/core/src/cli/service-commands.ts).
parse_unit_words() {
  local value="$1"
  local i=0 len=${#value} word char next
  while [ "$i" -lt "$len" ]; do
    while [ "$i" -lt "$len" ] && { [ "${value:$i:1}" = " " ] || [ "${value:$i:1}" = $'\t' ]; }; do
      i=$((i + 1))
    done
    [ "$i" -lt "$len" ] || break
    word=""
    if [ "${value:$i:1}" = '"' ]; then
      i=$((i + 1))
      while [ "$i" -lt "$len" ] && [ "${value:$i:1}" != '"' ]; do
        char="${value:$i:1}"
        if [ "$char" = '\' ] && [ $((i + 1)) -lt "$len" ]; then
          next="${value:$((i + 1)):1}"
          case "$next" in
            '\'|'"') word="$word$next" ;;
            n) word="$word"$'\n' ;;
            *) word="$word$next" ;;
          esac
          i=$((i + 2))
        else
          word="$word$char"
          i=$((i + 1))
        fi
      done
      i=$((i + 1))
    else
      while [ "$i" -lt "$len" ] && [ "${value:$i:1}" != " " ] && [ "${value:$i:1}" != $'\t' ]; do
        word="$word${value:$i:1}"
        i=$((i + 1))
      done
    fi
    # %% → % (systemd-экранирование)
    word="${word//%%/%}"
    printf '%s\n' "$word"
  done
}

read_unit_settings_from_exec() {
  local exec_line="$1"
  local -a words=()
  local w
  while IFS= read -r w; do
    words+=("$w")
  done < <(parse_unit_words "$exec_line")
  local i=0 n=${#words[@]}
  while [ "$i" -lt "$n" ]; do
    case "${words[$i]}" in
      --port)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_PORT="${words[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      --host)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_HOST="${words[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      --home)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_HOME="${words[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      --data-dir)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_DATA_DIR="${words[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      *) i=$((i + 1)) ;;
    esac
  done
}

read_existing_systemd_unit() {
  local unit_path="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/synth.service"
  [ -f "$unit_path" ] || return 0
  local exec_line
  exec_line="$(grep -m1 -E '^[[:space:]]*ExecStart=' "$unit_path" 2>/dev/null || true)"
  [ -n "$exec_line" ] || return 0
  read_unit_settings_from_exec "${exec_line#*ExecStart=}"
}

xml_unescape() {
  printf '%s' "$1" | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'
}

read_existing_launch_agent() {
  local plist="$HOME/Library/LaunchAgents/ru.itphx.synth.plist"
  [ -f "$plist" ] || return 0
  local -a args=()
  local line value rest in_array=0
  while IFS= read -r line; do
    case "$line" in
      *'<key>ProgramArguments</key>'*) in_array=1; continue ;;
    esac
    if [ "$in_array" -eq 1 ]; then
      case "$line" in
        *'</array>'*) break ;;
      esac
      rest="$line"
      while :; do
        case "$rest" in
          *'<string>'*'</string>'*)
            value="${rest#*<string>}"
            value="${value%%</string>*}"
            args+=("$(xml_unescape "$value")")
            rest="${rest#*</string>}"
            ;;
          *) break ;;
        esac
      done
    fi
  done < "$plist"
  local i=0 n=${#args[@]}
  while [ "$i" -lt "$n" ]; do
    case "${args[$i]}" in
      --port)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_PORT="${args[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      --host)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_HOST="${args[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      --home)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_HOME="${args[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      --data-dir)
        if [ $((i + 1)) -lt "$n" ]; then SAVED_DATA_DIR="${args[$((i + 1))]}"; fi
        i=$((i + 2)) ;;
      *) i=$((i + 1)) ;;
    esac
  done
}

read_existing_settings() {
  case "$OS" in
    Linux) read_existing_systemd_unit ;;
    Darwin) read_existing_launch_agent ;;
  esac
}

# --- основной сценарий -------------------------------------------------------
main() {
  info "=== Установка Synth ==="
  info "  ОС:     $OS"
  info "  канал:  $CHANNEL"
  info "  порт:   $PORT"
  if [ "${SYNTH_AUTH_DEBUG:-}" = "true" ]; then
    warn "SYNTH_AUTH_DEBUG=true (dev-режим): dataDir = ./data, путь к API-ключу может отличаться от напечатанного."
  fi

  ensure_node
  ensure_npm_prefix
  install_synth

  # Проверка установки.
  if ! command -v synth >/dev/null 2>&1; then
    die "synth не найден в PATH после установки (проверьте npm prefix/PATH)"
  fi
  info "synth установлен: $(synth --version 2>/dev/null || echo 'версия неизвестна')"

  # Прописать npm global bin в shell profile (для НОВЫХ шеллов; текущий — см. заметку в итоге).
  ensure_path_in_profile

  start_instance

  # --- итог -------------------------------------------------------------------
  local data_dir api_key_path api_key print_key_value=0
  data_dir="$(resolve_data_dir)"
  api_key_path="$data_dir/secrets/api-key"
  # Ключ генерирует сервер при первом запуске; если инстанс уже стартовал —
  # печатаем само значение (инстанс локальный, 127.0.0.1 — это удобно: скопировал
  # и вошёл в UI). По умолчанию значение печатается только в TTY; при
  # перенаправленном выводе — путь к файлу (--print-key/--no-print-key меняют).
  api_key=""
  if [ -f "$api_key_path" ]; then
    api_key="$(tr -d '\n' < "$api_key_path" 2>/dev/null || true)"
  fi
  case "$PRINT_KEY_MODE" in
    always) print_key_value=1 ;;
    never)  print_key_value=0 ;;
    auto)   if [ -t 1 ]; then print_key_value=1; fi ;;
  esac
  info ""
  info "=== Готово ==="
  info "  URL:          http://$HOST:$PORT"
  if [ -n "$api_key" ]; then
    if [ "$print_key_value" -eq 1 ]; then
      info "  API-ключ:     $api_key"
      info "                (файл: $api_key_path)"
    else
      info "  API-ключ:     $api_key_path"
      if [ "$PRINT_KEY_MODE" = "never" ]; then
        info "                (значение не печатается: --no-print-key)"
      else
        info "                (значение не печатается: вывод перенаправлен; используйте --print-key)"
      fi
    fi
  else
    info "  API-ключ:     будет создан при первом запуске сервера"
    info "                (файл: $api_key_path)"
  fi
  info "  Данные:       $data_dir"
  info "  Документация: $DOCS_URL"
  info ""
  info "Полезные команды:"
  case "$OS" in
    Linux)
      info "  synth service status   — статус сервиса"
      info "  synth service logs     — логи сервиса"
      info "  synth service stop     — остановить сервис"
      ;;
    Darwin)
      # На macOS `synth service` (systemd) недоступен — используется LaunchAgent.
      info "  synth --version                       — версия Synth"
      info "  launchctl print gui/$(id -u)/ru.itphx.synth  — статус LaunchAgent"
      info "  launchctl bootout gui/$(id -u)/ru.itphx.synth — остановить"
      ;;
    *)
      info "  synth --version        — версия Synth"
      ;;
  esac
  info "  synth update           — обновить Synth (self-update)"
  info ""
  info "Примечание: установщик исполняется дочерним процессом, поэтому в ТЕКУЩЕМ"
  info "шелле команда synth может быть ещё не видна. Перезапустите шелл (или"
  info "откройте новый) — PATH настраивается автоматически; в nvm-сценарии также"
  info "достаточно: source ~/.bashrc."
}

# --- проверка целостности самого установщика --------------------------------
# --sha256 <hex> / SYNTH_INSTALL_SHA256: сверяем sha256 файла, из которого
# исполняется установщик, ДО любых действий (установка, сервис, запись в профиль).
verify_installer_integrity() {
  [ -n "$SHA256_EXPECT" ] || return 0
  case "$SHA256_EXPECT" in
    *[!0-9a-fA-F]*)
      die "некорректный ожидаемый sha256: '$SHA256_EXPECT' (нужно 64 hex-символа)" ;;
  esac
  [ "${#SHA256_EXPECT}" -eq 64 ] || die "некорректный ожидаемый sha256: '$SHA256_EXPECT' (нужно 64 hex-символа)"
  local expected actual
  expected="$(printf '%s' "$SHA256_EXPECT" | tr 'A-F' 'a-f')"
  if [ ! -f "$0" ] || [ ! -r "$0" ]; then
    die "проверка --sha256/SYNTH_INSTALL_SHA256 возможна только при запуске из файла (сохраните скрипт на диск и запустите sh install.sh --sha256 <hex>)"
  fi
  actual="$(sha256_of_file "$0")" || die "нет инструмента для sha256 (sha256sum/shasum/openssl) — проверка целостности невозможна"
  if [ "$actual" != "$expected" ]; then
    die "sha256 установщика не совпал (ожидалось $expected, получено $actual)"
  fi
  info "sha256 установщика подтверждён."
}

verify_installer_integrity

# --- сохранение настроек существующего юнита/LaunchAgent ---------------------
read_existing_settings
if [ "$PORT_EXPLICIT" -eq 0 ] && [ -n "$SAVED_PORT" ]; then
  PORT="$SAVED_PORT"
fi
if [ -n "$SAVED_HOST" ]; then
  HOST="$SAVED_HOST"
fi

# Валидация порта (после применения сохранённого значения).
case "$PORT" in
  ''|*[!0-9]*) die "--port должен быть числом (получено: '$PORT')" ;;
esac
# Нормализуем ведущие нули (04300 → 4300), чтобы не трактовалось как восьмеричное.
PORT="${PORT#"${PORT%%[!0]*}"}"
[ -n "$PORT" ] || PORT=0
if [ "${#PORT}" -gt 5 ]; then
  die "--port должен быть в диапазоне 1..65535 (получено: $PORT)"
fi
PORT=$((10#$PORT))
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "--port должен быть в диапазоне 1..65535 (получено: $PORT)"

main "$@"
