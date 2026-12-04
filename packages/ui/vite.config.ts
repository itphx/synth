import { defineConfig, type Plugin } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  renderServiceWorker,
  SW_BUILD_ID_PLACEHOLDER,
  SW_VERSION_PLACEHOLDER,
} from "./src/lib/service-worker.ts"

const BACKEND_URL = process.env.VITE_BACKEND_URL || "http://localhost:5000"
const PORT = parseInt(process.env.VITE_PORT || "5002", 10)

/** Корень исходников `@itphx/synth-shared` — для dev-режима (см. `devSharedAlias`). */
const SHARED_SRC = path.resolve(import.meta.dirname, "../shared/src")

/**
 * В dev UI резолвит `@itphx/synth-shared` из **исходников**, а не из `dist`.
 *
 * Почему: `scripts/dev.sh` перед стартом backend'а пересобирает пакеты, а
 * сборка `core`/`shared` начинается с `rm -rf dist`. Пока идёт такая сборка (и
 * после неё, если она упала), Vite не может разрешить импорты вида
 * `@itphx/synth-shared/types` — приложение показывает overlay «Failed to
 * resolve import» (наблюдалось при параллельной работе), а UI фактически
 * зависит от артефакта сборки, хотя ему нужен только код.
 *
 * В сборке (`command === "build"`) алиаса **нет**: прод берёт опубликованный
 * `dist` пакета (как и раньше), поэтому бандл и бюджет чанков не меняются.
 * Подпути (`types`/`config`/`i18n`/`schemas`/`utils`) — каталоги с `index.ts`,
 * `version` — файл `src/version.ts`; оба случая разрешаются штатно.
 */
function devSharedAlias(command: "build" | "serve"): Array<{ find: RegExp; replacement: string }> {
  if (command !== "serve") return []
  return [
    { find: /^@itphx\/synth-shared$/, replacement: path.resolve(SHARED_SRC, "index.ts") },
    { find: /^@itphx\/synth-shared\/(.+)$/, replacement: `${SHARED_SRC}/$1` },
  ]
}

/**
 * Идентификатор сборки (commit sha в CI; локально — git short sha, возможно с
 * `-dirty`). Пусто — неизвестен: PWA фоллбечится на сравнение semver.
 * Пробрасывается в бандл (`define`) и в имя кэша service worker.
 */
const BUILD_ID = (process.env.SYNTH_BUILD_ID ?? "").trim()

/**
 * Code-splitting бандла: до этого вся сборка была одним чанком ~2 МБ
 * (sourcemap 8 МБ), что плохо для кэширования и мобильного/PWA-трафика.
 * Вендоры разделяются по назначению, чтобы стабильные библиотеки
 * кэшировались отдельно от прикладного кода (который меняется в каждом релизе).
 */
const REACT_PACKAGES = new Set(["react", "react-dom", "scheduler"])

/** Мелкие спутники Radix/Base UI/Floating UI — держим вместе с примитивами. */
const UI_COMPANION_PACKAGES = new Set([
  "aria-hidden",
  "react-remove-scroll",
  "react-remove-scroll-bar",
  "react-style-singleton",
  "get-nonce",
  "use-callback-ref",
  "use-sidecar",
  "detect-node-es",
  "tabbable",
  "react-is",
])

const MARKDOWN_PACKAGES = new Set(["marked", "dompurify"])

