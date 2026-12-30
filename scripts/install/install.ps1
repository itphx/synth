#Requires -Version 5.1
# ВАЖНО: файл хранится в UTF-8 БЕЗ BOM. С BOM `irm … | iex` падает на разборе
# ([CmdletBinding()]/param: BOM ломает первую строку и param перестаёт быть
# первым оператором script block). На Windows PowerShell 5.1 при запуске из
# файла (.\install.ps1) кириллица в сообщениях может отображаться некорректно —
# используйте one-liner (`irm … | iex`) или PowerShell 7+.
<#
.SYNOPSIS
    One-liner установщик Synth для Windows (npm-smart: Node.js + пакет + автозапуск).

.DESCRIPTION
    Раздаётся по URL и запускается одной командой:

        irm https://synth.itphx.ru/install.ps1 | iex

    Цель — установка Synth «в одну команду» без пререквизитов: пользователь не
    должен заранее ставить Node.js.

    Стратегия (npm-smart):
      1. Если Node.js >= 22 уже есть — используется он.
      2. Если нет — Node.js LTS ставится через winget (OpenJS.NodeJS.LTS).
      3. Затем `npm i -g @itphx/synth` (stable) или `@itphx/synth@beta`
         (канал beta — флаг -Beta или env SYNTH_INSTALL_CHANNEL=beta).
      4. Post-install: запуск инстанса + автозапуск (Scheduled Task «At log on»).
      5. Печать URL и API-ключа.

    Канал beta ставится из реестра Gitea через scoped-ключ --@itphx:registry
    (НЕ --registry — иначе транзитивные зависимости уйдут в Gitea и установка
    упадёт с 404). Реестр читается без токена.

    Параметры при `irm | iex` не передаются — флаги дублируются через env:
      SYNTH_INSTALL_CHANNEL       stable|beta (по умолчанию stable)
      SYNTH_INSTALL_PORT          порт сервера (по умолчанию 4300)
      SYNTH_INSTALL_NO_AUTOSTART  1/true/yes — не создавать автозапуск

    Идемпотентен: повторный запуск = переустановка/обновление без падения.

.PARAMETER Beta
    Установить beta-канал из реестра Gitea (вместо stable из npm).

.PARAMETER Port
    Порт сервера (по умолчанию 4300 — дефолт `synth serve`).

.PARAMETER NoAutostart
    Не создавать задачу автозапуска (и удалить существующую).

.PARAMETER NoStart
    Не запускать сервер после установки (подразумевает отсутствие автозапуска,
    как -NoAutostart, включая удаление существующей задачи).

.PARAMETER PrintKey
    Всегда печатать значение API-ключа (даже при перенаправленном выводе).

.PARAMETER NoPrintKey
    Никогда не печатать значение API-ключа (только путь к файлу).

.PARAMETER Help
    Показать справочную страницу и завершиться.

.EXAMPLE
    irm https://synth.itphx.ru/install.ps1 | iex
        Установка stable-канала одной командой.

.EXAMPLE
    $env:SYNTH_INSTALL_CHANNEL='beta'; irm https://synth.itphx.ru/install.ps1 | iex
        Установка beta-канала одной командой.

.EXAMPLE
    .\install.ps1 -Beta -Port 4400
        Установка beta-канала на порт 4400 (из файла, с параметрами).

.LINK
    https://docs.synth.itphx.ru/
#>
[CmdletBinding()]
param(
    [switch]$Beta,
    [int]$Port = 0,
    [switch]$NoAutostart,
    [switch]$NoStart,
    [switch]$PrintKey,
    [switch]$NoPrintKey,
    [switch]$Help
)

# --- константы -----------------------------------------------------------------
$PackageName   = '@itphx/synth'
$BetaRegistry  = 'https://git.itphx.ru/api/packages/itphx/npm'
$DefaultPort   = 4300          # дефолт `synth serve` (coreConfigSchema.port)
$MinNodeMajor  = 22            # engines: node >= 22 (@itphx/synth)
$TaskName      = 'Synth'       # имя Scheduled Task автозапуска
$DocsUrl       = 'https://docs.synth.itphx.ru/'

