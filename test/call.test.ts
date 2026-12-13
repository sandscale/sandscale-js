// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sandscale, operations, SandscaleError } from '../src/index.js';
import { MockServer } from './mock.js';

let api: MockServer;
beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

const client = () => new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1' });

describe('sandscale.call (the generated operation table)', () => {
  it('lists the operations of the Sandscale scope and no Keystone-only one', () => {
    const names = new Set(operations().map((o) => o.name));
    expect(names.has('sandbox_create')).toBe(true);
    expect(names.has('workspace_create')).toBe(true);
    expect(names.has('models_catalog_get')).toBe(false);
    expect(operations().find((o) => o.name === 'sandbox_terminate')?.confirm).toBe(true);
  });

  it('builds path, query, body and the organization from the table', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, { id: 'sb-1' });
    api.json('GET', '/api/v1/sandbox/instances/{}', 200, { id: 'sb-1', status: 'running' });
    api.json('GET', '/api/v1/sandbox/instances', 200, { data: [] });
    api.json('GET', '/api/v1/orgs/{}/workspaces/{}', 200, { id: 'ws-1' });
    const c = client();
    expect(await c.call('sandbox_create', { template_id: 'builtin:base', ttl_seconds: 600 }, { idempotencyKey: 'ax-call-0001' })).toEqual({ id: 'sb-1' });
    expect(JSON.parse(api.requests[0]!.body)).toEqual({ template_id: 'builtin:base', ttl_seconds: 600 });
    expect(api.requests[0]!.headers['idempotency-key']).toBe('ax-call-0001');
    await c.call('sandbox_get', { id: 'a/b c' });
    expect(api.requests[1]!.path).toBe('/api/v1/sandbox/instances/a%2Fb%20c');
    await c.call('sandbox_list', { status: 'running', limit: 5 });
    expect(Object.fromEntries(api.requests[2]!.query)).toEqual({ status: 'running', limit: '5' });
    await c.call('workspace_get', { wsID: 'ws-1' });
    expect(api.requests[3]!.path).toBe('/api/v1/orgs/org-1/workspaces/ws-1');
  });

  it('refuses an unknown operation, an unknown argument and a missing one before any request', async () => {
    const c = client();
    await expect(c.call('models_catalog_get')).rejects.toMatchObject({ code: 'unknown_operation' });
    await expect(c.call('sandbox_get', { id: 'x', nope: 1 })).rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect(c.call('sandbox_get', {})).rejects.toBeInstanceOf(SandscaleError);
    expect(api.requests).toHaveLength(0);
  });

  it('carries the server refusal as it is', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 402, { error: { code: 'vcpu_per_box_limit', message: 'too big', detail: { plan_limit: { upgrade_to: 'pro' } } } });
    await expect(client().call('sandbox_create', { cpu_count: 99 })).rejects.toMatchObject({ code: 'vcpu_per_box_limit', details: { plan_limit: { upgrade_to: 'pro' } } });
  });
});
