// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// A box started from a snapshot is restoring until its /workspace is restored (technical-issue #27).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { END_RESTORE_FAILED, SANDBOX_RESTORING, Sandscale } from '../src/index.js';
import { MockServer } from './mock.js';

let api: MockServer;
beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

describe('restoring boxes', () => {
  it('reads the restoring status and the restore of a box', async () => {
    api.json('GET', '/api/v1/sandbox/instances/{}', 200, { id: 'sb-1', status: 'restoring', restore: { snapshot_id: 'snap-1', started_at: '2026-12-23T10:17:00Z' } });
    const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1' });
    const box = await c.sandboxes.get('sb-1');
    expect(box.status).toBe('restoring');
    expect(box.restore).toEqual({ snapshotId: 'snap-1', startedAt: new Date('2026-12-23T10:17:00Z') });
    expect([SANDBOX_RESTORING, END_RESTORE_FAILED]).toEqual(['sandbox_restoring', 'restore_failed']);
  });
});
