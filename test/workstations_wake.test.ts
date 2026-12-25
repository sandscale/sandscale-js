// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// workstations.wake (technical-issue #41): the route answers 202 with state waking while the
// machine boots; wake reads the workstation until it is no longer waking.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer, send } from './mock.js';

let api: MockServer;
let sleeps: number[];

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1', regionUrls: { us: api.url } });
  c.transport.sleep = async (ms) => void sleeps.push(ms);
  return c;
}

beforeEach(async () => {
  api = await new MockServer().start();
  sleeps = [];
});
afterEach(async () => {
  await api.stop();
});

describe('workstations.wake', () => {
  it('waits while the workstation wakes and answers it running', async () => {
    let reads = 0;
    api.json('POST', '/api/v1/workstations/{}/wake', 202, { id: 'w1', state: 'waking' });
    api.on('GET', '/api/v1/workstations/{}', (_req, res) => {
      reads++;
      send(res, 200, { id: 'w1', state: reads < 2 ? 'waking' : 'running' });
    });
    const ws = await client().workstations.wake('w1');
    expect(ws.state).toBe('running');
    expect(reads).toBe(2);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it('answers the waking workstation without wait', async () => {
    api.json('POST', '/api/v1/workstations/{}/wake', 202, { id: 'w1', state: 'waking' });
    const ws = await client().workstations.wake('w1', { wait: false });
    expect(ws.state).toBe('waking');
  });
});