/**
 * Подсветка кода (shiki), формулы (KaTeX) и диаграммы (Mermaid) грузятся
 * **лениво** (`lib/markdown/highlight.ts`, `lib/markdown/math.ts`,
 * `lib/markdown/mermaid.ts`) и в вендорные группы не попадают: иначе ядро,
 * движок oniguruma, wasm, все грамматики, KaTeX и — главное —
 * `beautiful-mermaid` с движком раскладки ELK сливаются в eager
 * `vendor-misc`, и ленивость теряется (чанк растёт с ~2.1 МБ до ~3.7 МБ,
 * mermaid тянется вместе с приложением, хотя нужен только при первом
 * блоке с диаграммой). Без группы rolldown делает под них отдельные
 * асинхронные чанки, которые грузятся при первом блоке кода / первой
 * формуле / первой диаграмме.
 *
 * Второй список — транзитивные зависимости shiki (`hast-util-to-html` и его
 * семейства): приложению они не нужны и тоже должны остаться в ленивых чанках.
 *
 * CodeMirror (`@codemirror/*`, `@lezer/*` и их спутники `style-mod`,
 * `w3c-keyname`, `crelt`) грузится только при открытии файла
 * (`components/chat/CodeEditor`): без исключения из групп редактор попадал в
 * eager `vendor-misc`, и ленивость терялась.
 */
const LAZY_VENDOR_FAMILIES = [
  "hast-",
  "mdast-",
  "micromark-",
  "unist-",
  "vfile",
  "character-entities",
  "stringify-entities",
  "property-information",
  "ccount",
  "comma-separated-tokens",
  "space-separated-tokens",
  "zwitch",
  "web-namespaces",
  "dequal",
  "devlop",
  "trim-lines",
]

/**
 * Пакеты, которые грузятся только по требованию (см. список семейств выше).
 *
 * `elkjs` и `entities` — транзитивные зависимости `beautiful-mermaid`
 * (движок раскладки ELK и декодирование HTML-сущностей): в браузерном
 * бандле их импортирует только mermaid (проверено по sourcemap), поэтому
 * они уезжают вместе с ним в ленивый чанк, а не в eager `vendor-misc`.
 */
const LAZY_VENDOR_PACKAGES = new Set([
  "katex",
  "beautiful-mermaid",
  "elkjs",
  "entities",
  // Транзитивные зависимости CodeMirror: нужны только редактору файла,
  // в eager `vendor-misc` им делать нечего.
  "style-mod",
  "w3c-keyname",
  "crelt",
])

function isLazyVendorPackage(pkg: string): boolean {
  if (pkg === "shiki" || pkg.startsWith("@shikijs/")) return true
  // CodeMirror (`@codemirror/*`, грамматики `@codemirror/lang-*`) и парсеры
  // `@lezer/*` грузятся только при открытии файла (`components/chat/CodeEditor`),
  // поэтому в вендорные группы не попадают — иначе ленивость теряется.
  if (pkg.startsWith("@codemirror/") || pkg.startsWith("@lezer/")) return true
  if (LAZY_VENDOR_PACKAGES.has(pkg)) return true
  return LAZY_VENDOR_FAMILIES.some((family) => pkg === family || pkg.startsWith(family))
}

/** Имя пакета по id модуля (`.../node_modules/<pkg>/...`, включая pnpm-путь). */
function packageNameFromId(id: string): string | null {
  const marker = "node_modules/"
  const index = id.lastIndexOf(marker)
  if (index === -1) return null
  const parts = id.slice(index + marker.length).split("/")
  if (!parts[0]) return null
  if (parts[0].startsWith("@")) {
    return parts[1] ? `${parts[0]}/${parts[1]}` : null
  }
  return parts[0]
}

/** Группа вендорного чанка для пакета. `null` — модуль не является вендором. */
function vendorGroupForPackage(pkg: string): string | null {
  // Ленивые вендоры (shiki) — вне групп: остаются в отдельных async-чанках.
  if (isLazyVendorPackage(pkg)) return null
  if (REACT_PACKAGES.has(pkg)) return "vendor-react"
  if (
    pkg.startsWith("@radix-ui/") ||
    pkg.startsWith("@base-ui/") ||
    pkg.startsWith("@floating-ui/") ||
    UI_COMPANION_PACKAGES.has(pkg)
  ) {
    return "vendor-ui"
  }
  if (pkg === "@remixicon/react") return "vendor-icons"
  if (MARKDOWN_PACKAGES.has(pkg)) return "vendor-markdown"
  return "vendor-misc"
}

