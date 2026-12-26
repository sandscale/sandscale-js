// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The routes this SDK calls. The test fails when the server stops mounting one of them (checked
// only where SANDSCALE_ROUTE_INVENTORY names the server's route inventory, see inventory.ts), or
// when the SDK calls a route not listed here.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer, send, sse } from './mock.js';
import { hasInventory, mountedRoutes } from './inventory.js';

export const ROUTES = [
  'GET /api/v1/regions',
  'POST /api/v1/sandbox/code/tasks',
  'GET /api/v1/sandbox/code/tasks/{}',
  'POST /api/v1/sandbox/code/search',
  'GET /api/v1/sandbox/code/policy',
  'PUT /api/v1/sandbox/code/policy',
  'POST /api/v1/sandbox/instances',
  'GET /api/v1/sandbox/instances',
  'GET /api/v1/sandbox/activity',
  'GET /api/v1/sandbox/compute-activity',
  'GET /api/v1/sandbox/instances/{}/network',
  'POST /api/v1/sandbox/instances/{}/network/hosts',
  'DELETE /api/v1/sandbox/instances/{}/network/hosts/{}',
  'GET /api/v1/sandbox/instances/{}',
  'DELETE /api/v1/sandbox/instances/{}',
  'POST /api/v1/sandbox/instances/{}/pause',
  'POST /api/v1/sandbox/instances/{}/resume',
  'POST /api/v1/sandbox/instances/{}/keep-awake',
  'POST /api/v1/sandbox/instances/{}/prepare',
  'POST /api/v1/sandbox/instances/{}/snapshot',
  'GET /api/v1/sandbox/instances/{}/snapshots',
  'POST /api/v1/sandbox/instances/{}/fork',
  'GET /api/v1/sandbox/forks/{}',
  'POST /api/v1/sandbox/instances/{}/exec',
  'POST /api/v1/sandbox/instances/{}/exec/batch',
  'GET /api/v1/sandbox/instances/{}/exec/batch/{}',
  'GET /api/v1/sandbox/runs/{}',
  'GET /api/v1/sandbox/instances/{}/logs',
  'PUT /api/v1/sandbox/instances/{}/files',
  'GET /api/v1/sandbox/instances/{}/files',
  'POST /api/v1/sandbox/instances/{}/timeout',
  'GET /api/v1/sandbox/instances/{}/files/stat',
  'DELETE /api/v1/sandbox/instances/{}/files',
  'POST /api/v1/sandbox/instances/{}/files/rename',
  'POST /api/v1/sandbox/instances/{}/files/mkdir',
  'POST /api/v1/sandbox/instances/{}/project',
  'GET /api/v1/sandbox/instances/{}/forks',
  'GET /api/v1/sandbox/instances/{}/metrics',
  'GET /api/v1/sandbox/instances/{}/runs',
  'DELETE /api/v1/sandbox/runs/{}',
  'POST /api/v1/sandbox/instances/{}/ports',
  'POST /api/v1/sandbox/instances/{}/ports/{}/preview-links',
  'POST /api/v1/sandbox/volumes',
  'GET /api/v1/sandbox/volumes',
  'GET /api/v1/sandbox/integrations/discord/connections',
  'GET /api/v1/sandbox/integrations/discord/guilds/{}/channels',
  'POST /api/v1/sandbox/integrations/discord/messages',
  'GET /api/v1/sandbox/volumes/{}',
  'DELETE /api/v1/sandbox/volumes/{}',
  'POST /api/v1/sandbox/instances/{}/volumes',
  'GET /api/v1/sandbox/instances/{}/volumes',
  'POST /api/v1/sandbox/instances/{}/volumes/{}/commit',
  'DELETE /api/v1/sandbox/instances/{}/volumes/{}',
  'POST /api/v1/sandbox/instances/{}/caches/restore',
  'POST /api/v1/sandbox/instances/{}/caches/save',
  'GET /api/v1/sandbox/caches',
  'DELETE /api/v1/sandbox/caches/{}',
  'GET /api/v1/orgs/{}/workspaces',
  'GET /api/v1/orgs/{}/workspaces/{}',
  'POST /api/v1/orgs/{}/workspaces/{}/start',
  'POST /api/v1/orgs/{}/workspaces/{}/stop',
  'GET /api/v1/orgs/{}/workspaces/{}/connect',
  'GET /api/v1/orgs/{}/build/pools',
  'POST /api/v1/orgs/{}/build/pools/{}/leases',
  'GET /api/v1/orgs/{}/build/leases',
  'GET /api/v1/orgs/{}/build/leases/{}',
  'POST /api/v1/orgs/{}/build/leases/{}/release',
  'POST /api/v1/orgs/{}/build/leases/{}/ssh/certificate',
  'GET /api/v1/sandbox/webhooks',
  'POST /api/v1/sandbox/webhooks',
  'GET /api/v1/sandbox/webhooks/{}',
  'GET /api/v1/sandbox/webhooks/event-types',
  'DELETE /api/v1/sandbox/webhooks/{}',
  'POST /api/v1/sandbox/webhooks/{}/rotate-secret',
  'POST /api/v1/sandbox/webhooks/{}/test',
  'GET /api/v1/sandbox/webhooks/{}/deliveries',
  'POST /api/v1/sandbox/webhooks/{}/deliveries/{}/redeliver',
  'GET /api/v1/network/overview',
  'GET /api/v1/network/effective',
  'POST /api/v1/network/check',
  'GET /api/v1/network/presets',
  'GET /api/v1/network/boxes/{}/{}',
  'POST /api/v1/network/boxes/{}/{}/check',
  'GET /api/v1/network/agent-hosts',
  'GET /api/v1/network/traffic',
  'GET /api/v1/network/people',
  'GET /api/v1/me/network-defaults',
  'PUT /api/v1/me/network-defaults/{}',
  'DELETE /api/v1/me/network-defaults/{}',
  'GET /api/v1/network/settings',
  'PUT /api/v1/network/settings/org',
  'DELETE /api/v1/network/settings/org',
  'PUT /api/v1/network/settings/services/{}',
  'DELETE /api/v1/network/settings/services/{}',
  'PUT /api/v1/network/settings/projects/{}',
  'DELETE /api/v1/network/settings/projects/{}',
  'PUT /api/v1/network/settings/teams/{}',
  'DELETE /api/v1/network/settings/teams/{}',
  'PUT /api/v1/network/settings/people/{}',
  'DELETE /api/v1/network/settings/people/{}',
  'PUT /api/v1/orgs/{}/workspaces/{}/network',
];

