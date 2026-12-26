// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The Network service: every call against a mock answering the shapes
// the server documents, and an attacking test that no id, host, kind, scope or service can make a
// call reach another route.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigurationError, Sandscale } from '../src/index.js';
import { MockServer } from './mock.js';

let api: MockServer;

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1', regionUrls: { us: api.url } });
  c.transport.sleep = async () => undefined;
  return c;
}
const body = (i: number): Record<string, unknown> => JSON.parse(api.requests[i].body) as Record<string, unknown>;

beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => {
  await api.stop();
});

const BOX = {
  box: { kind: 'sandbox', id: 'sb-1', name: 'build', owner_user_id: 'u-1', service: 'sandboxes' },
  mode: 'allowlist',
  rules: [{ rule: 'allow github.com:443', host: 'github.com', ports: [443], from: { level: 'preset', source: 'preset github' } }],
  agent_hosts: [{ host: 'pypi.org', added_by: { kind: 'agent', id: 'a-1', name: 'Claude' }, added_at: '2026-12-20T00:00:00Z' }],
  enterprise: { mode: 'enforce', matched: [{ rule: 'deny *.example.net', effect: 'deny', would: false }] },
  removed: [{ rule: 'allow npmjs.org:443', limited_by: 'team', detail: 'team platform restricts' }],
  private_network: { available: true, id: 'p:pr-1', name: 'Payments', status: 'attached', scope: 'project', joined_at: '2026-12-20T02:00:00Z', members: 3, stopped: false },
  live: { revision: 4, applied_revision: 3, state: 'pending' },
  manage_url: '/network?box=sandbox:sb-1',
  refused_hosts: [{ host: 'pypi.org', port: 443, reason: 'not_in_allowlist', rule: 'not in allowlist', count: 3, last_at: '2026-12-20T01:00:00Z', why: 'pypi.org is not on the allowlist', next: 'ask an administrator' }],
};

describe('network reads', () => {
  it('reads a box with where each rule came from, and checks a host', async () => {
    api.json('GET', '/api/v1/network/boxes/{}/{}', 200, BOX);
    api.json('POST', '/api/v1/network/boxes/{}/{}/check', 200, { decision: 'deny', rule: 'deny *.example.net', level: 'enterprise', detail: 'enforced' });
    const c = client();
    const b = await c.network.box('sandbox', 'sb-1');
    expect(api.requests[0].path).toBe('/api/v1/network/boxes/sandbox/sb-1');
    expect(b.rules[0].from).toEqual({ level: 'preset', scope: undefined, kind: undefined, source: 'preset github' });
    expect(b.agentHosts[0]).toEqual({ host: 'pypi.org', addedBy: { kind: 'agent', id: 'a-1', name: 'Claude' }, addedAt: '2026-12-20T00:00:00Z' });
    expect(b.removed[0].limitedBy).toBe('team');
    expect(b.live).toEqual({ revision: 4, appliedRevision: 3, state: 'pending' });
    expect(b.enterprise.mode).toBe('enforce');
    expect(b.privateNetwork).toEqual({ available: true, id: 'p:pr-1', name: 'Payments', status: 'attached', scope: 'project', joinedAt: '2026-12-20T02:00:00Z', members: 3, stopped: undefined });
    expect(b.refusedHosts).toEqual([{ host: 'pypi.org', port: 443, reason: 'not_in_allowlist', rule: 'not in allowlist', count: 3, lastAt: '2026-12-20T01:00:00Z', why: 'pypi.org is not on the allowlist', next: 'ask an administrator' }]);
    expect(b.refusedHostsUnavailable).toBe(false);
    const d = await c.network.boxCheck('lease', 'l-1', 'x.example.net', 80);
    expect(api.requests[1].path).toBe('/api/v1/network/boxes/lease/l-1/check');
    expect(body(1)).toEqual({ host: 'x.example.net', port: 80 });
    expect(d).toEqual({ allowed: false, decision: 'deny', rule: 'deny *.example.net', level: 'enterprise', detail: 'enforced' });
  });

  it('reads the overview, effective ceiling, presets, agent hosts, traffic and people', async () => {
    for (const p of ['overview', 'effective', 'presets', 'agent-hosts', 'traffic', 'people', 'settings']) api.json('GET', `/api/v1/network/${p}`, 200, { ok: p });
    api.json('POST', '/api/v1/network/check', 200, { allowed: true });
    const c = client();
    await c.network.overview();
    await c.network.effective({ service: 'workspaces', project: 'p-1' });
    expect(api.requests[1].query.toString()).toBe('service=workspaces&project=p-1');
    await c.network.check('pypi.org', undefined, { service: 'sandboxes' });
    expect(body(2)).toEqual({ host: 'pypi.org' });
    expect(api.requests[2].query.get('service')).toBe('sandboxes');
    await c.network.presets();
    await c.network.agentHosts({ boxKind: 'sandbox', boxId: 'sb-1', limit: 20 });
    expect(api.requests[4].query.toString()).toBe('box_kind=sandbox&box_id=sb-1&limit=20');
    await c.network.traffic({ groupBy: 'day', from: '2026-12-01', to: '2026-12-20' });
    expect(api.requests[5].query.toString()).toBe('group_by=day&from=2026-12-01&to=2026-12-20');
    await c.network.people({ q: 'ada' });
    await c.network.settings.get();
    expect(api.requests.map((r) => r.route)).toEqual([
      'GET /api/v1/network/overview',
      'GET /api/v1/network/effective',
      'POST /api/v1/network/check',
      'GET /api/v1/network/presets',
      'GET /api/v1/network/agent-hosts',
      'GET /api/v1/network/traffic',
      'GET /api/v1/network/people',
      'GET /api/v1/network/settings',
    ]);
  });
});