# --- вспомогательные функции ---------------------------------------------------
function Write-Step { param([string]$Message) Write-Host "== $Message" }
function Write-Info { param([string]$Message) Write-Host $Message }
function Write-Warn { param([string]$Message) Write-Warning $Message }

# Env-флаг в булевый вид: 1/true/yes/on — истина; 0/false/no/off/пусто — ложь.
function Test-EnvTruthy {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
    $v = $Value.Trim().ToLowerInvariant()
    return @('1', 'true', 'yes', 'on') -contains $v
}

# Мажор-версия node.exe (или $null, если не удалось определить).
function Get-NodeMajorVersion {
    param([string]$NodeExe)
    if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe)) { return $null }
    try {
        $output = (& $NodeExe --version 2>$null | Out-String).Trim()
        if ($output -match 'v(\d+)\.') { return [int]$Matches[1] }
    } catch { }
    return $null
}

# Найти node.exe с мажор-версией >= $MinMajor.
# Кандидаты: node в PATH, затем стандартные каталоги установки winget/MSI/nvm.
function Find-NodeGe {
    param([int]$MinMajor = 22)
    $candidates = New-Object System.Collections.Generic.List[string]
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { $candidates.Add($cmd.Source) }
    if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe')) }
    $pf86 = ${env:ProgramFiles(x86)}
    if ($pf86) { $candidates.Add((Join-Path $pf86 'nodejs\node.exe')) }
    if ($env:NVM_SYMLINK) { $candidates.Add((Join-Path $env:NVM_SYMLINK 'node.exe')) }
    if ($env:LOCALAPPDATA) { $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')) }
    foreach ($cand in $candidates) {
        $major = Get-NodeMajorVersion $cand
        if ($major -and $major -ge $MinMajor) { return $cand }
    }
    return $null
}

# Перечитать machine+user PATH из реестра в текущую сессию.
# Нужно после winget-установки: PATH на диске обновлён, а $env:Path — нет.
# Текущие пути сессии сохраняются; дубликаты убираются без учёта регистра.
function Update-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath    = [Environment]::GetEnvironmentVariable('Path', 'User')
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($source in @($env:Path, $machinePath, $userPath)) {
        if (-not $source) { continue }
        foreach ($p in ($source -split ';')) {
            $trimmed = $p.Trim()
            if (-not $trimmed) { continue }
            if ($seen.Add($trimmed)) { $parts.Add($trimmed) }
        }
    }
    if ($parts.Count -gt 0) { $env:Path = ($parts -join ';') }
}

# Каталог данных Synth — зеркалит resolveDataDir из @itphx/synth-shared/config:
#   SYNTH_DATA_DIR  >  SYNTH_HOME/data  >  user-дефолт (<home>/.local/share/synth)
# На Windows homeDir() = process.env.HOME || process.env.USERPROFILE.
function Get-SynthDataDir {
    if (Test-EnvTruthy $env:SYNTH_AUTH_DEBUG) {
        Write-Warn 'SYNTH_AUTH_DEBUG=true (dev-режим): dataDir = .\data, путь к API-ключу может отличаться от напечатанного.'
    }
    if ($env:SYNTH_DATA_DIR) { return $env:SYNTH_DATA_DIR }
    if ($env:SYNTH_HOME)     { return (Join-Path $env:SYNTH_HOME 'data') }
    # $home — readonly automatic-переменная PowerShell, имя не используем.
    $homeDir = $env:HOME
    if (-not $homeDir) { $homeDir = $env:USERPROFILE }
    if (-not $homeDir) { $homeDir = [Environment]::GetFolderPath('UserProfile') }
    if (-not $homeDir) { throw 'Не удалось определить домашний каталог (HOME/USERPROFILE).' }
    return (Join-Path $homeDir '.local\share\synth')
}

# Занят ли TCP-порт (на 127.0.0.1). Соединение с localhost на закрытый порт
# отклоняется мгновенно, поэтому таймаут не нужен.
function Test-PortListening {
    param([int]$Port)
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $client.Connect('127.0.0.1', $Port)
        return $true
    } catch {
        return $false
    } finally {
        if ($client) {
            try { $client.Close() } catch { }
        }
    }
}

