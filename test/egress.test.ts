// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer } from './mock.js';

let api: MockServer;

beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => {
  await api.stop();
});

function client(): Sandscale {
  return new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1', regionUrls: { us: api.url } });
}

it('reads and writes the egress policy, a project policy and the effective rules', async () => {
  api
    .json('GET', '/api/v1/sandbox/policy/egress', 200, {
      mode: 'enforce', presets: ['npm'], revision: 3, apply_to: { sandboxes: true, workspaces: true },
      rules: [{ action: 'allow', kind: 'host', value: 'github.com', ports: [22, 443] }],
    })
    .json('PUT', '/api/v1/sandbox/policy/egress', 200, {
      mode: 'enforce', presets: [], rules: [], revision: 4, apply_to: { sandboxes: true, workspaces: false },
      running_sandboxes: { updated: 2, restart_needed: 1 },
    })
    .json('GET', '/api/v1/sandbox/policy/egress/projects/{}', 200, {
      project_id: 'p1', presets: [], rules: [], inert_rules: [{ action: 'allow', kind: 'host', value: 'gitlab.com' }], revision: 1,
    })
    .json('PUT', '/api/v1/sandbox/policy/egress/projects/{}', 200, { project_id: 'p1', presets: [], rules: [], inert_rules: [], revision: 2 })
    .json('GET', '/api/v1/sandbox/policy/egress/effective', 200, {
      mode: 'enforce', apply_to: { sandboxes: true, workspaces: true }, project_id: 'p1', rules: [{ action: 'deny', kind: 'host', value: 'x.example.com' }], revision: 4,
    });
  const c = client();
  const p = await c.egress.get();
  expect(p.mode).toBe('enforce');
  expect(p.rules[0].ports).toEqual([22, 443]);
  expect(p.applyTo.workspaces).toBe(true);

  const out = await c.egress.set({ mode: 'enforce', applyTo: { sandboxes: true, workspaces: false } }, { revision: 3, elevation: 'elv' });
  expect(out.revision).toBe(4);
  expect(out.runningSandboxes).toEqual({ updated: 2, paused: undefined, stopped: undefined, restartNeeded: 1 });
  const put = api.requests.find((r) => r.method === 'PUT')!;
  expect(JSON.parse(put.body)).toEqual({ mode: 'enforce', presets: [], rules: [], apply_to: { sandboxes: true, workspaces: false }, revision: 3 });
  expect(put.headers['x-keystone-elevation']).toBe('elv');

  const proj = await c.egress.project('p1');
  expect(proj.inertRules).toHaveLength(1);
  await c.egress.setProject('p1', { rules: [{ action: 'deny', kind: 'host', value: 'x.example.com' }] });
  const projPut = api.requests.filter((r) => r.method === 'PUT')[1];
  expect(projPut.path).toBe('/api/v1/sandbox/policy/egress/projects/p1');
  expect(JSON.parse(projPut.body)).not.toHaveProperty('mode');
  expect(projPut.headers['x-keystone-elevation']).toBeUndefined();

  const eff = await c.egress.effective('p1');
  expect(eff.projectId).toBe('p1');
  expect(api.requests.at(-1)!.query.get('project_id')).toBe('p1');
});
