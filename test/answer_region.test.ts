// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';

// A sandbox's region is the one the server answered (the cell it runs in), so passing box.region
// to later calls reaches that cell; a server that names none leaves the region the call named.

function answering(body: Record<string, unknown>) {
  return (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
}

describe('sandbox region', () => {
  it('is the region the server answered', async () => {
    const c = new Sandscale({ apiKey: 'k', fetch: answering({ id: 'sb', status: 'running', region: 'us1' }) });
    expect((await c.sandboxes.create({ template: 'builtin:base' })).region).toBe('us1');
    expect((await c.sandboxes.get('sb')).region).toBe('us1');
    expect((await c.sandboxes.get('sb', { region: 'us' })).region).toBe('us1');
  });

  it('is the region the call named when the server names none', async () => {
    const c = new Sandscale({ apiKey: 'k', fetch: answering({ id: 'sb', status: 'running' }) });
    expect((await c.sandboxes.get('sb', { region: 'eu' })).region).toBe('eu');
    expect((await c.sandboxes.get('sb')).region).toBeUndefined();
  });
});