# Отвечает ли на /health именно Synth (public route, без авторизации).
function Test-SynthHealthy {
    param([int]$Port)
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3
        return ($resp.StatusCode -eq 200)
    } catch {
        return $false
    }
}

# Справочная страница (-Help).
function Show-InstallHelp {
    $dataDir = $null
    try { $dataDir = Get-SynthDataDir } catch { $dataDir = '<не определён>' }
    $help = @"
Synth — установщик для Windows (npm-smart)

Запуск одной командой (параметры не передаются — используйте env):
  irm https://synth.itphx.ru/install.ps1 | iex

Запуск из файла (с параметрами):
  .\install.ps1 [-Beta] [-Port <порт>] [-NoAutostart] [-NoStart] [-PrintKey] [-NoPrintKey] [-Help]

Параметры:
  -Beta          установить beta-канал из реестра Gitea (вместо stable из npm)
  -Port <int>    порт сервера (по умолчанию $DefaultPort)
  -NoAutostart   не создавать задачу автозапуска (и удалить существующую)
  -NoStart       не запускать сервер после установки (подразумевает отсутствие автозапуска)
  -PrintKey      всегда печатать значение API-ключа
  -NoPrintKey    никогда не печатать значение API-ключа (только путь к файлу)
  -Help          показать эту справку

API-ключ: по умолчанию значение печатается только при выводе в терминал
(при перенаправленном выводе печатается путь к файлу).

Переменные окружения (для irm | iex, где параметры недоступны):
  SYNTH_INSTALL_CHANNEL       stable|beta  (по умолчанию stable)
  SYNTH_INSTALL_PORT          порт сервера (по умолчанию $DefaultPort)
  SYNTH_INSTALL_NO_AUTOSTART  1/true/yes — не создавать автозапуск

Что делает скрипт:
  1. Node.js >= ${MinNodeMajor}: если нет — ставит LTS через winget (OpenJS.NodeJS.LTS).
  2. npm i -g $PackageName (stable) либо $PackageName@beta (канал beta).
  3. Запускает инстанс: http://127.0.0.1:<порт> (host 127.0.0.1, только локально).
  4. Создаёт задачу автозапуска Scheduled Task «$TaskName» (при входе в систему).
  5. Печатает URL и API-ключ (в терминале — значение, при перенаправленном выводе — путь к файлу).

Каталог данных и ключ:
  данные:   $dataDir
  API-ключ: $dataDir\secrets\api-key  (создаётся сервером при первом запуске)

Установка/обновление идемпотентны: повторный запуск переустанавливает пакет.

Удаление:
  npm uninstall -g $PackageName
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:`$false

Документация: $DocsUrl
"@
    Write-Host $help
}

# ===============================================================================
# -Help: справка и выход (return, а не exit — exit убил бы сессию при irm | iex).
# ===============================================================================
if ($Help) {
    Show-InstallHelp
    return
}

# ===============================================================================
# Основная часть — в функции: при `irm | iex` скрипт исполняется в текущей
# области видимости, и без обёртки $ErrorActionPreference='Stop' и переменные
# установщика остались бы в сессии пользователя.
# ===============================================================================
function Invoke-SynthInstall {
    $ErrorActionPreference = 'Stop'

    # --- TLS 1.2/1.3 для PS 5.1 (irm по HTTPS на старых Windows может не включать их) ---
    # Tls12 есть не во всех .NET Framework — проверяем наличие; Tls13 добавляем
    # только если платформа его знает ([Net.SecurityProtocolType]::Tls13 иначе
    # бросил бы ошибку разбора), без ослабления: Tls12 остаётся в наборе.
    $tlsType = [Net.SecurityProtocolType]
    if ($tlsType) {
        $tlsNames = [Enum]::GetNames($tlsType)
        if ($tlsNames -contains 'Tls12') {
            $tlsProtocol = [Net.SecurityProtocolType]::Tls12
            if ($tlsNames -contains 'Tls13') {
                $tlsProtocol = $tlsProtocol -bor [Net.SecurityProtocolType]::Tls13
            }
            [Net.ServicePointManager]::SecurityProtocol = $tlsProtocol
        }
    }

# ===============================================================================
# Резолв настроек: параметры + env-дубли (для irm | iex).
# ===============================================================================

# Канал: флаг -Beta или SYNTH_INSTALL_CHANNEL=beta.
$channel = 'stable'
if ($Beta) {
    $channel = 'beta'
} else {
    $envChannel = $env:SYNTH_INSTALL_CHANNEL
    if ($envChannel) {
        $envChannel = $envChannel.Trim().ToLowerInvariant()
        if ($envChannel -eq 'beta') { $channel = 'beta' }
        elseif ($envChannel -ne 'stable') {
            throw "SYNTH_INSTALL_CHANNEL='$envChannel': допустимы только 'stable' или 'beta'."
        }
    }
}

# Порт: параметр -Port (> 0) или SYNTH_INSTALL_PORT, иначе дефолт.
$effectivePort = $DefaultPort
if ($Port -gt 0) {
    $effectivePort = $Port
} elseif ($env:SYNTH_INSTALL_PORT) {
    $parsedPort = 0
    if ([int]::TryParse($env:SYNTH_INSTALL_PORT.Trim(), [ref]$parsedPort)) {
        $effectivePort = $parsedPort
    } else {
        throw "SYNTH_INSTALL_PORT='$($env:SYNTH_INSTALL_PORT)': ожидалось целое число."
    }
}
if ($effectivePort -lt 1 -or $effectivePort -gt 65535) {
    throw "Порт $effectivePort вне диапазона 1..65535."
}

# Автозапуск: флаг -NoAutostart или SYNTH_INSTALL_NO_AUTOSTART.
$noAutostart = [bool]$NoAutostart
if (Test-EnvTruthy $env:SYNTH_INSTALL_NO_AUTOSTART) { $noAutostart = $true }

$noStart = [bool]$NoStart
# -NoStart подразумевает отсутствие автозапуска (как -NoAutostart).
if ($noStart) { $noAutostart = $true }

Write-Info "Synth installer (npm-smart, канал: $channel)"
Write-Info "  пакет:    $PackageName"
Write-Info "  порт:     $effectivePort"
Write-Info "  автозапуск: $(if ($noAutostart) { 'выключен' } else { 'включён' })"
Write-Info "  запуск:   $(if ($noStart) { 'пропущен (-NoStart)' } else { 'после установки' })"
Write-Host ''

# ===============================================================================
# Шаг 1. Node.js >= 22 (winget, если нет).
# ===============================================================================
Write-Step "Node.js >= $MinNodeMajor"
$NodeExe = Find-NodeGe $MinNodeMajor
if (-not $NodeExe) {
    Write-Info "Node.js >= $MinNodeMajor не найден — устанавливаю LTS через winget."
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
        throw @"
winget не найден — автоматически установить Node.js нечем.
Поставьте Node.js >= $MinNodeMajor вручную: https://nodejs.org/
и повторите запуск установщика.
"@
    }
    Write-Info 'winget install OpenJS.NodeJS.LTS ...'
    & winget install OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements -e
    if ($LASTEXITCODE -ne 0) {
        throw @"
winget не установил Node.js (код возврата $LASTEXITCODE).
Возможные причины: не подтверждено окно UAC (нужны права администратора),
нет сети или пакет уже установлен в нестандартном месте.
Поставьте Node.js >= $MinNodeMajor вручную: https://nodejs.org/
и повторите запуск установщика.
"@
    }
    # PATH на диске обновлён winget'ом, но текущая сессия его не видит —
    # перечитываем machine+user PATH из реестра.
    Update-SessionPath
    $NodeExe = Find-NodeGe $MinNodeMajor
    if (-not $NodeExe) {
        throw @"
Node.js >= $MinNodeMajor не найден после установки winget.
Проверьте вручную: node --version (ожидается >= v$MinNodeMajor).
Ссылка для ручной установки: https://nodejs.org/
"@
    }
}
$NodeMajor = Get-NodeMajorVersion $NodeExe
Write-Info "Node.js v$NodeMajor — $NodeExe"

# npm из того же каталога, что и node.exe (на Windows это npm.cmd).
$NodeDir = Split-Path -Parent $NodeExe
$NpmCmd = Join-Path $NodeDir 'npm.cmd'
if (-not (Test-Path -LiteralPath $NpmCmd)) {
    # Фолбэк: npm в PATH (после обновления сессийного PATH).
    $npmInPath = Get-Command npm -ErrorAction SilentlyContinue
    if ($npmInPath -and $npmInPath.Source) { $NpmCmd = $npmInPath.Source }
}
if (-not (Test-Path -LiteralPath $NpmCmd)) {
    throw "npm не найден рядом с node ($NpmCmd) и в PATH. Переустановите Node.js: https://nodejs.org/"
}

# ===============================================================================
# Шаг 2. npm prefix — user-level (%APPDATA%\npm), чтобы работал synth update.
# ===============================================================================
Write-Step 'npm prefix (user-level)'
if (-not $env:APPDATA) {
    throw 'Не удалось определить %APPDATA% — некуда ставить user-level npm prefix.'
}
$prefixRaw = $null
$prefixExit = 1
$prevEap = $ErrorActionPreference
try {
    # PS 5.1: при $ErrorActionPreference='Stop' запись npm в stderr даёт
    # NativeCommandError — временно переключаем на Continue и восстанавливаем.
    $ErrorActionPreference = 'Continue'
    $prefixRaw = (& $NpmCmd prefix -g 2>$null | Out-String).Trim()
    $prefixExit = $LASTEXITCODE
} catch {
    $prefixRaw = $null
} finally {
    $ErrorActionPreference = $prevEap
}
if ($prefixExit -ne 0 -or -not $prefixRaw) {
    throw "Не удалось определить npm prefix -g (код $prefixExit)."
}
# Нормализуем разделители и регистр для сравнения.
$npmPrefix = ($prefixRaw -replace '[/\\]+', '\').TrimEnd('\')
$expectedPrefix = (Join-Path $env:APPDATA 'npm').TrimEnd('\')
if ($npmPrefix -ine $expectedPrefix) {
    Write-Info "prefix '$npmPrefix' отличается от user-level '$expectedPrefix' — исправляю."
    & $NpmCmd config set prefix $expectedPrefix
    if ($LASTEXITCODE -ne 0) {
        throw "npm config set prefix завершился с кодом $LASTEXITCODE."
    }
    $npmPrefix = $expectedPrefix
    # Новый prefix-каталог должен быть в user PATH (иначе synth не найдётся в терминале).
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $pathParts = @()
    if ($userPath) { $pathParts = @($userPath -split ';' | Where-Object { $_ -ne '' }) }
    $already = $pathParts | Where-Object { $_.TrimEnd('\') -ieq $npmPrefix }
    if (-not $already) {
        [Environment]::SetEnvironmentVariable('Path', (@($pathParts) + $npmPrefix) -join ';', 'User')
        Write-Info "каталог '$npmPrefix' добавлен в user PATH (нужен новый терминал)."
    }
    Update-SessionPath
} else {
    Write-Info "prefix уже user-level: $npmPrefix"
}

# ===============================================================================
# Шаг 3. Установка пакета (stable или beta).
# ===============================================================================
Write-Step "установка $PackageName ($channel)"
if ($channel -eq 'beta') {
    # Только scoped-ключ --@itphx:registry, НЕ --registry: транзитивные зависимости
    # должны резолвиться из npm, иначе установка упадёт с 404 в реестре Gitea.
    & $NpmCmd i -g "$PackageName@beta" "--@itphx:registry=$BetaRegistry"
} else {
    & $NpmCmd i -g $PackageName
}
if ($LASTEXITCODE -ne 0) {
    throw "npm i -g $PackageName завершился с кодом $LASTEXITCODE."
}

# ===============================================================================
# Шаг 4. Проверка установки (synth --version).
# ===============================================================================
Write-Step 'проверка установки'
$SynthCmd = Join-Path $npmPrefix 'synth.cmd'
$CliJs = Join-Path $npmPrefix 'node_modules\@itphx\synth\dist\cli.js'
if (-not (Test-Path -LiteralPath $SynthCmd)) {
    throw "synth.cmd не найден по ожидаемому пути $SynthCmd — установка не удалась."
}
$synthVersion = $null
try {
    $synthVersion = (& $SynthCmd --version 2>$null | Out-String).Trim()
} catch { }
if (-not $synthVersion) {
    # Фолбэк: запустить cli.js напрямую через node (shim может зависеть от PATH).
    try {
        $synthVersion = (& $NodeExe $CliJs --version 2>$null | Out-String).Trim()
    } catch { }
}
if (-not $synthVersion) {
    throw "synth --version не вернул версию — установка пакета некорректна."
}
Write-Info "Synth v$synthVersion установлен."

# ===============================================================================
# Шаг 5. Каталог данных и путь к API-ключу.
# ===============================================================================
$dataDir = Get-SynthDataDir
$apiKeyPath = Join-Path $dataDir 'secrets\api-key'
$logsDir = Join-Path $dataDir 'logs'

# ===============================================================================
# Шаг 6. Запуск инстанса (с проверкой занятости порта и идемпотентностью).
# ===============================================================================
$serverRunning = $false
if ($noStart) {
    Write-Step 'запуск пропущен (-NoStart)'
    Write-Info 'Сервер не запущен. Запуск вручную: synth serve'
} else {
    Write-Step "запуск сервера (порт $effectivePort)"
    if (Test-PortListening $effectivePort) {
        if (Test-SynthHealthy $effectivePort) {
            Write-Info "Synth уже запущен на порту $effectivePort — пропускаю запуск."
            $serverRunning = $true
        } else {
            Write-Warn "Порт $effectivePort занят другим процессом — сервер не запускаю."
            Write-Warn "Укажите другой порт: -Port <порт> или SYNTH_INSTALL_PORT=<порт>."
        }
    } else {
        New-Item -ItemType Directory -Path $logsDir -Force | Out-Null
        $outLog = Join-Path $logsDir 'synth.out.log'
        $errLog = Join-Path $logsDir 'synth.err.log'
        # synth serve: host 127.0.0.1 (только локальный доступ), порт из настроек.
        $proc = Start-Process -FilePath $SynthCmd `
            -ArgumentList "serve --port $effectivePort --host 127.0.0.1" `
            -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $outLog -RedirectStandardError $errLog
        Write-Info "Synth запускается (PID $($proc.Id))..."

        # Ждём готовности (/health) до 30 с; процесс мог упасть на старте.
        $deadline = (Get-Date).AddSeconds(30)
        $healthy = $false
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 500
            if ($proc.HasExited) { break }
            if (Test-SynthHealthy $effectivePort) { $healthy = $true; break }
        }
        if ($healthy) {
            $serverRunning = $true
            Write-Info "Synth работает: http://127.0.0.1:$effectivePort"
        } elseif ($proc.HasExited) {
            Write-Warn "Процесс Synth завершился на старте (код $($proc.ExitCode))."
            if (Test-Path -LiteralPath $errLog) {
                Write-Warn 'Последние строки лога ошибок:'
                Get-Content -LiteralPath $errLog -Tail 15 | ForEach-Object { Write-Host "  $_" }
            }
        } else {
            Write-Warn "Сервер не ответил на /health за 30 с. Смотрите логи: $logsDir"
        }
    }
}

# ===============================================================================
# Шаг 7. Автозапуск (Scheduled Task «At log on»), fallback — предупреждение.
# ===============================================================================
if ($noAutostart) {
    Write-Step 'автозапуск отключён'
    try {
        $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($existing) {
            # CDXML-командлеты ScheduledTasks пишут ошибку как не-терминирующую и
            # игнорируют $ErrorActionPreference='Stop' — проверяем результат явно.
            $unregErr = $null
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false `
                -ErrorAction SilentlyContinue -ErrorVariable unregErr | Out-Null
            if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
                $reason = if ($unregErr -and $unregErr.Count -gt 0) { $unregErr[0].Exception.Message } else { 'задача всё ещё существует' }
                throw $reason
            }
            Write-Info "Задача '$TaskName' удалена (если была)."
        }
    } catch {
        Write-Warn "Не удалось удалить задачу '$TaskName': $($_.Exception.Message)"
    }
} else {
    Write-Step "автозапуск при входе (Scheduled Task '$TaskName')"
    try {
        # Запуск synth.cmd напрямую через cmd.exe /c — без сборки PowerShell
        # -Command из пути (инъекция через кавычки в пути) и без
        # -ExecutionPolicy Bypass. Путь в двойных кавычках (пробелы в %APPDATA%:
        # ""…" serve …" — внешние кавычки требует cmd /c для строки с кавычками);
        # аргументы — только числовой порт и фиксированный host.
        $taskArguments = "/c `"`"$SynthCmd`" serve --port $effectivePort --host 127.0.0.1`""
        $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument $taskArguments
        # Триггер — только для текущего пользователя: «At log on» без -User
        # означает вход любого пользователя и требует прав администратора
        # (иначе Register-ScheduledTask → «Отказано в доступе»).
        $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
        # CDXML-командлеты ScheduledTasks пишут ошибку как не-терминирующую и
        # игнорируют $ErrorActionPreference='Stop' — проверяем результат явно.
        $regErr = $null
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
            -Description 'Synth — локальный сервер (запуск при входе пользователя)' -Force `
            -ErrorAction SilentlyContinue -ErrorVariable regErr | Out-Null
        if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
            $reason = if ($regErr -and $regErr.Count -gt 0) { $regErr[0].Exception.Message } else { 'задача не найдена после регистрации' }
            throw $reason
        }
        Write-Info "Задача '$TaskName' зарегистрирована (запуск при входе в систему)."
    } catch {
        # Task Scheduler может быть недоступен (нет прав) — не валим установку.
        Write-Warn "Не удалось зарегистрировать задачу '$TaskName': $($_.Exception.Message)"
        Write-Warn 'Автозапуск не создан. Сервер можно запустить вручную: synth serve'
    }
}

# ===============================================================================
# Шаг 8. Финальный вывод: URL, API-ключ, как остановить/удалить, документация.
# ===============================================================================
Write-Host ''
Write-Info 'Готово.'
Write-Info "  URL:       http://127.0.0.1:$effectivePort"

# Ключ создаётся сервером при первом запуске; читаем, если сервер уже отработал.
$apiKey = $null
if (Test-Path -LiteralPath $apiKeyPath) {
    $apiKey = (Get-Content -LiteralPath $apiKeyPath -Raw -ErrorAction SilentlyContinue)
    if ($apiKey) { $apiKey = $apiKey.Trim() } else { $apiKey = $null }
}
# По умолчанию значение печатается только при выводе в терминал; при
# перенаправленном выводе — путь к файлу (-PrintKey/-NoPrintKey меняют).
$printKeyValue = $false
if ($NoPrintKey) {
    $printKeyValue = $false
} elseif ($PrintKey) {
    $printKeyValue = $true
} elseif (-not [Console]::IsOutputRedirected) {
    $printKeyValue = $true
}
if ($apiKey) {
    if ($printKeyValue) {
        Write-Info "  API-ключ:  $apiKey"
    } else {
        Write-Info "  API-ключ:  $apiKeyPath"
        if ($NoPrintKey) {
            Write-Info '             (значение не печатается: -NoPrintKey)'
        } else {
            Write-Info '             (значение не печатается: вывод перенаправлен; используйте -PrintKey)'
        }
    }
} else {
    Write-Info "  API-ключ:  будет создан при первом запуске сервера."
}
Write-Info "  файл ключа: $apiKeyPath"
Write-Info "  данные:     $dataDir"
if (-not $noStart -and -not $serverRunning) {
    Write-Info '  сервер НЕ запущен (см. предупреждения выше).'
}
Write-Host ''
Write-Info 'Как остановить:'
Write-Info '  - закрыть окно/процесс synth, либо'
Write-Info "  - отключить автозапуск: Unregister-ScheduledTask -TaskName $TaskName -Confirm:`$false"
Write-Info 'Как удалить:'
Write-Info "  npm uninstall -g $PackageName"
Write-Info "  Unregister-ScheduledTask -TaskName $TaskName -Confirm:`$false"
Write-Info "Документация: $DocsUrl"
}

Invoke-SynthInstall