/** `codeSplitting.groups[].name`: вендорные модули → отдельные чанки, свои — в entry. */
function vendorChunkName(id: string): string | null {
  const pkg = packageNameFromId(id)
  return pkg ? vendorGroupForPackage(pkg) : null
}

function resolveAllowedHosts(): true | string[] {
  const raw = process.env.VITE_ALLOWED_HOSTS
  if (!raw) return true
  const trimmed = raw.trim()
  if (trimmed === "true" || trimmed === "1") return true
  if (trimmed === "false" || trimmed === "0") return [".localhost", ".local"]
  return trimmed.split(",").map((h) => h.trim()).filter(Boolean)
}

/**
 * Подставляет реальную версию Synth и идентификатор сборки в собранный
 * service worker: имя кэша (`synth-shell-<version>[-<buildId>]`) должно
 * меняться при каждой сборке, иначе байты `/sw.js` идентичны и браузер не
 * увидит новую версию без ручной перезагрузки (а повторный деплой той же
 * semver оставит старый шелл в кэше).
 * Источник версии — `packages/shared/package.json` (синхронизирован с SYNTH_VERSION).
 */
function serviceWorkerVersionPlugin(): Plugin {
  return {
    name: "synth-service-worker-version",
    apply: "build",
    closeBundle() {
      const swPath = path.resolve(import.meta.dirname, "dist/sw.js")
      if (!existsSync(swPath)) return
      const source = readFileSync(swPath, "utf8")
      if (
        !source.includes(SW_VERSION_PLACEHOLDER) &&
        !source.includes(SW_BUILD_ID_PLACEHOLDER)
      ) {
        return
      }
      const pkg = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../shared/package.json"), "utf8"),
      ) as { version: string }
      writeFileSync(swPath, renderServiceWorker(source, { version: pkg.version, buildId: BUILD_ID }))
    },
  }
}

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), serviceWorkerVersionPlugin()],
  define: {
    // Сборка без SYNTH_BUILD_ID даёт пустую строку: PWA сравнивает semver.
    __SYNTH_BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(import.meta.dirname, "src") },
      ...devSharedAlias(command),
    ],
  },
  server: {
    host: process.env.VITE_HOST || "0.0.0.0",
    port: PORT,
    allowedHosts: resolveAllowedHosts(),
    proxy: {
      "/api":    { target: BACKEND_URL, changeOrigin: true },
      "/ws":     { target: BACKEND_URL, ws: true, changeOrigin: true },
      "/auth":   { target: BACKEND_URL, changeOrigin: true },
      "/admin":  { target: BACKEND_URL, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    rollupOptions: {
      output: {
        // Разделение по группам: вендоры по назначению (см. `vendorChunkName`) +
        // реестр тем отдельным чанком — он статически импортируется на старте, но
        // весит ~316 kB и меняется редко (кэш переживает релизы, entry остаётся
        // компактнее). Прикладной код остаётся в entry/ленивых чанках (`import()`
        // в App.tsx / RightPanel.tsx).
        codeSplitting: {
          groups: [
            { name: "themes", test: /[\\/]lib[\\/]theme[\\/]themes[\\/]/ },
            {
              name: vendorChunkName,
              // Имя группы — функция (`vendorChunkName`), поэтому отчёт бандлера
              // не может вывести его сам: `debugName` нужен для таймингов/диагностики.
              debugName: "vendor",
              test: /node_modules[\\/]/,
            },
          ],
        },
      },
    },
    // Порог предупреждения Vite поднят намеренно: реальный контроль размера держит
    // бюджет `scripts/bundle-budget.mjs` (`scripts/bundle-budget.json`), а порог Vite
    // нужен только чтобы старый долг (vendor-misc ~2.1 MB) не сыпал шумом в каждой
    // сборке. Новые аномалии ловит бюджет: чанк без бюджета > 500 kB — ошибка.
    chunkSizeWarningLimit: 2200,
  },
}))
