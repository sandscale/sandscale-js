// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Many sandboxes from one snapshot: sandboxes.createMany.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConflictError, RateLimitError, Sandscale, SandscaleError } from '../src/index.js';
import { MockServer, errorBody, send } from './mock.js';

let api: MockServer;

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1' });
  c.transport.sleep = async () => undefined;
  return c;
}

beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

describe('sandboxes.createMany', () => {
  it('sends the snapshot, the count and the start fields and reads every box in order', async () => {
    api.json('POST', '/api/v1/sandbox/batches', 202, {
      batch_id: 'bt-1',
      count: 3,
      depth: 0,
      snapshot_id: 'snap-1',
      started: 2,
      failed: 1,
      starts: [
        { start_id: 'q1', id: 'q1', state: 'started', sandbox_id: 'sb-1', instance_id: 'sb-1', start: 'warm' },
        { start_id: 'q2', id: 'q2', state: 'started', sandbox_id: 'sb-2', instance_id: 'sb-2', start: 'cold' },
        { start_id: 'q3', id: 'q3', state: 'failed', error_code: 'plan_limit', error_message: "the plan's boxes are in use" },
      ],
    });
    const b = await client().sandboxes.createMany({ snapshotId: 'snap-1', count: 3, name: 'shard', timeoutSeconds: 600 });
    expect(JSON.parse(api.requests[0].body)).toEqual({ count: 3, snapshot_id: 'snap-1', name: 'shard', ttl_seconds: 600 });
    expect(b).toMatchObject({ batchId: 'bt-1', count: 3, depth: 0, snapshotId: 'snap-1', started: 2, failed: 1, sandboxIds: ['sb-1', 'sb-2'] });
    expect(b.starts[0]).toEqual({ startId: 'q1', sandboxId: 'sb-1', state: 'started', errorCode: undefined, errorMessage: undefined, start: 'warm' });
    expect(b.starts[2]).toMatchObject({ startId: 'q3', state: 'failed', errorCode: 'plan_limit', sandboxId: undefined });
  });

  it('needs a snapshot and sends nothing without one', async () => {
    const err = await client().sandboxes.createMany({ count: 2 }).catch((e) => e);
    expect(err).toBeInstanceOf(SandscaleError);
    expect(api.requests).toHaveLength(0);
  });

  it('refuses a whole batch with the server code, retried only with its own key', async () => {
    api.on('POST', '/api/v1/sandbox/batches', (_req, res) =>
      send(res, 429, errorBody('snapshot_batches_busy', 'try again in a minute', { detail: { retry_after_seconds: 60 } })),
    );
    const busy = await client().sandboxes.createMany({ snapshotId: 'snap-1', count: 8 }).catch((e) => e);
    expect(busy).toBeInstanceOf(RateLimitError);
    expect((busy as RateLimitError).code).toBe('snapshot_batches_busy');
    expect((busy as RateLimitError).retryAfterMs).toBe(60_000);
    const keys = api.requests.map((r) => r.headers['idempotency-key']);
    expect(keys[0]).toMatch(/^batch-[0-9a-f]{32}$/);
    expect(new Set(keys).size).toBe(1);

    api.on('POST', '/api/v1/sandbox/batches', (_req, res) => send(res, 409, errorBody('snapshot_not_ready', 'the snapshot is not ready (creating)')));
    const notReady = await client().sandboxes.createMany({ snapshotId: 'snap-1', count: 2 }).catch((e) => e);
    expect(notReady).toBeInstanceOf(ConflictError);
    expect((notReady as SandscaleError).code).toBe('snapshot_not_ready');
  });
});
