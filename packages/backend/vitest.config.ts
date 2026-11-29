import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: '@itphx/synth-backend',
    include: ['src/**/*.test.ts'],
    // ADR-096: локальный (ignored) `packages/backend/config.yaml` — dev-настройка
    // разработчика и может указывать `storage.backend: postgres`; тесты не должны
    // зависеть от окружения. Фиксируем файловый backend: контракт PG гоняется
    // отдельно (`@itphx/synth-storage-postgres`, `SYNTH_TEST_POSTGRES_DSN`).
    env: { SYNTH_STORAGE_BACKEND: 'file' },
    // Сборка managed-backend'а целиком внутри `it` (сборочные кейсы в
    // `routes/schedules.test.ts`, `*-matrix.test.ts`, `app-cors.test.ts`) не
    // укладывается в дефолтные 5 с под параллельной нагрузкой прогона: под
    // конкуренцией за CPU такой кейс упирается в бюджет, а не в логику.
    // Те же бюджеты уже подняты в соседних пакетах по той же причине
    // (`packages/core/vitest.config.ts`, `packages/executor/vitest.config.ts`).
    // Бюджет — на сборку/IO; ассерты не ослабляются.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
    },
  },
});
