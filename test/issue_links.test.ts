// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer, send } from './mock.js';

describe('issue links', () => {
  let api: MockServer;
  let c: Sandscale;
  beforeAll(async () => {
    api = await new MockServer().start();
    c = new Sandscale({ apiKey: 'k', baseUrl: api.url, maxRetries: 0 });
  });
  afterAll(async () => api.stop());

  it('lists trackers, links, lists and unlinks', async () => {
    const seen: string[] = [];
    let body: unknown;
    api.on('GET', '/api/v1/sandbox/issue-trackers', (_req, res) => send(res, 200, { connections: [{ provider: 'linear', connection_id: 'ws1', name: 'Acme', url: 'https://linear.app/acme' }] }));
    api.on('POST', '/api/v1/sandbox/issue-links', (req, res) => {
      body = JSON.parse(req.body);
      send(res, 201, { id: 'l1', issue_key: 'ENG-1', comment_state: 'posted' });
    });
    api.on('GET', '/api/v1/sandbox/issue-links', (req, res) => {
      seen.push(req.query.toString());
      send(res, 200, { links: [{ id: 'l1' }] });
    });
    api.on('DELETE', '/api/v1/sandbox/issue-links/{}', (_req, res) => send(res, 204, undefined));
    expect((await c.sandboxes.issueTrackers())[0]?.connection_id).toBe('ws1');
    const l = await c.sandboxes.linkIssue('ENG-1', 'run', 'r1', { provider: 'linear' });
    expect(l.comment_state).toBe('posted');
    expect(body).toEqual({ issue: 'ENG-1', target_kind: 'run', target_id: 'r1', provider: 'linear' });
    expect(await c.sandboxes.issueLinks({ targetKind: 'run', targetId: 'r1' })).toHaveLength(1);
    expect(seen[0]).toBe('target_kind=run&target_id=r1');
    await c.sandboxes.unlinkIssue('l1');
  });
});
