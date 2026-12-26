// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// notifyAfterSeconds reaches the exec route as notify_after_sec (0 included); left out, nothing is
// sent and the server's default applies.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer, send } from './mock.js';

let api: MockServer;

beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => {
  await api.stop();
});

describe('notifyAfterSeconds', () => {
  it('is sent by run, startCommand and fanOut', async () => {
    const bodies: Record<string, unknown>[] = [];
    api.on('POST', '/api/v1/sandbox/instances/{}/exec', (req, res) => {
      bodies.push(JSON.parse(req.body));
      send(res, 200, { run_id: 'r1', exit_code: 0, stdout: '', stderr: '' });
    });
    const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1', regionUrls: { us: api.url } });
    c.transport.sleep = async () => undefined;
    await c.sandboxes.run('a', 'make', { notifyAfterSeconds: 0 });
    await c.sandboxes.run('a', 'make');
    await c.sandboxes.startCommand('a', 'make', { notifyAfterSeconds: 120 });
    await c.parallel.fanOut([{ sandboxId: 'a', command: 'make' }], { notifyAfterSeconds: 300 });
    expect(bodies[0].notify_after_sec).toBe(0);
    expect('notify_after_sec' in bodies[1]).toBe(false);
    expect(bodies[2].notify_after_sec).toBe(120);
    expect(bodies[3].notify_after_sec).toBe(300);
  });
});
