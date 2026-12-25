// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// A box restoring its /workspace from a snapshot (technical-issue #27) and the calls that answer
// with an id while their work goes on (#28): create, snapshot and createMany wait on the id.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SANDBOX_RESTORING, Sandscale, SandscaleError } from '../src/index.js';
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

const restoring = { id: 'sb-1', status: 'restoring', restore: { snapshot_id: 'snap-1', started_at: '2026-12-23T10:17:00Z' } };

describe('restoring boxes (#27)', () => {
  it('create from a snapshot waits until the box is restored', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 202, restoring);
    let reads = 0;
    api.on('GET', '/api/v1/sandbox/instances/{}', (_req, res) => send(res, 200, ++reads < 3 ? restoring : { id: 'sb-1', status: 'running' }));
    const box = await client().sandboxes.create({ snapshotId: 'snap-1' });
    expect(box).toMatchObject({ id: 'sb-1', status: 'running' });
    expect(reads).toBe(3);
  });

  it('create with wait false returns the restoring box and its restore', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 202, restoring);
    const box = await client().sandboxes.create({ snapshotId: 'snap-1', wait: false });
    expect(box.status).toBe('restoring');
    expect(box.restore).toEqual({ snapshotId: 'snap-1', startedAt: new Date('2026-12-23T10:17:00Z') });
  });

  it('a failed restore throws with its reason', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 202, restoring);
    api.json('GET', '/api/v1/sandbox/instances/{}', 200, { id: 'sb-1', status: 'terminated', end_reason: 'restore_failed', end_summary: 'Ended: its /workspace could not be restored from the snapshot' });
    const err = await client().sandboxes.create({ snapshotId: 'snap-1' }).catch((e) => e);
    expect(err).toBeInstanceOf(SandscaleError);
    expect((err as SandscaleError).code).toBe('snapshot_restore_failed');
  });

  it('run asks a restoring box again after retry_after, then runs', async () => {
    let calls = 0;
    api.on('POST', '/api/v1/sandbox/instances/{}/exec', (_req, res) => {
      if (++calls < 3) return send(res, 409, errorBody(SANDBOX_RESTORING, 'still restoring', { detail: { retry_after_seconds: 5, snapshot_id: 'snap-1' } }));
      return send(res, 200, { exit_code: 0, stdout: 'ok\n', stderr: '' });
    });
    const r = await client().sandboxes.run('sb-1', ['true']);
    expect(r.exitCode).toBe(0);
    expect(calls).toBe(3);
  });
});

describe('answers with an id (#28)', () => {
  it('snapshot waits on the id until ready, with a key of its own', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/snapshot', 202, { id: 'sn-1', instance_id: 'sb-1', status: 'creating' });
    let reads = 0;
    api.on('GET', '/api/v1/sandbox/snapshots/{}', (_req, res) => send(res, 200, { id: 'sn-1', instance_id: 'sb-1', status: ++reads < 2 ? 'creating' : 'ready', size_bytes: 9 }));
    const snap = await client().sandboxes.snapshot('sb-1');
    expect(snap).toMatchObject({ id: 'sn-1', status: 'ready', sizeBytes: 9 });
    expect(api.requests[0]!.headers['idempotency-key']).toMatch(/^snapshot-[0-9a-f]{32}$/);
  });

  it('a snapshot that fails while waited on throws its failure', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/snapshot', 202, { id: 'sn-1', status: 'creating' });
    api.json('GET', '/api/v1/sandbox/snapshots/{}', 200, { id: 'sn-1', status: 'failed', failure: 'too_large' });
    const err = await client().sandboxes.snapshot('sb-1').catch((e) => e);
    expect((err as SandscaleError).code).toBe('snapshot_failed');
    expect((err as SandscaleError).message).toContain('too_large');
  });

  it('createMany reads an incomplete batch until every box started', async () => {
    api.json('POST', '/api/v1/sandbox/batches', 202, {
      batch_id: 'bt-1', count: 2, snapshot_id: 'snap-1', started: 0, failed: 0, starting: 2, complete: false,
      starts: [{ start_id: 'q1', state: 'dispatching' }, { start_id: 'q2', state: 'dispatching' }],
    });
    let reads = 0;
    api.on('GET', '/api/v1/sandbox/batches/{}', (_req, res) => send(res, 200, {
      batch_id: 'bt-1', count: 2,
      starts: ++reads < 2
        ? [{ id: 'q1', state: 'started', instance_id: 'sb-1' }, { id: 'q2', state: 'dispatching' }]
        : [{ id: 'q1', state: 'started', instance_id: 'sb-1' }, { id: 'q2', state: 'started', instance_id: 'sb-2' }],
    }));
    const b = await client().sandboxes.createMany({ snapshotId: 'snap-1', count: 2 });
    expect(b).toMatchObject({ batchId: 'bt-1', complete: true, started: 2, starting: 0, snapshotId: 'snap-1', sandboxIds: ['sb-1', 'sb-2'] });
    expect(api.requests[0]!.headers['idempotency-key']).toMatch(/^batch-[0-9a-f]{32}$/);
  });

  it('createMany with wait false returns the incomplete batch', async () => {
    api.json('POST', '/api/v1/sandbox/batches', 202, { batch_id: 'bt-1', count: 1, snapshot_id: 'snap-1', starting: 1, complete: false, starts: [{ start_id: 'q1', state: 'dispatching' }] });
    const b = await client().sandboxes.createMany({ snapshotId: 'snap-1', count: 1, wait: false });
    expect(b).toMatchObject({ complete: false, starting: 1 });
  });

  it('a caller key is sent as given', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, { id: 'sb-1', status: 'running' });
    await client().sandboxes.create({ snapshotId: 'snap-1', idempotencyKey: 'mine-1' });
    expect(api.requests[0]!.headers['idempotency-key']).toBe('mine-1');
  });
});