describe('network writes', () => {
  it('sets and clears personal defaults, levels and a workspace', async () => {
    api.json('PUT', '/api/v1/me/network-defaults/{}', 200, { row: {} });
    api.json('DELETE', '/api/v1/me/network-defaults/{}', 204, undefined);
    api.json('PUT', '/api/v1/network/settings/org', 200, {});
    api.json('PUT', '/api/v1/network/settings/projects/{}', 200, {});
    api.json('DELETE', '/api/v1/network/settings/services/{}', 200, {});
    api.json('PUT', '/api/v1/orgs/{}/workspaces/{}/network', 200, { network: 'none' });
    api.json('PUT', '/api/v1/network/settings/people/{}', 200, {});
    const c = client();
    await c.network.defaults.set('sandboxes', { mode: 'allowlist', presets: ['github', 'npm'], hosts: ['api.example.com'] });
    expect(body(0)).toEqual({ format: 1, egress: { mode: 'allowlist', allow: { presets: ['github', 'npm'], hosts: [{ host: 'api.example.com' }] } } });
    await c.network.defaults.clear('workstations');
    expect(api.requests[1].path).toBe('/api/v1/me/network-defaults/workstations');
    await c.network.settings.set('org', undefined, { mode: 'allowlist', newBoxDefault: 'personal', boxOpenReverify: true });
    expect(body(2)).toEqual({ format: 1, egress: { mode: 'allowlist' }, new_box_default: 'personal', box_open_reverify: true });
    await c.network.settings.set('project', 'p-1', { kind: 'grant', mode: 'open_web' });
    expect(body(3)).toEqual({ kind: 'grant', document: { format: 1, egress: { mode: 'open_web' } } });
    await c.network.settings.clear('service', 'build_hosts');
    expect(api.requests[4].path).toBe('/api/v1/network/settings/services/build_hosts');
    await c.network.openWorkspace('ws-1');
    await c.network.closeWorkspace('ws-1');
    expect(api.requests[5].path).toBe('/api/v1/orgs/org-1/workspaces/ws-1/network');
    expect([body(5), body(6)]).toEqual([{ network: 'default' }, { network: 'none' }]);
    // The person level (#2497) takes the document itself, not a kind wrapper.
    await c.network.settings.set('person', 'u-2', { mode: 'none' });
    expect(body(7)).toEqual({ format: 1, egress: { mode: 'none' } });
  });
});

// Attacking test: a crafted id or host is one escaped segment, and a dot segment, unknown kind,
// level scope or service is refused before anything is sent. Mutation check: let `seg` pass '..'
// through, or `boxKind`/`service` accept any word, and these fail.
describe('network ids never reach another route', () => {
  it('escapes crafted ids as one segment', async () => {
    api.json('GET', '/api/v1/network/boxes/{}/{}', 200, BOX);
    const c = client();
    for (const id of ['../../settings/org', 'a/b', 'x?user=other', '%2e%2e']) {
      await c.network.box('sandbox', id);
      const r = api.requests[api.requests.length - 1];
      expect(r.route).toBe('GET /api/v1/network/boxes/{}/{}');
      expect([...r.query.keys()]).toEqual([]);
    }
  });

  it('refuses dot segments, unknown kinds, services and level scopes before sending', async () => {
    const c = client();
    const attempts: (() => Promise<unknown>)[] = [
      () => c.network.box('sandbox', '..'),
      () => c.network.box('sandbox', '.'),
      () => c.network.box('sandbox/../../settings' as never, 'x'),
      () => c.network.boxCheck('' as never, 'x', 'h'),
      () => c.network.settings.set('person', '..', { mode: 'none' }),
      () => c.network.settings.set('org', 'x', { mode: 'none' }),
      () => c.network.settings.clear('service', '../org'),
      () => c.network.defaults.clear('sandboxes/../../network/settings/org' as never),
      () => c.network.openWorkspace('..'),
      () => c.network.agentHosts({ boxKind: 'sandbox&box_kind=lease' as never }),
    ];
    for (const a of attempts) await expect(a()).rejects.toBeInstanceOf(ConfigurationError);
    expect(api.requests).toHaveLength(0);
  });
});
