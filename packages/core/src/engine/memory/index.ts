/**
 * ADR-160: баррел модуля памяти (`engine/memory/*`).
 */
export { MemoryProviderRegistry } from './providers.js';
export type { MemoryProviderInfo, MemoryProviderSource } from './providers.js';
export { resolveMemoryProvider } from './policy.js';
export type {
  MemoryProviderLookup,
  MemoryProviderResolution,
  MemoryProviderSourceKind,
} from './policy.js';