describe('route contract', () => {
  it.skipIf(!hasInventory())('the server mounts every route the SDK calls', () => {
    const mounted = mountedRoutes();
    const missing = ROUTES.filter((r) => !mounted.has(r));
    expect(missing, `routes the SDK calls that the server no longer mounts: ${missing.join(', ')}`).toEqual([]);
  });

  let api: MockServer;
  beforeAll(async () => {
    api = await new MockServer().start();
    const box = { id: 'x', status: 'running' };
    const lease = { id: 'l', pool_id: 'p', state: 'active', workspace_id: 'w' };
    const volume = { id: 'v', name: 'deps', status: 'ready', version: 1, size_bytes: 0, max_bytes: 1, readers: 0 };
    for (const route of ROUTES) {
      const [method, pattern] = route.split(' ');
      api.on(method, pattern, (_req, res) => {
        if (route.startsWith('POST /api/v1/sandbox/code/tasks') || route.startsWith('GET /api/v1/sandbox/code/tasks'))
          return send(res, 200, { task_id: 't', state: 'succeeded', result: 1, console: [] });
        if (route === 'POST /api/v1/sandbox/code/search') return send(res, 200, { result: [], console: [], truncated: false });
        if (route.endsWith('/code/policy')) return send(res, 200, { ask_first: [] });
        if (route === 'GET /api/v1/regions') return send(res, 200, { regions: [{ id: 'us1', status: 'live', api_url: api.url }] });
        if (route.endsWith('/logs')) return sse(res, [{ event: 'done', data: {} }]);
        if (route.endsWith('/files') && method === 'GET') return send(res, 200, { type: 'file', content: '' });
        if (route.includes('/build/')) return send(res, 200, route.endsWith('/pools') ? { pools: [] } : route.endsWith('/leases') && method === 'GET' ? { leases: [] } : lease);
        if (route.endsWith('/snapshots')) return send(res, 200, { snapshots: [] });
        if (route.endsWith('/fork') || route.includes('/forks/')) return send(res, route.endsWith('/fork') ? 201 : 200, { id: 'f', parent_id: 'x', status: 'done', requested: 1, started: 1, children: [{ id: 'c', status: 'running' }] });
        if (route.endsWith('/exec')) return send(res, 202, { run_id: 'r', status: 'queued' });
        if (route === 'GET /api/v1/sandbox/runs/{}') return send(res, 200, { id: 'r', status: 'succeeded', exit_code: 0 });
        if (route === 'DELETE /api/v1/sandbox/instances/{}') return void res.writeHead(204).end();
        if (method === 'DELETE' && (route.includes('/volumes') || route.includes('/caches'))) return void res.writeHead(204).end();
        if (method === 'GET' && (route.endsWith('/volumes') || route.endsWith('/caches'))) return send(res, 200, { data: [] });
        if (route.includes('/caches/')) return send(res, 200, { key: 'k', ecosystem: 'npm', path: '/root/.npm', hit: false, saved: false, exists: false, size_bytes: 0 });
        if (route === 'POST /api/v1/sandbox/instances/{}/volumes') return send(res, 201, { id: 'a', volume_id: 'v', instance_id: 'x', mode: 'rw', mount_path: '/data', base_version: 0 });
        if (route.includes('/volumes')) return send(res, route.startsWith('POST /api/v1/sandbox/volumes') ? 201 : 200, volume);
        send(res, 200, method === 'GET' && route.endsWith('/instances') ? { data: [] } : box);
      });
    }
  });
  afterAll(async () => api.stop());

  it('the SDK calls exactly the listed routes', async () => {
    const c = new Sandscale({ apiKey: 'k', baseUrl: api.url, orgId: 'o' });
    await c.sandboxes.create({ region: 'us' });
    await c.sandboxes.list();
    await c.sandboxes.activity();
    await c.sandboxes.computeActivity();
    await c.sandboxes.network('x');
    await c.sandboxes.addHosts('x', ['huggingface.co']);
    await c.sandboxes.removeHost('x', 'huggingface.co');
    await c.sandboxes.get('x');
    await c.sandboxes.stop('x');
    await c.sandboxes.pause('x');
    await c.sandboxes.resume('x');
    await c.sandboxes.keepAwake('x', 60, { reason: 'dev server' });
    c.sandboxes.prepare('x');
    await new Promise((r) => setTimeout(r, 50)); // the hint is fire-and-forget
    await c.sandboxes.snapshot('x');
    await c.sandboxes.listSnapshots('x');
    const fork = await c.sandboxes.fork('x', { count: 1 });
    expect(fork.children[0].id).toBe('c');
    await c.sandboxes.fork('x', { count: 1, forUser: 'bob@example.com', copyAcknowledged: true });
    await c.sandboxes.getFork('f');
    await c.sandboxes.run('x', ['true']);
    await c.sandboxes.runBatch('x', [['true']]);
    await c.sandboxes.batch('x', 'y');
    await c.sandboxes.run('x', ['true'], { onStdout: () => undefined });
    for await (const _ of c.sandboxes.logs('x', 'r')) void _;
    await c.sandboxes.writeFile('x', '/workspace/a', 'a');
    await c.sandboxes.readFile('x', '/workspace/a');
    await c.sandboxes.setTimeout('x', 60);
    await c.sandboxes.stat('x', '/workspace/a');
    await c.sandboxes.remove('x', '/workspace/a', { recursive: true });
    await c.sandboxes.rename('x', '/workspace/a', '/workspace/b');
    await c.sandboxes.makeDir('x', '/workspace/d');
    await c.sandboxes.listTree('x', '/workspace', { depth: 2 });
    await c.sandboxes.writeFiles('x', [{ path: 'a.txt', data: 'a' }]);
    await c.sandboxes.listForks('x');
    await c.sandboxes.metrics('x');
    await c.sandboxes.listCommands('x');
    await c.sandboxes.cancelRun('r');
    await c.sandboxes.previewUrl('x', 3000);
    const handle = await c.sandboxes.startCommand('x', ['true']);
    await handle.wait();
    await c.sandboxes.discordConnections();
    await c.sandboxes.discordChannels('1200000000000000001');
    await c.sandboxes.postDiscordMessage('1200000000000000001', '1300000000000000001', 'done');
    await c.volumes.create('deps', { maxBytes: 1 });
    await c.volumes.list();
    await c.volumes.get('v');
    await c.volumes.delete('v');
    await c.sandboxes.attachVolume('x', { volumeId: 'v', mountPath: '/data' });
    await c.sandboxes.listAttachments('x');
    await c.sandboxes.commitVolume('x', 'v');
    await c.sandboxes.detachVolume('x', 'v', { commit: false });
    await c.sandboxes.restoreCache('x', { ecosystem: 'npm', lockfile: '/workspace/package-lock.json' });
    await c.sandboxes.saveCache('x', { ecosystem: 'npm', lockfile: '/workspace/package-lock.json' });
    await c.caches.list();
    await c.caches.delete('c');
    await c.workspaces.list();
    await c.workspaces.get('w');
    await c.workspaces.start('w');
    await c.workspaces.stop('w');
    await c.workspaces.connectInfo('w');
    await c.buildHosts.listPools();
    await c.buildHosts.list();
    await c.buildHosts.start('p');
    await c.buildHosts.get('l');
    await c.buildHosts.stop('l');
    await c.buildHosts.connectInfo('l');
    await c.buildHosts.sshCertificate('l', 'ssh-ed25519 AAAA');
    await c.webhooks.create({ url: 'https://h.example.com/x', events: ['sandbox.created'] });
    await c.webhooks.list();
    await c.webhooks.eventTypes();
    await c.webhooks.get('h');
    await c.webhooks.delete('h');
    await c.webhooks.rotateSecret('h');
    await c.webhooks.test('h');
    await c.webhooks.listDeliveries('h');
    await c.webhooks.redeliver('h', 'd');
    await c.execute('return 1');
    await c.tasks.get('t');
    await c.search('return api.find("box")');
    await c.codePolicy.get();
    await c.codePolicy.set([]);
    await c.network.overview();
    await c.network.effective({ service: 'workspaces' });
    await c.network.check('pypi.org', 443);
    await c.network.presets();
    await c.network.box('sandbox', 'x');
    await c.network.boxCheck('workspace', 'w', 'pypi.org');
    await c.network.agentHosts({ boxKind: 'sandbox', boxId: 'x' });
    await c.network.traffic({ groupBy: 'host' });
    await c.network.people();
    await c.network.defaults.get();
    await c.network.defaults.set('sandboxes', { mode: 'none' });
    await c.network.defaults.clear('sandboxes');
    await c.network.settings.get();
    await c.network.settings.set('org', undefined, { mode: 'allowlist' });
    await c.network.settings.clear('org');
    await c.network.settings.set('service', 'workstations', { mode: 'none' });
    await c.network.settings.clear('service', 'workstations');
    await c.network.settings.set('project', 'p', { mode: 'none' });
    await c.network.settings.clear('project', 'p');
    await c.network.settings.set('team', 't', { mode: 'none' });
    await c.network.settings.clear('team', 't');
    await c.network.settings.set('person', 'u', { mode: 'none' });
    await c.network.settings.clear('person', 'u');
    await c.network.openWorkspace('w');
    const called = new Set(api.requests.map((r) => r.route.replace(/\/orgs\/[^/]+/, '/orgs/{}')));
    expect([...called].sort()).toEqual([...ROUTES].sort());
  });
});
