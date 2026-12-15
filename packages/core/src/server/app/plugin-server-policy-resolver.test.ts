/**
 * ADR-090 Ф7: standalone-резолвер серверной политики плагинов.
 *
 * Без подключения к удалённому серверу политика **не применима** (`null`, поле
 * `serverPolicy` в API не отдаётся). При подключённом сервере — политика
 * сервера (или `undefined` → `'unverified'`, если сервер недоступен/старый).
 */
import { describe, expect, it, vi } from 'vitest';
import type { PluginServerPolicy } from '@itphx/synth-shared';

import type { RemoteConnection } from '../../remote/connection.js';
import { createServerPluginPolicyResolver } from '../app.js';

function connectionWith(
  client: RemoteConnection['client'],
  policy: PluginServerPolicy | undefined,
): { connection: Pick<RemoteConnection, 'client' | 'refreshPluginPolicy'>; refresh: ReturnType<typeof vi.fn> } {
  const refresh = vi.fn(async () => policy);
  return {
    connection: {
      client,
      refreshPluginPolicy: refresh as unknown as RemoteConnection['refreshPluginPolicy'],
    },
    refresh,
  };
}

describe('createServerPluginPolicyResolver (standalone, гибрид)', () => {
  it('нет connection.client → null, refresh не вызывается', async () => {
    const { connection, refresh } = connectionWith(null, { mode: 'allowlist', allow: [] });
    const resolver = createServerPluginPolicyResolver(connection);
    expect(await resolver()).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('подключённый сервер → отдаёт политику сервера', async () => {
    const policy: PluginServerPolicy = { mode: 'allowlist', allow: ['demo-plugin'] };
    const { connection } = connectionWith({} as RemoteConnection['client'], policy);
    const resolver = createServerPluginPolicyResolver(connection);
    expect(await resolver()).toEqual(policy);
  });

  it('подключённый, но недоступный/старый сервер → undefined (unverified)', async () => {
    const { connection } = connectionWith({} as RemoteConnection['client'], undefined);
    const resolver = createServerPluginPolicyResolver(connection);
    expect(await resolver()).toBeUndefined();
  });
});
