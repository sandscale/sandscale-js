// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Parity with the server's Sandscale API: every call of the SDK's later services against a mock
// server answering the shapes the server documents (docs/sandbox, docs/cloud, the OpenAPI spec).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EntitlementError,
  FreeNewAccountLimitError,
  LimitExceededError,
  parseErrorBody,
  PermissionDeniedError,
  Sandscale,
  SandboxWakingError,
  ImageUpdatingError,
  ServerError,
  ServiceUnavailableError,
  verifyWebhookSignature,
} from '../src/index.js';
import { MockServer, errorBody, send } from './mock.js';
import { hasInventory, mountedRoutes } from './inventory.js';

const ORG = 'org-1';
let api: MockServer;
let sleeps: number[];

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: ORG, regionUrls: { us: api.url } });
  c.transport.sleep = async (ms) => void sleeps.push(ms);
  return c;
}
const body = (i = 0): Record<string, unknown> => JSON.parse(api.requests[i].body) as Record<string, unknown>;

beforeEach(async () => {
  api = await new MockServer().start();
  sleeps = [];
});
const seen = new Set<string>();
afterEach(async () => {
  for (const r of api.requests) if (!r.route.endsWith('(unrouted)') && !r.route.includes('/api/v1/regions')) seen.add(r.route);
  await api.stop();
});

describe('sandboxes.create', () => {
  it('sends network, image, runtime and environment', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, { id: 'sb', status: 'running' });
    await client().sandboxes.create({ network: 'allowlist', image: 'ghcr.io/x/y@sha256:abc', runtime: 'firecracker', environmentId: 'env-1' });
    expect(body()).toEqual({ network: 'allowlist', image: 'ghcr.io/x/y@sha256:abc', runtime: 'firecracker', environment_id: 'env-1' });
  });
});

describe('ports, preview links and SSH', () => {
  const exposure = {
    id: 'ex-1', instance_id: 'sb', port: 8080, protocol: 'tcp', status: 'open', created_by: 'u', created_at: '2026-11-18T00:00:00Z',
    expires_at: '2026-11-18T01:00:00Z', connect_path: '/api/v1/sandbox/instances/sb/ports/ex-1/connect', subprotocol: 'keystone-port-forward.v1',
  };
  const link = { id: 'l-1', instance_id: 'sb', exposure_id: 'ex-1', port: 8080, visibility: 'team', url: 'https://k3x.preview.sandscale.app/', status: 'active', created_by: 'u', created_at: '2026-11-18T00:00:00Z', expires_at: '2026-11-18T01:00:00Z' };

  it('exposes, lists and closes a port', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/ports', 201, exposure);
    api.json('GET', '/api/v1/sandbox/instances/{}/ports', 200, { ports: [exposure] });
    api.json('DELETE', '/api/v1/sandbox/instances/{}/ports/{}', 204, undefined);
    const c = client();
    const e = await c.sandboxes.exposePort('sb', 8080, { ttlSeconds: 600 });
    expect(body()).toEqual({ port: 8080, ttl_seconds: 600 });
    expect(e).toMatchObject({ id: 'ex-1', port: 8080, status: 'open', connectPath: exposure.connect_path, subprotocol: 'keystone-port-forward.v1' });
    expect(e.expiresAt).toEqual(new Date('2026-11-18T01:00:00Z'));
    expect((await c.sandboxes.listPorts('sb'))[0].id).toBe('ex-1');
    await c.sandboxes.closePort('sb', 8080);
    expect(api.requests[2].path).toBe('/api/v1/sandbox/instances/sb/ports/8080');
  });

  it('creates, lists and revokes preview links', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/ports/{}/preview-links', 201, link);
    api.json('GET', '/api/v1/sandbox/instances/{}/preview-links', 200, { preview_links: [link] });
    api.json('DELETE', '/api/v1/sandbox/instances/{}/preview-links/{}', 204, undefined);
    const c = client();
    const l = await c.sandboxes.createPreviewLink('sb', 'ex-1', { visibility: 'team', ttlSeconds: 300 });
    expect(body()).toEqual({ visibility: 'team', ttl_seconds: 300 });
    expect(l).toMatchObject({ id: 'l-1', exposureId: 'ex-1', visibility: 'team', url: link.url, status: 'active' });
    expect(await c.sandboxes.listPreviewLinks('sb')).toHaveLength(1);
    await c.sandboxes.revokePreviewLink('sb', 'l-1');
    expect(api.requests[2].method).toBe('DELETE');
  });

  it('reads and sets public preview links', async () => {
    api.json('GET', '/api/v1/sandbox/instances/{}/preview-links', 200, { preview_links: [], visibilities: ['team'], public: { available: false, code: 'public_preview_desktop_or_terminal', reason: 'desktop', reserved_ports: [22, 5900] } });
    api.json('GET', '/api/v1/sandbox/policy/public-preview', 200, { public_links: false, available: false, code: 'public_preview_off', reserved_ports: [22] });
    api.json('PUT', '/api/v1/sandbox/policy/public-preview', 200, { public_links: true, available: true, reserved_ports: [22], updated_at: '2026-12-20T00:00:00Z' });
    const c = client();
    expect(await c.sandboxes.publicPreviewStatus('sb')).toEqual({ available: false, code: 'public_preview_desktop_or_terminal', reason: 'desktop', reservedPorts: [22, 5900] });
    expect(await c.sandboxes.publicPreviewPolicy()).toMatchObject({ publicLinks: false, available: false, code: 'public_preview_off' });
    const on = await c.sandboxes.setPublicPreview(true);
    expect(body(2)).toEqual({ public_links: true });
    expect(on).toMatchObject({ publicLinks: true, available: true });
    expect(on.updatedAt).toEqual(new Date('2026-12-20T00:00:00Z'));
  });

  it('reads SSH info and a certificate', async () => {
    const info = { host: 'sb.ssh', user: 'sandbox', known_hosts: 'sb ssh-ed25519 AAAA', host_key_sha256: 'SHA256:x', certificate_path: '/c', connect_path: '/c2', subprotocol: 'keystone-ssh.v1', cert_ttl_seconds: 600 };
    api.json('GET', '/api/v1/sandbox/instances/{}/ssh', 200, info);
    api.json('POST', '/api/v1/sandbox/instances/{}/ssh/certificate', 200, { ...info, certificate: 'ssh-ed25519-cert-v01@openssh.com AAAA', serial: '7', key_id: 'u:sb:7', valid_before: '2026-11-18T00:10:00Z' });
    const c = client();
    expect(await c.sandboxes.sshInfo('sb')).toMatchObject({ host: 'sb.ssh', knownHosts: 'sb ssh-ed25519 AAAA', certTtlSeconds: 600 });
    const cert = await c.sandboxes.sshCertificate('sb', 'ssh-ed25519 AAAA');
    expect(body(1)).toEqual({ public_key: 'ssh-ed25519 AAAA' });
    expect(cert).toMatchObject({ serial: '7', keyId: 'u:sb:7', subprotocol: 'keystone-ssh.v1' });
    expect(cert.validBefore).toEqual(new Date('2026-11-18T00:10:00Z'));
  });
});

describe('snapshots and templates', () => {
  const snap = { id: 's-1', instance_id: 'sb', status: 'ready', label: 'before', size_bytes: 10, created_at: '2026-11-18T00:00:00Z' };

  it('lists, gets and deletes organization snapshots with the usage', async () => {
    api.json('GET', '/api/v1/sandbox/snapshots', 200, { snapshots: [snap], usage: { count: 1, bytes: 10 } });
    api.json('GET', '/api/v1/sandbox/snapshots/{}', 200, snap);
    api.json('DELETE', '/api/v1/sandbox/snapshots/{}', 204, undefined);
    const c = client();
    const list = await c.snapshots.list({ region: 'us', limit: 5 });
    expect(api.requests[0].query.get('limit')).toBe('5');
    expect(list.data[0]).toMatchObject({ id: 's-1', status: 'ready', sizeBytes: 10 });
    expect(list.usage).toEqual({ count: 1, bytes: 10 });
    expect((await c.snapshots.get('s-1')).label).toBe('before');
    await c.snapshots.delete('s-1');
    expect(api.requests[2].method).toBe('DELETE');
  });

  it('creates, lists, gets, deletes templates and reads the build status', async () => {
    const tpl = { id: 't-1', name: 'py', version: '0.1.0', status: 'building', disk_size_mb: 2048, mem_size_mb: 512, cpu_count: 1, image: 'img@sha256:1', created_at: '2026-11-18T00:00:00Z' };
    api.json('POST', '/api/v1/sandbox/templates', 201, tpl);
    api.json('GET', '/api/v1/sandbox/templates', 200, { data: [tpl], has_more: false });
    api.json('GET', '/api/v1/sandbox/templates/{}', 200, tpl);
    api.json('DELETE', '/api/v1/sandbox/templates/{}', 204, undefined);
    api.json('GET', '/api/v1/sandbox/templates/{}/build-status', 200, { status: 'building', progress_percent: 50 });
    const c = client();
    const t = await c.templates.create({ name: 'py', image: 'img@sha256:1', diskMb: 2048, memoryMb: 512, cpuCount: 1, region: 'us' });
    expect(body()).toEqual({ name: 'py', image: 'img@sha256:1', disk_size_mb: 2048, mem_size_mb: 512, cpu_count: 1 });
    expect(t).toMatchObject({ id: 't-1', status: 'building', diskSizeMb: 2048, image: 'img@sha256:1' });
    expect((await c.templates.list({ region: 'us' })).data).toHaveLength(1);
    expect((await c.templates.get('t-1')).name).toBe('py');
    expect(await c.templates.buildStatus('t-1')).toEqual({ status: 'building', progressPercent: 50 });
    await c.templates.delete('t-1');
  });

  it('lists the built-in templates and a sandbox says its template and image', async () => {
    api.json('GET', '/api/v1/sandbox/templates', 200, {
      data: [],
      builtin: [
        { id: 'builtin:base', name: 'base', description: 'Python and Node', startable: true },
        { id: 'builtin:go', name: 'go', image: 'sandscale-go@sha256:1', description: 'Go', startable: false, reason: 'not here' },
      ],
      has_more: false,
    });
    api.json('GET', '/api/v1/sandbox/instances/{}', 200, { id: 'sb-1', status: 'running', template: 'builtin:go', image: 'sandscale-go@sha256:1' });
    const c = client();
    const list = (await c.templates.list({ region: 'us' })).data;
    expect(list.map((t) => [t.id, t.builtin, t.startable, t.status])).toEqual([
      ['builtin:base', true, true, 'ready'],
      ['builtin:go', true, false, 'unavailable'],
    ]);
    expect(list[1]).toMatchObject({ image: 'sandscale-go@sha256:1', reason: 'not here', description: 'Go' });
    expect(await c.sandboxes.get('sb-1')).toMatchObject({ template: 'builtin:go', image: 'sandscale-go@sha256:1' });
  });
});

describe('policy', () => {
  const policy = {
    max_concurrent: 5, max_exec_time_sec: 300, max_mem_mb: 4096, max_cpu: 4, max_disk_mb: null, max_workspaces_per_user: null,
    max_cpu_cores_per_user: null, max_memory_gb_per_user: null, egress_allowlist: ['pypi.org'], allowed_providers: [], egress_presets: ['npm'],
  };

  it('reads the policy', async () => {
    api.json('GET', '/api/v1/sandbox/policy', 200, policy);
    const p = await client().policy.get();
    expect(p).toMatchObject({ maxConcurrent: 5, maxExecTimeSeconds: 300, maxMemoryMb: 4096, maxDiskMb: null, egressAllowlist: ['pypi.org'], egressPresets: ['npm'] });
    expect(p.hibernation).toBeUndefined();
  });

  it('sends only the members set, with the egress allowlist and presets', async () => {
    api.json('PUT', '/api/v1/sandbox/policy', 200, { ...policy, egress_allowlist: ['pypi.org', 'github.com'], egress_presets: ['npm', 'pypi'] });
    const p = await client().policy.set({ egressAllowlist: ['pypi.org', 'github.com'], egressPresets: ['npm', 'pypi'], maxExecTimeSeconds: 600 });
    expect(body()).toEqual({ egress_allowlist: ['pypi.org', 'github.com'], egress_presets: ['npm', 'pypi'], max_exec_time_sec: 600 });
    expect(p.egressPresets).toEqual(['npm', 'pypi']);
  });

  it('reads and sets the hibernation setting', async () => {
    api.json('GET', '/api/v1/sandbox/policy', 200, { ...policy, hibernation: 'default' });
    api.json('PUT', '/api/v1/sandbox/policy', 200, { ...policy, hibernation: 'off' });
    const c = client();
    expect((await c.policy.get()).hibernation).toBe('default');
    expect((await c.policy.set({ hibernation: 'off' })).hibernation).toBe('off');
    expect(body(1)).toEqual({ hibernation: 'off' });
  });
});

describe('webhooks', () => {
  const wh = { id: 'w-1', org_id: ORG, url: 'https://example.com/hook', events: ['run.completed'], secret: '********', active: true, created_at: '2026-11-18T00:00:00Z', updated_at: '2026-11-18T00:00:00Z' };

  it('lists, creates (secret shown once, hidden from output) and deletes', async () => {
    api.json('GET', '/api/v1/sandbox/webhooks', 200, { webhooks: [wh] });
    api.json('POST', '/api/v1/sandbox/webhooks', 201, { ...wh, secret: 'whsec_once', secret_shown_once: true });
    api.json('DELETE', '/api/v1/sandbox/webhooks/{}', 204, undefined);
    const c = client();
    const [listed] = await c.webhooks.list();
    expect(listed).toMatchObject({ id: 'w-1', url: wh.url, events: ['run.completed'], active: true });
    expect(JSON.stringify(listed)).not.toContain('********');
    const created = await c.webhooks.create({ url: wh.url, events: ['run.completed'] });
    expect(body(1)).toEqual({ url: wh.url, events: ['run.completed'] });
    expect(created.secret).toBe('whsec_once');
    expect(JSON.stringify(created)).not.toContain('whsec_once');
    expect(Object.keys(created)).not.toContain('secret');
    expect(JSON.stringify(created.raw)).not.toContain('whsec_once');
    await c.webhooks.delete('w-1');
  });

  it('covers the rest of the webhook routes and shows a rotated secret once', async () => {
    const d = { id: 'd-1', webhook_id: 'w-1', event_id: 'e-1', event_type: 'sandbox.created', status: 'delivered', attempts: 1, max_attempts: 8, response_status: 200 };
    api.json('GET', '/api/v1/sandbox/webhooks/{}', 200, { ...wh, secret_version: 1, lease_lead_seconds: 900 });
    api.json('POST', '/api/v1/sandbox/webhooks/{}/rotate-secret', 200, { ...wh, secret_version: 2, secret: 'whsec_two', secret_shown_once: true, previous_secret_expires_at: '2026-11-19T00:00:00Z' });
    api.json('POST', '/api/v1/sandbox/webhooks/{}/test', 202, { ...d, status: 'pending' });
    api.json('GET', '/api/v1/sandbox/webhooks/{}/deliveries', 200, { deliveries: [d], next_before: '2026-11-18T00:00:00Z' });
    api.json('POST', '/api/v1/sandbox/webhooks/{}/deliveries/{}/redeliver', 202, { ...d, id: 'd-2', redelivery_of: 'd-1', status: 'pending' });
    api.json('GET', '/api/v1/sandbox/webhooks/event-types', 200, { event_types: [{ type: 'sandbox.created' }] });
    const c = client();
    expect(await c.webhooks.get('w-1')).toMatchObject({ secretVersion: 1, leaseLeadSeconds: 900 });
    const rotated = await c.webhooks.rotateSecret('w-1', { overlapSeconds: 60 });
    expect(body(1)).toEqual({ overlap_seconds: 60 });
    expect(rotated.secret).toBe('whsec_two');
    expect(JSON.stringify(rotated)).not.toContain('whsec_two');
    expect(rotated.secretVersion).toBe(2);
    expect((await c.webhooks.test('w-1')).status).toBe('pending');
    const page = await c.webhooks.listDeliveries('w-1', { limit: 5 });
    expect(page.deliveries[0]).toMatchObject({ eventType: 'sandbox.created', responseStatus: 200, attempts: 1 });
    expect(page.nextBefore).toBe('2026-11-18T00:00:00Z');
    expect((await c.webhooks.redeliver('w-1', 'd-1')).redeliveryOf).toBe('d-1');
    expect(await c.webhooks.eventTypes()).toHaveLength(1);
  });

  it('verifies the signature of a delivery: timestamp, rotation overlap and tampering', async () => {
    const payload = JSON.stringify({ id: 'e-1', type: 'sandbox.created' });
    const now = 1_800_000_000_000;
    const t = now / 1000;
    const v1 = async (secret: string, ts = t) => {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${payload}`)));
      return `v1=${[...mac].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    };
    const sig = `t=${t},${await v1('new')}`;
    expect(await verifyWebhookSignature(sig, payload, 'new', { now })).toBe(true);
    expect(await verifyWebhookSignature(sig, new TextEncoder().encode(payload), 'new', { now })).toBe(true);
    expect(await verifyWebhookSignature(`t=${t},${await v1('new')},${await v1('old')}`, payload, 'old', { now })).toBe(true);
    expect(await verifyWebhookSignature(sig, payload + ' ', 'new', { now })).toBe(false);
    expect(await verifyWebhookSignature(sig, payload, 'other', { now })).toBe(false);
    expect(await verifyWebhookSignature(sig, payload, 'new', { now: now + 301_000 })).toBe(false);
    expect(await verifyWebhookSignature(sig, payload, 'new', { now: now - 301_000 })).toBe(false);
    expect(await verifyWebhookSignature(`t=${t - 1000},${await v1('new', t)}`, payload, 'new', { now })).toBe(false);
    expect(await verifyWebhookSignature(sig.slice(0, -2), payload, 'new', { now })).toBe(false);
    expect(await verifyWebhookSignature(`t=${t},v1=zz`, payload, 'new', { now })).toBe(false);
    expect(await verifyWebhookSignature(`v1=${(await v1('new')).slice(3)}`, payload, 'new', { now })).toBe(false);
    expect(await verifyWebhookSignature('sha256=abc', payload, 'new', { now })).toBe(false);
    expect(await verifyWebhookSignature(undefined, payload, 'new', { now })).toBe(false);
  });
});

describe('sandboxes.runBatch', () => {
  it('starts every command in one call and reads every result', async () => {
    const res = {
      batch_id: 'b1', instance_id: 'sb', finished: true, parallel: 2, total: 2, succeeded: 1, failed: 1, not_started: 0, running: 0, queued: 0,
      results: [
        { index: 0, name: 'a', run_id: 'r0', status: 'completed', finished: true, exit_code: 0, duration_ms: 5, oom_killed: false, timed_out: false, output_available: true, stdout: 'ok', stderr: '' },
        { index: 1, run_id: 'r1', status: 'failed', finished: true, exit_code: 1, oom_killed: false, timed_out: false, output_available: true, stdout: '', stderr: 'boom', stderr_truncated: true },
      ],
      notices: [{ id: 'n', kind: 'batch_output_tail', severity: 'info', message: 'tail' }],
    };
    api.json('POST', '/api/v1/sandbox/instances/{}/exec/batch', 200, res);
    const b = await client().sandboxes.runBatch('sb', [{ name: 'a', command: ['go', 'test', './a'] }, 'go test ./b'], { maxParallel: 2, failFast: true, tailBytes: 64, timeoutSeconds: 120 });
    const sent = body();
    expect(sent.max_parallel).toBe(2);
    expect(sent.fail_fast).toBe(true);
    expect(sent.tail_bytes).toBe(64);
    expect(sent.timeout_sec).toBe(120);
    const cmds = sent.commands as Array<Record<string, unknown>>;
    expect(cmds[0]).toEqual({ name: 'a', command: ['go', 'test', './a'] });
    expect((cmds[1].command as string[]).at(-1)).toBe('go test ./b');
    expect(b.batchId).toBe('b1');
    expect(b.results[0]).toMatchObject({ index: 0, name: 'a', runId: 'r0', exitCode: 0, stdout: 'ok' });
    expect(b.results[1]).toMatchObject({ index: 1, exitCode: 1, stderr: 'boom', stderrTruncated: true });
    expect(b.notices).toEqual([{ id: 'n', kind: 'batch_output_tail', severity: 'info', message: 'tail', command: undefined, url: undefined }]);
  });

  it('reads a batch started without waiting', async () => {
    api.json('GET', '/api/v1/sandbox/instances/{}/exec/batch/{}', 200, { batch_id: 'b1', finished: false, total: 1, queued: 1, results: [{ index: 0, run_id: 'r0', status: 'queued', finished: false }], notices: [] });
    const b = await client().sandboxes.batch('sb', 'b1', { waitSeconds: 20, tailBytes: 10 });
    expect(api.requests[0].query.get('wait')).toBe('20');
    expect(api.requests[0].query.get('tail_bytes')).toBe('10');
    expect(b.finished).toBe(false);
    expect(b.results[0].exitCode).toBeUndefined();
  });
});

describe('sandboxes.activity', () => {
  it('reads your commands per day', async () => {
    api.json('GET', '/api/v1/sandbox/activity', 200, { from: '2025-11-24', to: '2026-11-23', total: 5, days: [{ date: '2026-11-20', count: 2 }, { date: '2026-11-23', count: 3 }] });
    const a = await client().sandboxes.activity({ days: 30, region: 'us' });
    expect(api.requests[0].query.get('days')).toBe('30');
    expect(a).toEqual({ from: '2025-11-24', to: '2026-11-23', total: 5, days: [{ date: '2026-11-20', count: 2 }, { date: '2026-11-23', count: 3 }], region: 'us' });
  });
});

describe('sandboxes.computeActivity', () => {
  const answer = {
    from: '2026-12-01', to: '2026-12-24', scope: 'organization', scopes: ['me', 'organization'],
    kinds: [{ kind: 'sandbox_command', group: 'sandboxes', label: 'sandbox commands' }],
    groups: [
      {
        id: 'all', label: 'All', total: 5, vcpu_hours: 1.5, headline: '5 compute actions in the last 24 days, by everyone',
        busiest: { date: '2026-12-20', count: 3, text: '3 actions on Dec 20' },
        days: [{ date: '2026-12-20', count: 3, kinds: { sandbox_command: 3 }, vcpu_hours: 1.25, summary: '3 sandbox commands, 1.3 vCPU-hours' }],
      },
      { id: 'workspaces', label: 'Workspaces', total: 0, vcpu_hours: 0, headline: 'none', days: [] },
    ],
  };

  it('sends days and scope and maps the answer', async () => {
    api.json('GET', '/api/v1/sandbox/compute-activity', 200, answer);
    const a = await client().sandboxes.computeActivity({ days: 24, scope: 'organization', region: 'us' });
    expect(api.requests[0].query.get('days')).toBe('24');
    expect(api.requests[0].query.get('scope')).toBe('organization');
    expect(a.region).toBe('us');
    expect(a).toMatchObject({ from: '2026-12-01', to: '2026-12-24', scope: 'organization', scopes: ['me', 'organization'] });
    expect(a.kinds[0]).toEqual({ kind: 'sandbox_command', group: 'sandboxes', label: 'sandbox commands' });
    expect(a.groups[0]).toEqual({
      id: 'all', label: 'All', total: 5, vcpuHours: 1.5, headline: '5 compute actions in the last 24 days, by everyone',
      busiest: { date: '2026-12-20', count: 3, text: '3 actions on Dec 20' },
      days: [{ date: '2026-12-20', count: 3, kinds: { sandbox_command: 3 }, vcpuHours: 1.25, summary: '3 sandbox commands, 1.3 vCPU-hours' }],
    });
    expect(a.groups[1].busiest).toBeUndefined();
  });

  it('leaves days and scope out by default', async () => {
    api.json('GET', '/api/v1/sandbox/compute-activity', 200, { ...answer, scope: 'me', scopes: ['me'] });
    const a = await client().sandboxes.computeActivity();
    expect(api.requests[0].query.has('days')).toBe(false);
    expect(api.requests[0].query.has('scope')).toBe(false);
    expect(a.scope).toBe('me');
  });

  it('surfaces the refusal of the organization scope for a Member', async () => {
    api.json('GET', '/api/v1/sandbox/compute-activity', 403, errorBody('forbidden', "The organization's compute activity is for its Owners and Administrators."));
    const err = await client().sandboxes.computeActivity({ scope: 'organization' }).catch((e) => e);
    expect(err).toBeInstanceOf(PermissionDeniedError);
    expect(err.code).toBe('forbidden');
    expect(err.status).toBe(403);
  });
});

describe('sandbox network hosts', () => {
  it('adds hosts at once and answers the refused ones', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/network/hosts', 200, {
      added: ['huggingface.co'], already_in_force: ['registry.npmjs.org'], refused: [{ host: '1.2.3.4', code: 'host_invalid', reason: 'an IP address' }], applied: true,
      notices: [{ kind: 'network_hosts_added', severity: 'info', message: 'Added' }],
      network: { sandbox_id: 'sb', mode: 'allowlist', hosts_in_force: ['huggingface.co', 'registry.npmjs.org'], limits: { max_added_hosts: 32 } },
    });
    const r = await client().sandboxes.addHosts('sb', ['huggingface.co', 'registry.npmjs.org', '1.2.3.4'], { region: 'us' });
    expect(body(0)).toEqual({ hosts: ['huggingface.co', 'registry.npmjs.org', '1.2.3.4'] });
    expect(r.added).toEqual(['huggingface.co']);
    expect(r.alreadyInForce).toEqual(['registry.npmjs.org']);
    expect(r.refused[0].code).toBe('host_invalid');
    expect(r.network?.maxAddedHosts).toBe(32);
  });

  it('reads the network and removes a host', async () => {
    api.json('GET', '/api/v1/sandbox/instances/{}/network', 200, {
      sandbox_id: 'sb', mode: 'allowlist', can_add: true, organization_hosts: ['registry.npmjs.org'],
      added: [{ host: 'huggingface.co', person_id: 'u', agent: 'mcp_connector:ssmcp_x', created_at: '2026-12-13T00:00:00Z', in_force: true }],
      hosts_in_force: ['huggingface.co', 'registry.npmjs.org'], how_to_add: 'any public host',
    });
    api.on('DELETE', '/api/v1/sandbox/instances/{}/network/hosts/{}', (_req, res) => void res.writeHead(204).end());
    const n = await client().sandboxes.network('sb', { region: 'us' });
    expect(n.added[0]).toMatchObject({ host: 'huggingface.co', agent: 'mcp_connector:ssmcp_x', inForce: true });
    expect(n.howToAdd).toBe('any public host');
    await client().sandboxes.removeHost('sb', 'huggingface.co', { region: 'us' });
    expect(api.requests[1].path).toBe('/api/v1/sandbox/instances/sb/network/hosts/huggingface.co');
  });
});

describe('run traces', () => {
  const summary = { trace_id: 'a'.repeat(32), start_time: '2026-11-18T00:00:00Z', end_time: '2026-11-18T00:01:00Z', duration_ms: 60000, spans: 2, errors: 1, sandboxes: ['sb'], vcpu_hours: 0.1, usd: 0.02, status: 'error' };
  const span = {
    trace_id: summary.trace_id, span_id: 'b'.repeat(16), kind: 'command', name: 'pytest', status: 'error', start_time: '2026-11-18T00:00:01Z', duration_ms: 900, audit_entry_id: 'au-1',
    command: { run_id: 'r-1', argv: ['pytest'], exit_code: 1, output_bytes: 42, oom_killed: false, timed_out: false },
    files: [{ path: '/workspace/a.py', sha256: 'f'.repeat(64), size_bytes: 3 }], box: { sandbox_id: 'sb', vcpu: 2, memory_mb: 512, region: 'us1' }, cost: { vcpu_hours: 0.01, usd: 0.001 }, dlp_rules: ['aws_key'],
  };

  it('lists and reads traces', async () => {
    api.json('GET', '/api/v1/sandbox/traces', 200, { data: [summary], has_more: false });
    api.json('GET', '/api/v1/sandbox/traces/{}', 200, { ...summary, span_list: [span], hidden_spans: 1, truncated: false, events: [{ id: 'e', ts: '2026-11-18T00:00:02Z', source: 'edr', type: 'alert', severity: 'high' }] });
    const c = client();
    const list = await c.traces.list({ region: 'us', sandboxId: 'sb', from: new Date('2026-11-17T00:00:00Z'), limit: 10 });
    expect(api.requests[0].query.get('sandbox_id')).toBe('sb');
    expect(api.requests[0].query.get('from')).toBe('2026-11-17T00:00:00.000Z');
    expect(list.data[0]).toMatchObject({ traceId: summary.trace_id, spans: 2, errors: 1, status: 'error', vcpuHours: 0.1 });
    const t = await c.traces.get(summary.trace_id);
    expect(t.hiddenSpans).toBe(1);
    expect(t.spanList[0]).toMatchObject({ kind: 'command', command: { exitCode: 1, argv: ['pytest'] }, dlpRules: ['aws_key'], cost: { usd: 0.001 }, box: { sandboxId: 'sb', vcpu: 2 } });
    expect(t.spanList[0].files[0].path).toBe('/workspace/a.py');
    expect(t.events[0]).toMatchObject({ source: 'edr', severity: 'high' });
  });

  it('manages the OTLP export', async () => {
    const exp = { enabled: true, protocol: 'otlp_http', endpoint: 'https://otel.example.com', header_names: ['DD-API-KEY'], state: 'active', consecutive_failures: 0, exported_spans: 7, updated_at: '2026-11-18T00:00:00Z' };
    api.json('GET', '/api/v1/sandbox/trace-export', 200, exp);
    api.json('PUT', '/api/v1/sandbox/trace-export', 200, exp);
    api.json('DELETE', '/api/v1/sandbox/trace-export', 204, undefined);
    api.json('POST', '/api/v1/sandbox/trace-export/test', 200, { ok: false, error: 'endpoint refused the span' });
    const c = client();
    expect(await c.traces.getExport()).toMatchObject({ enabled: true, headerNames: ['DD-API-KEY'], exportedSpans: 7 });
    const set = await c.traces.setExport({ protocol: 'otlp_http', endpoint: 'https://otel.example.com', headers: { 'DD-API-KEY': 'super-secret' } });
    expect(body(1)).toEqual({ protocol: 'otlp_http', endpoint: 'https://otel.example.com', headers: { 'DD-API-KEY': 'super-secret' } });
    expect(JSON.stringify(set)).not.toContain('super-secret');
    await c.traces.deleteExport();
    expect(await c.traces.testExport()).toEqual({ ok: false, traceId: undefined, error: 'endpoint refused the span' });
  });
});

describe('object storage', () => {
  const bucket = {
    Name: 'logs', Region: 'us1', Versioning: 'Enabled', ObjectLock: false, Encryption: 'sse', KeyRef: '', ContentClass: 'standard', DataEvents: 'off', Presign: true,
    AllowUnsignedPayload: false, HasPolicy: false, Tags: { env: 'prod' }, CreatedAt: '2026-11-18T00:00:00Z', Endpoints: { PathStyle: 'https://s3.us1.example.com', SigningRegion: 'us-east-1' },
    Usage: { Keys: 3, Versions: 3, Bytes: 100, Uploads: 0, ReportedAt: '2026-11-18T00:00:00Z' },
  };

  it('manages buckets', async () => {
    api.json('POST', '/api/v1/svc/objects/CreateBucket', 200, bucket);
    api.json('POST', '/api/v1/svc/objects/ListBuckets', 200, { Buckets: [bucket], NextToken: 'n' });
    api.json('POST', '/api/v1/svc/objects/DescribeBucket', 200, bucket);
    api.json('POST', '/api/v1/svc/objects/UpdateBucket', 200, { ...bucket, Versioning: 'Suspended' });
    api.json('POST', '/api/v1/svc/objects/DeleteBucket', 200, {});
    const c = client();
    const b = await c.objects.createBucket({ name: 'logs', versioning: 'Enabled', tags: { env: 'prod' }, defaultRetention: { mode: 'GOVERNANCE', days: 30 }, clientToken: 'tok' });
    expect(body()).toEqual({ Name: 'logs', Versioning: 'Enabled', Tags: { env: 'prod' }, DefaultRetention: { Mode: 'GOVERNANCE', Days: 30 }, ClientToken: 'tok' });
    expect(b).toMatchObject({ name: 'logs', versioning: 'Enabled', tags: { env: 'prod' }, endpoints: { pathStyle: 'https://s3.us1.example.com', signingRegion: 'us-east-1' }, usage: { keys: 3, bytes: 100 } });
    const list = await c.objects.listBuckets({ maxResults: 10 });
    expect(list).toMatchObject({ nextToken: 'n' });
    expect(list.buckets[0].name).toBe('logs');
    expect((await c.objects.getBucket('logs')).name).toBe('logs');
    expect(body(2)).toEqual({ Name: 'logs' });
    const u = await c.objects.updateBucket('logs', { versioning: 'Suspended', clearDefaultRetention: true });
    expect(body(3)).toEqual({ Name: 'logs', Versioning: 'Suspended', ClearDefaultRetention: true });
    expect(u.versioning).toBe('Suspended');
    await c.objects.deleteBucket('logs');
    expect(api.requests[4].path).toBe('/api/v1/svc/objects/DeleteBucket');
  });

  it('manages lifecycle and policy', async () => {
    api.json('POST', '/api/v1/svc/objects/PutBucketLifecycle', 200, {});
    api.json('POST', '/api/v1/svc/objects/GetBucketLifecycle', 200, { Rules: [{ ID: 'r', Prefix: 'tmp/', Status: 'Enabled', Expiration: { Days: 7 }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } }] });
    api.json('POST', '/api/v1/svc/objects/DeleteBucketLifecycle', 200, {});
    api.json('POST', '/api/v1/svc/objects/PutBucketPolicy', 200, {});
    api.json('POST', '/api/v1/svc/objects/GetBucketPolicy', 200, { Policy: '{"Version":"2012-10-17"}' });
    api.json('POST', '/api/v1/svc/objects/DeleteBucketPolicy', 200, {});
    const c = client();
    await c.objects.putLifecycle('logs', [{ id: 'r', prefix: 'tmp/', status: 'Enabled', expirationDays: 7, abortIncompleteMultipartUploadDays: 1 }]);
    expect(body()).toEqual({ Name: 'logs', Rules: [{ ID: 'r', Status: 'Enabled', Prefix: 'tmp/', Expiration: { Days: 7 }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } }] });
    expect(await c.objects.getLifecycle('logs')).toEqual([
      { id: 'r', prefix: 'tmp/', status: 'Enabled', expirationDays: 7, noncurrentVersionExpiration: undefined, expiredObjectDeleteMarker: undefined, abortIncompleteMultipartUploadDays: 1 },
    ]);
    await c.objects.deleteLifecycle('logs');
    await c.objects.putPolicy('logs', { Version: '2012-10-17' });
    expect(body(3)).toEqual({ Name: 'logs', Policy: '{"Version":"2012-10-17"}' });
    expect(await c.objects.getPolicy('logs')).toBe('{"Version":"2012-10-17"}');
    await c.objects.deletePolicy('logs');
  });

  it('creates an access key whose secret is shown once and never printed', async () => {
    const key = { AccessKeyId: 'AKIA1', Principal: 'u', Description: 'ci', Status: 'Active', CreatedAt: '2026-11-18T00:00:00Z', Permissions: ['read'], Buckets: ['logs'], Prefixes: [], CIDRs: [] };
    api.json('POST', '/api/v1/svc/objects/CreateAccessKey', 200, { AccessKey: key, SecretAccessKey: 'wJalrXUtnFEMI-secret', Ready: true });
    api.json('POST', '/api/v1/svc/objects/ListAccessKeys', 200, { AccessKeys: [{ ...key, SecretAccessKey: 'leak' }], CanManageAll: false });
    api.json('POST', '/api/v1/svc/objects/UpdateAccessKey', 200, {});
    api.json('POST', '/api/v1/svc/objects/DeleteAccessKey', 200, {});
    const c = client();
    const created = await c.objects.createAccessKey({ description: 'ci', expiresInDays: 30, permissions: ['read'], buckets: ['logs'], cidrs: ['10.0.0.0/8'] });
    expect(body()).toEqual({ Description: 'ci', ExpiresInDays: 30, Permissions: ['read'], Buckets: ['logs'], CIDRs: ['10.0.0.0/8'] });
    expect(created.accessKey).toMatchObject({ accessKeyId: 'AKIA1', status: 'Active', buckets: ['logs'] });
    expect(created.secretAccessKey).toBe('wJalrXUtnFEMI-secret');
    expect(created.ready).toBe(true);
    for (const text of [JSON.stringify(created), JSON.stringify(created.accessKey), JSON.stringify({ ...created })]) expect(text).not.toContain('wJalrXUtnFEMI-secret');
    const keys = await c.objects.listAccessKeys({ all: true });
    expect(JSON.stringify(keys)).not.toContain('leak');
    await c.objects.updateAccessKey('AKIA1', 'Inactive');
    expect(body(2)).toEqual({ AccessKeyId: 'AKIA1', Status: 'Inactive' });
    await c.objects.deleteAccessKey('AKIA1');
  });

  it('reads the limits', async () => {
    api.json('POST', '/api/v1/svc/objects/DescribeObjectsLimits', 200, { Enabled: true, Region: 'us1', Quotas: [{ QuotaCode: 'storage', Name: 'Storage', Value: 100, Used: 5 }], Features: { versioning: { Available: true } } });
    const l = await client().objects.limits();
    expect(l).toMatchObject({ enabled: true, region: 'us1', quotas: [{ quotaCode: 'storage', value: 100, used: 5 }], features: { versioning: { available: true } } });
  });
});

describe('workspaces', () => {
  const ws = { id: 'w-1', name: 'dev', status: 'stopped', template_id: 't', owner_id: 'u' };
  const build = { id: 'b-1', workspace_id: 'w-1', state: 'pending', build_number: 1 };

  it('creates, updates, rebuilds and deletes', async () => {
    api.json('POST', '/api/v1/orgs/{}/workspaces', 201, { workspace: ws, build });
    api.json('PATCH', '/api/v1/orgs/{}/workspaces/{}', 200, { ...ws, name: 'renamed' });
    api.json('POST', '/api/v1/orgs/{}/workspaces/{}/rebuild', 202, build);
    api.json('DELETE', '/api/v1/orgs/{}/workspaces/{}', 204, undefined);
    const c = client();
    const created = await c.workspaces.create({ name: 'dev', templateId: 't', repository: 'github.com/acme/app', ttlSeconds: 3600, parameters: { a: 'b' } });
    expect(body()).toEqual({ name: 'dev', template_id: 't', repository: 'github.com/acme/app', ttl_seconds: 3600, parameters: { a: 'b' } });
    expect(created.workspace.id).toBe('w-1');
    expect(created.build).toMatchObject({ id: 'b-1', state: 'pending', buildNumber: 1 });
    expect((await c.workspaces.update('w-1', { name: 'renamed', idleTimeoutSeconds: 600 })).name).toBe('renamed');
    expect(body(1)).toEqual({ name: 'renamed', idle_timeout_seconds: 600 });
    expect((await c.workspaces.rebuild('w-1', { templateVersionId: 'v2' })).id).toBe('b-1');
    expect(body(2)).toEqual({ template_version_id: 'v2' });
    await c.workspaces.delete('w-1');
    expect(api.requests[3].path).toBe(`/api/v1/orgs/${ORG}/workspaces/w-1`);
  });

  it('runs a command waited or in the background, reads its output and stops it', async () => {
    api.json('POST', '/api/v1/orgs/{}/workspaces/{}/exec', 200, { exit_code: 0, stdout: 'ok\n', stderr: '', duration_ms: 4 });
    const c = client();
    expect(await c.workspaces.exec('w-1', { command: ['true'] })).toMatchObject({ exitCode: 0, stdout: 'ok\n', durationMs: 4 });
    expect(body()).toEqual({ command: ['true'] });
    api.json('POST', '/api/v1/orgs/{}/workspaces/{}/exec', 202, { run_id: 'r-1', workspace_id: 'w-1', state: 'running', timeout_sec: 1800 });
    expect(await c.workspaces.execBackground('w-1', { command: ['make'], timeoutSec: 1800 })).toEqual({ runId: 'r-1', workspaceId: 'w-1', state: 'running', timeoutSec: 1800 });
    expect(body(1)).toEqual({ command: ['make'], timeout_sec: 1800, wait: false });
    api.json('GET', '/api/v1/orgs/{}/workspaces/{}/runs/{}/output', 200, {
      running: false,
      run: { run_id: 'r-1', state: 'exited', exit_code: 2, stdout_bytes: 10, stderr_bytes: 0 },
      view: { kind: 'errors', stream: 'both', lines: [{ stream: 'stdout', n: 3, text: 'main.go:1: x', match: true, rule: 'go_compile' }], total_lines: { stdout: 3, stderr: 0 }, match_count: 1, truncated: false },
    });
    const out = await c.workspaces.runOutput('w-1', 'r-1', { view: { kind: 'errors', maxMatches: 5 }, waitSec: 20 });
    expect(Object.fromEntries(api.requests[2].query)).toEqual({ view: 'errors', max_matches: '5', wait: '20' });
    expect(out).toMatchObject({ running: false, run: { runId: 'r-1', state: 'exited', exitCode: 2 }, view: { matchCount: 1, lines: [{ n: 3, rule: 'go_compile' }] } });
    api.json('POST', '/api/v1/orgs/{}/workspaces/{}/runs/{}/stop', 200, { run_id: 'r-1', stopped: false, already_ended: true });
    expect(await c.workspaces.stopRun('w-1', 'r-1')).toEqual({ stopped: false, alreadyEnded: true });
    await expect(c.workspaces.execBackground('w-1', { command: [] })).rejects.toThrow(TypeError);
  });

  it('builds the open-in-IDE link', async () => {
    api.json('GET', '/api/v1/orgs/{}/workspaces/{}/open', 200, { ide: 'vscode', kind: 'deeplink', url: 'vscode://x', ssh_host: 'h', folder: '/home/u', requires: ['config-ssh'] });
    const l = await client().workspaces.openLink('w-1', 'vscode');
    expect(api.requests[0].query.get('ide')).toBe('vscode');
    expect(l).toMatchObject({ ide: 'vscode', kind: 'deeplink', url: 'vscode://x', sshHost: 'h', requires: ['config-ssh'] });
  });

  it('lists, creates and verifies backups', async () => {
    const backup = { id: 'bk-1', workspace_id: 'w-1', type: 'snapshot', status: 'completed', size: 100, checksum: 'abc', created_at: '2026-11-18T00:00:00Z' };
    api.json('GET', '/api/v1/orgs/{}/workspaces/{}/backups', 200, { backups: [backup], count: 1 });
    api.json('POST', '/api/v1/orgs/{}/workspaces/{}/backups', 201, backup);
    api.json('POST', '/api/v1/orgs/{}/backups/{}/verify', 200, { backup_id: 'bk-1', valid: true, checksum_match: true, verified_at: '2026-11-18T00:01:00Z' });
    const c = client();
    expect((await c.workspaces.listBackups('w-1', { limit: 5 }))[0]).toMatchObject({ id: 'bk-1', size: 100, checksum: 'abc' });
    expect(api.requests[0].query.get('limit')).toBe('5');
    expect((await c.workspaces.createBackup('w-1')).status).toBe('completed');
    expect(await c.workspaces.verifyBackup('bk-1')).toMatchObject({ backupId: 'bk-1', valid: true, checksumMatch: true, errors: [] });
  });

  it('lists and shares apps', async () => {
    api.json('GET', '/api/v1/orgs/{}/workspaces/{}/apps', 200, { apps: [{ slug: 'web', display_name: 'Web', port: 3000, share: 'owner', effective_share: 'owner', can_open: true, share_levels: ['owner', 'members'] }], policy: {} });
    api.json('PATCH', '/api/v1/orgs/{}/workspaces/{}/apps/{}/share', 200, { slug: 'web', share: 'members', effective_share: 'members' });
    const c = client();
    expect((await c.workspaces.listApps('w-1'))[0]).toMatchObject({ slug: 'web', displayName: 'Web', port: 3000, canOpen: true, shareLevels: ['owner', 'members'] });
    expect(await c.workspaces.shareApp('w-1', 'web', 'members')).toMatchObject({ slug: 'web', share: 'members', effectiveShare: 'members' });
    expect(body(1)).toEqual({ share: 'members' });
  });
});

describe('build hosts and lab hosts', () => {
  const lease = { id: 'l-1', pool_id: 'p-1', state: 'active', created_at: '2026-11-18T00:00:00Z' };

  it('renews, kills and reads runs, artifacts and caches', async () => {
    api.json('POST', '/api/v1/orgs/{}/build/leases/{}/renew', 200, lease);
    api.json('POST', '/api/v1/orgs/{}/build/leases/{}/kill', 200, { ...lease, state: 'ended', end_reason: 'killed' });
    api.json('GET', '/api/v1/orgs/{}/build/leases/{}/runs', 200, { runs: [{ id: 'r-1', lease_id: 'l-1', argv: ['make'], command: 'make', state: 'finished', exit_code: 0, duration_ms: 12, started_at: '2026-11-18T00:00:00Z' }] });
    api.json('GET', '/api/v1/orgs/{}/build/leases/{}/runs/{}', 200, { id: 'r-1', lease_id: 'l-1', argv: ['make'], command: 'make', state: 'finished', exit_code: 0 });
    api.json('GET', '/api/v1/orgs/{}/build/leases/{}/artifacts', 200, { artifacts: [{ id: 'a-1', lease_id: 'l-1', name: 'out.tgz', size_bytes: 5, sha256: 'ab', created_at: '2026-11-18T00:00:00Z' }] });
    api.json('GET', '/api/v1/orgs/{}/build/leases/{}/artifacts/{}', 200, { id: 'a-1', lease_id: 'l-1', name: 'out.tgz', size_bytes: 5, sha256: 'ab' });
    api.on('GET', '/api/v1/orgs/{}/build/leases/{}/artifacts/{}/content', (_r, res) => void res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.from([1, 2, 3])));
    api.json('DELETE', '/api/v1/orgs/{}/build/leases/{}/artifacts/{}', 204, undefined);
    const cache = { name: 'npm', scope: 'pool', max_bytes: 1000, used_bytes: 10, entries: [{ id: 'c-1', cache: 'npm', key: 'k', scope: 'pool', size_bytes: 10, sha256: 'ab' }] };
    api.json('GET', '/api/v1/orgs/{}/build/leases/{}/caches', 200, { caches: [cache] });
    api.json('GET', '/api/v1/orgs/{}/build/pools/{}/caches', 200, { caches: [cache] });
    api.json('DELETE', '/api/v1/orgs/{}/build/pools/{}/caches/{}', 204, undefined);
    const c = client();
    expect((await c.buildHosts.renew('l-1', 3600)).id).toBe('l-1');
    expect(body()).toEqual({ ttl_seconds: 3600 });
    expect((await c.buildHosts.kill('l-1', { reason: 'abuse' })).state).toBe('ended');
    expect(body(1)).toEqual({ reason: 'abuse' });
    expect((await c.buildHosts.listRuns('l-1'))[0]).toMatchObject({ id: 'r-1', argv: ['make'], exitCode: 0, durationMs: 12 });
    expect((await c.buildHosts.getRun('l-1', 'r-1')).state).toBe('finished');
    expect((await c.buildHosts.listArtifacts('l-1'))[0]).toMatchObject({ id: 'a-1', name: 'out.tgz', sizeBytes: 5 });
    expect((await c.buildHosts.getArtifact('l-1', 'a-1')).sha256).toBe('ab');
    expect([...(await c.buildHosts.downloadArtifact('l-1', 'a-1'))]).toEqual([1, 2, 3]);
    await c.buildHosts.deleteArtifact('l-1', 'a-1');
    expect((await c.buildHosts.listCaches('l-1'))[0]).toMatchObject({ name: 'npm', maxBytes: 1000, usedBytes: 10, entries: [{ id: 'c-1', key: 'k', sizeBytes: 10 }] });
    expect((await c.buildHosts.listPoolCaches('p-1'))).toHaveLength(1);
    await c.buildHosts.purgePoolCache('p-1', 'npm');
    expect(api.requests.at(-1)!.path).toBe(`/api/v1/orgs/${ORG}/build/pools/p-1/caches/npm`);
  });

  it('runs a command on a lease host, in the background, and reads its log', async () => {
    let n = 0;
    api.on('POST', '/api/v1/orgs/{}/build/leases/{}/exec', (_r, res) => {
      n++;
      if (n === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ run_id: 'r-1', lease_id: 'l-1', exit_code: 2, stdout: 'ok\n', stderr: 'FAIL\n', duration_ms: 9, run: { id: 'r-1', lease_id: 'l-1', state: 'finished', exit_code: 2 } }));
      } else {
        res.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ run_id: 'r-2', lease_id: 'l-1', state: 'started', background: true, run: { id: 'r-2', lease_id: 'l-1', state: 'started' } }));
      }
    });
    api.json('GET', '/api/v1/orgs/{}/build/leases/{}/runs/{}/output', 200, { run: { id: 'r-2', lease_id: 'l-1', state: 'finished', exit_code: 1 }, running: false, log_stored: false, note: 'output not stored (log_scrub_unavailable)', view: { kind: 'errors', stream: 'log', lines: [{ stream: 'log', n: 3, text: 'FAIL pkg/b' }], total_lines: { stdout: 4, stderr: 0 } } });
    const c = client();
    expect(await c.buildHosts.exec('l-1', ['go', 'test', './...'], { cwd: 'src', timeoutSec: 60 })).toMatchObject({ runId: 'r-1', exitCode: 2, stdout: 'ok\n', stderr: 'FAIL\n', run: { state: 'finished' } });
    expect(body()).toEqual({ command: ['go', 'test', './...'], cwd: 'src', timeout_sec: 60 });
    expect(await c.buildHosts.execBackground('l-1', ['make'])).toMatchObject({ id: 'r-2', state: 'started' });
    expect(body(1)).toEqual({ command: ['make'], wait: false });
    const out = await c.buildHosts.runOutput('l-1', 'r-2', { view: { kind: 'errors' } });
    expect(out).toMatchObject({ running: false, logStored: false, note: 'output not stored (log_scrub_unavailable)', run: { id: 'r-2', exitCode: 1 }, view: { kind: 'errors', lines: [{ n: 3, text: 'FAIL pkg/b' }] } });
    expect(api.requests[2].query.get('view')).toBe('errors');
    await expect(c.buildHosts.exec('l-1', [])).rejects.toThrow('the command is empty');
  });

  it('lets a waited lease exec last as long as its command, not the client request timeout', async () => {
    api.on('POST', '/api/v1/orgs/{}/build/leases/{}/exec', async (_r, res) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ run_id: 'r-1', lease_id: 'l-1', exit_code: 0, stdout: 'done\n' }));
    });
    const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: ORG, regionUrls: { us: api.url }, timeoutMs: 100, maxRetries: 0 });
    expect((await c.buildHosts.exec('l-1', ['make'])).stdout).toBe('done\n');
    expect((await c.buildHosts.exec('l-1', ['make'], { timeoutSec: 5 })).stdout).toBe('done\n');
  });

  it('lists, reads and revokes lab hosts', async () => {
    const host = { id: 'h-1', name: 'mac1', status: 'online', labels: { os: 'mac' }, pool_ids: ['p-1'], max_leases: 2, disabled: false, hostname: 'mac1.lan', os: 'darwin', arch: 'arm64', health: 'ok', active_leases: 1 };
    api.json('GET', '/api/v1/orgs/{}/build/lab-hosts', 200, { lab_hosts: [host] });
    api.json('GET', '/api/v1/orgs/{}/build/lab-hosts/{}', 200, host);
    api.json('POST', '/api/v1/orgs/{}/build/lab-hosts/{}/revoke', 200, { ...host, status: 'revoked', disabled: true });
    const c = client();
    expect((await c.labHosts.list({ region: 'us' })).data[0]).toMatchObject({ id: 'h-1', labels: { os: 'mac' }, poolIds: ['p-1'], activeLeases: 1 });
    expect((await c.labHosts.get('h-1')).hostname).toBe('mac1.lan');
    const r = await c.labHosts.revoke('h-1', { reason: 'lost' });
    expect(body(2)).toEqual({ reason: 'lost' });
    expect(r).toMatchObject({ status: 'revoked', disabled: true });
  });
});

describe('Agent Cloud tasks (Keystone lead routes)', () => {
  const task = { id: 'lt-1', lead_grant_id: 'g-1', state: 'queued', engine: 'claude_code', mode: 'edit', repository: 'github.com/acme/app', attempts: 0, created_at: '2026-11-18T00:00:00Z' };

  it('creates, lists, gets and cancels under the current grant', async () => {
    api.json('POST', '/api/v1/orgs/{}/build/leads/{}/tasks', 201, task);
    api.json('GET', '/api/v1/orgs/{}/build/leads/{}/tasks', 200, { tasks: [task] });
    api.json('GET', '/api/v1/orgs/{}/build/leads/{}/tasks/{}', 200, task);
    api.json('POST', '/api/v1/orgs/{}/build/leads/{}/tasks/{}/stop', 200, { ...task, state: 'cancelled', end_reason: 'stopped_by_lead' });
    const c = client();
    const t = await c.agentCloud.createTask({ repository: 'github.com/acme/app', brief: 'fix the flaky test', engine: 'claude_code', mode: 'edit', governanceMode: 'enforce', target: 'pool', poolId: 'p-1' });
    expect(api.requests[0].path).toBe(`/api/v1/orgs/${ORG}/build/leads/current/tasks`);
    expect(body()).toEqual({ repository: 'github.com/acme/app', brief: 'fix the flaky test', engine: 'claude_code', mode: 'edit', governance_mode: 'enforce', target: 'pool', pool_id: 'p-1' });
    expect(t).toMatchObject({ id: 'lt-1', state: 'queued', engine: 'claude_code', leadGrantId: 'g-1' });
    expect((await c.agentCloud.listTasks({ state: 'open', limit: 5 }))[0].id).toBe('lt-1');
    expect(api.requests[1].query.get('state')).toBe('open');
    expect((await c.agentCloud.getTask('lt-1', { grantId: 'g-1' })).state).toBe('queued');
    expect(api.requests[2].path).toBe(`/api/v1/orgs/${ORG}/build/leads/g-1/tasks/lt-1`);
    const cancelled = await c.agentCloud.cancelTask('lt-1');
    expect(cancelled).toMatchObject({ state: 'cancelled', endReason: 'stopped_by_lead' });
  });

  it('is refused for an API key with the server person_required code', async () => {
    api.json('POST', '/api/v1/orgs/{}/build/leads/{}/tasks', 403, errorBody('person_required', 'only a person may lead'));
    const err = await client().agentCloud.createTask({ repository: 'r', brief: 'b', engine: 'codex' }).catch((e) => e);
    expect(err.code).toBe('person_required');
    expect(err.status).toBe(403);
  });
});

describe('account', () => {
  const offer = { plan: 'pro', name: 'Pro', monthly_minor: 2500, annual_monthly_minor: 2000, currency: 'USD', per_seat: false, included_vcpu_hours: 1500, max_concurrent_boxes: 20, max_vcpu_per_box: 8, network_egress: true, max_lease_hours: 4, object_storage_gb: 50, overage_allowed: true, overage_minor_per_vcpu_hour: 6, features: ['workspaces'] };
  const state = { plan: 'pro', interval: 'month', paid_seats: 1, overage_enabled: false, cancel_at_period_end: false, current_period_end: '2026-12-01T00:00:00Z' };

  it('reads the billing page', async () => {
    api.json('GET', '/api/v1/orgs/{}/sandscale/billing', 200, { state, offer, balance: { month: '2026-11', resets_at: '2026-12-18T09:30:00Z', period_start: '2026-11-18T09:30:00Z', period_end: '2026-12-18T09:30:00Z', period_kind: 'billing_period', allowance_prorated: true, included_vcpu_hours: '750', used_vcpu_hours: '10', remaining_vcpu_hours: '740', overage_vcpu_hours: '0' }, plans: [offer] });
    const b = await client().account.billing();
    expect(api.requests[0].path).toBe(`/api/v1/orgs/${ORG}/sandscale/billing`);
    expect(b.state).toMatchObject({ plan: 'pro', interval: 'month', paidSeats: 1, overageEnabled: false });
    expect(b.offer).toMatchObject({ plan: 'pro', monthlyMinor: 2500, includedVcpuHours: 1500, overageMinorPerVcpuHour: 6 });
    expect(b.balance).toMatchObject({ month: '2026-11', remainingVcpuHours: '740', periodKind: 'billing_period', allowanceProrated: true });
    expect(b.balance.periodStart).toEqual(new Date('2026-11-18T09:30:00Z'));
    expect(b.balance.periodEnd).toEqual(new Date('2026-12-18T09:30:00Z'));
    expect(b.balance.resetsAt).toEqual(b.balance.periodEnd);
    expect(b.plans).toHaveLength(1);
  });

  it('reads the holiday boost', async () => {
    api.json('GET', '/api/v1/orgs/{}/sandscale/billing/holiday-boost', 200, {
      open: true, claimed: true, can_claim: false, reason: 'boost_person_claimed',
      offer: { plan: 'pro', extra_hours: 3000, plan_hours: 1500, multiplier: 3, ends_at: '2027-01-03T23:59:00Z', headline: '3x hours', details: ['Concurrent boxes x2'],
        before: { daily_hours: 15, max_boxes: 3, max_vcpu_per_box: 2, max_box_memory_gib: 4 }, fine_print: ['Ends 3 Jan 23:59 UTC'] },
      retry_at: '2026-12-23T13:00:00Z',
      claim: { plan: 'pro', extra_hours: 3000, used_hours: 10.5, left_hours: 2989.5, claimed_at: '2026-12-22T10:00:00Z', ends_at: '2027-01-03T23:59:00Z', active: true, daily_factor: 3, box_factor: 2, vcpu_factor: 2 },
    });
    const b = await client().account.holidayBoost();
    expect(api.requests[0].path).toBe(`/api/v1/orgs/${ORG}/sandscale/billing/holiday-boost`);
    expect(b).toMatchObject({ open: true, claimed: true, canClaim: false, reason: 'boost_person_claimed' });
    expect(b.offer).toMatchObject({ plan: 'pro', extraHours: 3000, multiplier: 3, details: ['Concurrent boxes x2'] });
    expect(b.claim).toMatchObject({ active: true, usedHours: 10.5, leftHours: 2989.5, boxFactor: 2 });
    expect(b.claim?.endsAt).toEqual(new Date('2027-01-03T23:59:00Z'));
    expect(b.offer?.before).toEqual({ dailyHours: 15, maxBoxes: 3, maxVcpuPerBox: 2, maxBoxMemoryGib: 4 });
    expect(b.offer?.finePrint).toEqual(['Ends 3 Jan 23:59 UTC']);
    expect(b.retryAt).toEqual(new Date('2026-12-23T13:00:00Z'));
  });

  it('reads the open source program', async () => {
    api.json('GET', '/api/v1/orgs/{}/sandscale/billing/open-source-program', 200, {
      applications: [{ id: 'a1', repository: 'acme/widget', github_username: 'acme', status: 'approved', renewal: false, requested_at: '2026-12-01T00:00:00Z', decided_at: '2026-12-02T00:00:00Z', decision_reason: 'Maintainer confirmed.' }],
      program: { id: 'p1', repository: 'acme/widget', term_start: '2026-12-02T00:00:00Z', term_end: '2027-06-02T00:00:00Z', benefit: 'trial', after_end: 'free', live: true, renewed: false },
      guide: [{ key: 'repo_age', text: 'The repository is 12 months old or more.' }], benefit_months: 6, notice_days: 14, can_apply: false, apply_refusal: 'oss_program_live', renewal: false,
    });
    const s = await client().account.openSourceProgram();
    expect(api.requests[0].path).toBe(`/api/v1/orgs/${ORG}/sandscale/billing/open-source-program`);
    expect(s).toMatchObject({ canApply: false, applyRefusal: 'oss_program_live', benefitMonths: 6, renewal: false });
    expect(s.applications[0]).toMatchObject({ repository: 'acme/widget', status: 'approved', decisionReason: 'Maintainer confirmed.' });
    expect(s.program).toMatchObject({ benefit: 'trial', afterEnd: 'free', live: true });
    expect(s.program?.termEnd).toEqual(new Date('2027-06-02T00:00:00Z'));
    expect(s.guide).toHaveLength(1);
  });

  it('reads the published table\'s keys of an offer', async () => {
    const o = { ...offer, network_mode: 'open', max_session_hours: 24, burst_multiplier: 4, max_workspaces: -1, public_previews: true, audit_retention_days: 90 };
    api.json('GET', '/api/v1/orgs/{}/sandscale/billing', 200, { state, offer: o, balance: {}, plans: [o] });
    const b = await client().account.billing();
    expect(b.offer).toMatchObject({ networkMode: 'open', maxSessionHours: 24, burstMultiplier: 4, maxWorkspaces: -1, publicPreviews: true, auditRetentionDays: 90 });
    expect(b.offer.networkNote).toBe('');
  });

  it('changes the plan, switches overage, withdraws a downgrade and starts a checkout (the server decides)', async () => {
    api.json('POST', '/api/v1/orgs/{}/sandscale/billing/plan', 200, state);
    api.json('PUT', '/api/v1/orgs/{}/sandscale/billing/overage', 200, { state: { ...state, overage_enabled: true }, offer });
    api.json('DELETE', '/api/v1/orgs/{}/sandscale/billing/plan/pending', 200, state);
    api.json('POST', '/api/v1/orgs/{}/sandscale/billing/checkout', 201, { id: 'cs_1', url: 'https://checkout.example.com/cs_1', plan: 'team', interval: 'year', seats: 3, expires_at: '2026-11-18T01:00:00Z' });
    const c = client();
    expect((await c.account.changePlan({ plan: 'team', interval: 'year', seats: 3 })).plan).toBe('pro');
    expect(body()).toEqual({ plan: 'team', interval: 'year', seats: 3 });
    expect((await c.account.setOverage(true)).overageEnabled).toBe(true);
    expect(body(1)).toEqual({ enabled: true });
    expect((await c.account.cancelPendingPlanChange()).plan).toBe('pro');
    const co = await c.account.checkout({ plan: 'team', interval: 'year', seats: 3 });
    expect(co).toMatchObject({ id: 'cs_1', url: 'https://checkout.example.com/cs_1', seats: 3 });
  });

  it('maps the server refusals of plan calls to typed errors', async () => {
    api.json('PUT', '/api/v1/orgs/{}/sandscale/billing/overage', 409, errorBody('overage_not_in_plan', 'the plan has no overage'));
    api.json('POST', '/api/v1/orgs/{}/sandscale/billing/plan', 409, errorBody('checkout_required', 'start a checkout'));
    const c = client();
    expect(await c.account.setOverage(true).catch((e) => e)).toBeInstanceOf(EntitlementError);
    const err = await c.account.changePlan({ plan: 'pro' }).catch((e) => e);
    expect(err.code).toBe('checkout_required');
    expect(err.status).toBe(409);
  });

  it('reads usage and regions', async () => {
    api.json('GET', '/api/v1/sandscale/usage', 200, { month: '2026-11', vcpu_seconds_used: 100, vcpu_seconds_left: 900, running_boxes: 2, running_by_region: { us1: 1, eu1: 1 }, code_mode: { runs: 7, vcpu_seconds: 12 } });
    api.json('GET', '/api/v1/regions', 200, { regions: [{ id: 'us1', status: 'live', api_url: 'https://api.us.sandscale.dev' }] });
    const c = client();
    expect(await c.account.usage()).toMatchObject({ month: '2026-11', vcpuSecondsUsed: 100, vcpuSecondsLeft: 900, runningBoxes: 2, runningByRegion: { us1: 1, eu1: 1 }, codeMode: { runs: 7, vcpuSeconds: 12 } });
    expect(await c.account.regions()).toMatchObject([{ id: 'us1', status: 'live', apiUrl: 'https://api.us.sandscale.dev' }]);
  });

  it('reads the fair-use usage fields and the identity links', async () => {
    api.json('GET', '/api/v1/sandscale/usage', 200, {
      month: '2026-11', vcpu_seconds_used: 10, vcpu_seconds_left: 90, running_boxes: 0, running_by_region: {},
      limits: { plan: 'free', max_boxes: 2, vcpu_seconds: 540000, gpus: false, fair_use: true, daily_vcpu_seconds: 54000, ramp_days: 7, ramp_max_boxes: 1, ramp_daily_vcpu_seconds: 18000, trust_github_min_age_days: 90 },
      daily: { window_seconds: 86400, used_vcpu_seconds: 54000, limit_vcpu_seconds: 54000, left_vcpu_seconds: 0, at_cap: true, retry_at: '2026-11-19T10:01:00Z' },
      period: { starts_at: '2026-10-31T12:00:00Z', resets_at: '2026-11-30T12:00:00Z', used_vcpu_seconds: 10, limit_vcpu_seconds: 540000, left_vcpu_seconds: 539990 },
      ramp: { active: true, ends_at: '2026-11-25T00:00:00Z', max_boxes: 1, daily_vcpu_seconds: 18000, trust_signals: [], lift_with: ['github_account'], github_min_age_days: 90 },
      free: { claim: 'held' },
    });
    api.json('GET', '/api/v1/sandscale/identity', 200, { github_linked: true, github_linked_at: '2026-11-18T00:00:00Z', github_account_old_enough: false, card_verified: false, card_refusal: 'account_exists' });
    api.json('POST', '/api/v1/sandscale/identity/github/start', 200, { authorize_url: 'https://github.com/login/oauth/authorize?x=1', state: 's1', expires_at: '2026-11-18T00:10:00Z' });
    api.json('POST', '/api/v1/sandscale/identity/github/complete', 200, { github_linked: true, github_account_old_enough: true, card_verified: false, card_refusal: '' });
    const c = client();
    const u = await c.account.usage();
    expect(u.limits).toMatchObject({ fairUse: true, dailyVcpuSeconds: 54000, rampMaxBoxes: 1 });
    expect(u.daily).toMatchObject({ atCap: true, retryAt: new Date('2026-11-19T10:01:00Z'), leftVcpuSeconds: 0 });
    expect(u.period).toMatchObject({ resetsAt: new Date('2026-11-30T12:00:00Z'), leftVcpuSeconds: 539990 });
    expect(u.ramp).toMatchObject({ active: true, liftWith: ['github_account'], githubMinAgeDays: 90 });
    expect(u.freeClaim).toBe('held');
    expect(await c.account.identity()).toMatchObject({ githubLinked: true, githubAccountOldEnough: false, cardRefusal: 'account_exists' });
    expect(await c.account.githubStart()).toMatchObject({ authorizeUrl: 'https://github.com/login/oauth/authorize?x=1', state: 's1' });
    expect(await c.account.githubComplete('code', 's1')).toMatchObject({ githubLinked: true, githubAccountOldEnough: true });
  });

  it('creates, rotates and deletes API keys; the key is shown once and never printed', async () => {
    const key = { id: 'k-1', name: 'ci', key_prefix: 'ssk_ab', scopes: ['sandbox:use'], expires_at: '2026-12-18T00:00:00Z', created_at: '2026-11-18T00:00:00Z', state: 'active' };
    api.json('GET', '/api/v1/account/api-keys', 200, { api_keys: [key], limits: { max_days: 90, max_active: 10 } });
    api.json('POST', '/api/v1/account/api-keys', 201, { ...key, key: 'ssk_live_secret_1' });
    api.json('POST', '/api/v1/account/api-keys/{}/rotate', 200, { ...key, id: 'k-2', key: 'ssk_live_secret_2', rotated_from: 'k-1', previous_expires_at: '2026-11-18T00:05:00Z' });
    api.json('DELETE', '/api/v1/account/api-keys/{}', 204, undefined);
    const c = client();
    const list = await c.account.listApiKeys();
    expect(list.limits).toEqual({ maxDays: 90, maxActive: 10 });
    expect(list.apiKeys[0]).toMatchObject({ id: 'k-1', keyPrefix: 'ssk_ab', state: 'active' });
    const created = await c.account.createApiKey({ name: 'ci', scopes: ['sandbox:use'], expiresAt: new Date('2026-12-18T00:00:00Z') });
    expect(body(1)).toEqual({ name: 'ci', expires_at: '2026-12-18T00:00:00.000Z', scopes: ['sandbox:use'] });
    expect(created.key).toBe('ssk_live_secret_1');
    expect(JSON.stringify(created)).not.toContain('ssk_live_secret_1');
    expect(JSON.stringify(created.raw)).not.toContain('ssk_live_secret_1');
    const rotated = await c.account.rotateApiKey('k-1', { overlapSeconds: 300 });
    expect(body(2)).toEqual({ overlap_seconds: 300 });
    expect(rotated).toMatchObject({ id: 'k-2', rotatedFrom: 'k-1', key: 'ssk_live_secret_2' });
    expect(JSON.stringify(rotated)).not.toContain('ssk_live_secret_2');
    await c.account.deleteApiKey('k-1');
    expect(api.requests[3].method).toBe('DELETE');
  });
});

describe('growDisk', () => {
  it('grows a running sandbox disk to the size asked', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/disk', 200, { id: 'sb', disk_mb: 40960, previous_disk_mb: 10240, extra_disk_mb: 30720 });
    const r = await client().sandboxes.growDisk('sb', 40960);
    expect(r).toMatchObject({ disk_mb: 40960, previous_disk_mb: 10240, extra_disk_mb: 30720 });
    expect(body(0)).toEqual({ disk_mb: 40960 });
  });
});

describe('keepAwake and prepare', () => {
  it('keepAwake retries a waking sandbox after Retry-After, then succeeds', async () => {
    let n = 0;
    api.on('POST', '/api/v1/sandbox/instances/{}/keep-awake', (_r, res) => {
      n++;
      if (n === 1) return send(res, 503, errorBody('sandbox_waking', 'resuming'), { 'Retry-After': '2' });
      send(res, 200, { id: 'sb', keep_awake: true, ttl_seconds: 60 });
    });
    const r = await client().sandboxes.keepAwake('sb', 60, { reason: 'waiting' });
    expect(r.keep_awake).toBe(true);
    expect(n).toBe(2);
    expect(sleeps).toEqual([2000]);
    expect(body(0)).toEqual({ ttl_seconds: 60, reason: 'waiting' });
  });

  it('keepAwake raises SandboxWakingError after its retries', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/keep-awake', 503, errorBody('sandbox_waking', 'resuming'), { 'Retry-After': '1' });
    await expect(client().sandboxes.keepAwake('sb', 60)).rejects.toBeInstanceOf(SandboxWakingError);
    expect(api.requests).toHaveLength(4);
  });

  it('prepare never throws, even for a waking sandbox', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/prepare', 503, errorBody('sandbox_waking', 'resuming'));
    client().sandboxes.prepare('sb');
    await new Promise((r) => setTimeout(r, 50));
    expect(api.requests).toHaveLength(1);
  });
});

describe('error codes become typed errors', () => {
  it('maps image_updating to a retryable ImageUpdatingError; a start is retried only with its one Idempotency-Key', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 503, errorBody('image_updating', 'Sandscale is updating the builtin:node image'), { 'Retry-After': '30' });
    const err = await client().sandboxes.create({ template: 'builtin:node' }).catch((e) => e);
    expect(err).toBeInstanceOf(ImageUpdatingError);
    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBe(30000);
    expect(err.code).toBe('image_updating');
    // Nothing was started (technical-issue #40), and every start carries an Idempotency-Key of
    // its own (technical-issue #28), so the SDK asks again after Retry-After with the same key:
    // a retry can never start a second box.
    const keys = api.requests.map((r) => r.headers['idempotency-key']);
    expect(keys.length).toBeGreaterThan(1);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBeTruthy();
    expect(sleeps.every((ms) => ms === 30000)).toBe(true);
  });

  it('maps sandbox_waking to a retryable SandboxWakingError with Retry-After', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/exec', 503, errorBody('sandbox_waking', 'the sandbox is resuming'), { 'Retry-After': '2' });
    const err = await client().sandboxes.run('sb', ['true']).catch((e) => e);
    expect(err).toBeInstanceOf(SandboxWakingError);
    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err).toBeInstanceOf(ServerError);
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBe(2000);
    expect(err.code).toBe('sandbox_waking');
    expect(api.requests).toHaveLength(1); // a mutation is never retried by the SDK
  });

  it('retries a safe call that meets sandbox_waking', async () => {
    let n = 0;
    api.on('GET', '/api/v1/sandbox/instances/{}', (_r, res) => {
      n++;
      if (n === 1) return send(res, 503, errorBody('sandbox_waking', 'resuming'), { 'Retry-After': '1' });
      send(res, 200, { id: 'sb', status: 'running' });
    });
    expect((await client().sandboxes.get('sb')).status).toBe('running');
    expect(sleeps).toEqual([1000]);
  });

  it('sorts plan refusals as entitlement errors and a stale entitlement as retryable', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 402, errorBody('network_not_in_plan', 'network is not in the Free plan'));
    const e1 = await client().sandboxes.create({ network: 'allowlist' }).catch((e) => e);
    expect(e1).toBeInstanceOf(EntitlementError);
    expect(e1.code).toBe('network_not_in_plan');
    api.json('POST', '/api/v1/sandbox/instances', 503, errorBody('entitlement_unavailable', 'another region is stale'), { 'Retry-After': '30' });
    const e2 = await client().sandboxes.create().catch((e) => e);
    expect(e2).toBeInstanceOf(ServiceUnavailableError);
    expect(e2).not.toBeInstanceOf(EntitlementError);
    expect(e2.retryAfterMs).toBe(30000);
  });

  it('403 feature_not_in_plan and public_preview_not_in_plan are entitlement errors', async () => {
    api.json('POST', '/api/v1/orgs/{}/workspaces', 403, errorBody('feature_not_in_plan', 'workspaces are not in the Free plan'));
    expect(await client().workspaces.create({ name: 'a' }).catch((e) => e)).toBeInstanceOf(EntitlementError);
    api.json('POST', '/api/v1/orgs/{}/workspaces', 403, {
      error: { code: 'feature_not_in_plan', message: 'Workspaces are on the Pro plan.', request_id: 'r1', feature: 'sandscale.workspaces', feature_title: 'Workspaces', gives: 'Long-lived environments.', plan: 'pro', plan_name: 'Pro' },
    });
    const typed = await client().workspaces.create({ name: 'a' }).catch((e) => e);
    expect(typed).toBeInstanceOf(EntitlementError);
    expect(typed.planRefusal).toEqual({ feature: 'sandscale.workspaces', featureTitle: 'Workspaces', gives: 'Long-lived environments.', plan: 'pro', planName: 'Pro' });
    // Build Hosts carries the same fields in details.
    const pool = parseErrorBody(403, 'Forbidden', JSON.stringify({ error: { code: 'feature_not_in_plan', message: 'Your own cloud account (BYOC) is on the Enterprise plan.', details: { field: 'backend', feature: 'sandscale.byoc', plan: 'enterprise', plan_name: 'Enterprise' } } }), new Headers());
    expect(pool).toBeInstanceOf(EntitlementError);
    expect(pool.planRefusal).toMatchObject({ feature: 'sandscale.byoc', plan: 'enterprise', planName: 'Enterprise' });
    api.json('POST', '/api/v1/sandbox/instances/{}/ports/{}/preview-links', 403, errorBody('public_preview_not_in_plan', 'upgrade'));
    expect(await client().sandboxes.createPreviewLink('sb', 1, { visibility: 'public' }).catch((e) => e)).toBeInstanceOf(EntitlementError);
  });
});

describe('lease and vault plan limits', () => {
  it('reads the lease, lab host and vault allowances of a plan offer', async () => {
    const offer = { plan: 'free', name: 'Free', max_lease_hours: 1, max_concurrent_leases: 1, max_vcpu_per_lease: 2, lease_network: 'registry', max_lab_hosts: -1, lab_hosts_per_seat: true, max_vault_stores: 1, max_vault_secrets: -1 };
    api.json('GET', '/api/v1/orgs/{}/sandscale/billing', 200, { state: { plan: 'free' }, offer, balance: {}, plans: [offer] });
    const b = await client().account.billing();
    expect(b.offer).toMatchObject({ maxLeaseHours: 1, maxConcurrentLeases: 1, maxVcpuPerLease: 2, leaseNetwork: 'registry', maxLabHosts: -1, labHostsPerSeat: true, maxVaultStores: 1, maxVaultSecrets: -1 });
  });

  it.each([
    ['lease_duration_limit', { field: 'ttl_seconds', max_seconds: 3600, plan: 'free', max_lease_hours: 1 }],
    ['lease_vcpu_limit', { plan: 'free', max_vcpus: 2, vcpus: 4 }],
    ['lease_concurrent_limit', { plan: 'free', max_concurrent_leases: 1, open_leases: 1 }],
    ['lab_host_limit', { plan: 'free', max_lab_hosts: 1, lab_hosts: 1 }],
    ['vault_secret_limit', undefined],
    ['vault_store_limit', undefined],
  ])('402 %s is a LimitExceededError that is not retried', async (code, details) => {
    api.json('POST', '/api/v1/orgs/{}/build/pools/{}/leases', 402, errorBody(code, 'Upgrade the plan', details ? { details } : {}));
    const err = await client().buildHosts.start('p').catch((e) => e);
    expect(err).toBeInstanceOf(LimitExceededError);
    expect(err).not.toBeInstanceOf(EntitlementError);
    expect(err.code).toBe(code);
    if (details) expect(err.limitInfo.plan).toBe('free');
    if (code === 'lease_vcpu_limit') expect(err.limitInfo).toMatchObject({ plan: 'free', max: 2 });
    expect(err.status).toBe(402);
    if (details) expect(err.details).toMatchObject(details);
    expect(api.requests).toHaveLength(1);
  });

  it('a lease during the new-account ramp is a FreeNewAccountLimitError with its lift and end', async () => {
    api.json('POST', '/api/v1/orgs/{}/build/pools/{}/leases', 429, errorBody('free_new_account_limit', 'New accounts take no build host leases in their first days.',
      { details: { limit: 'ramp_leases', allowed: 0, used: 0, plan: 'free', ramp_ends_at: '2026-12-13T10:00:00Z', lift: ['github_account'], lift_github_min_age_days: 90 } }));
    const err = await client().buildHosts.start('p').catch((e) => e);
    expect(err).toBeInstanceOf(FreeNewAccountLimitError);
    expect(err.fairUse.limit).toBe('ramp_leases');
    expect(err.lift).toEqual(['github_account']);
    expect(err.rampEndsAt).toEqual(new Date('2026-12-13T10:00:00Z'));
  });

  it('lease_not_in_plan is an entitlement error', async () => {
    api.json('POST', '/api/v1/orgs/{}/build/pools/{}/leases', 402, errorBody('lease_not_in_plan', 'misconfigured'));
    expect(await client().buildHosts.start('p').catch((e) => e)).toBeInstanceOf(EntitlementError);
  });
});

describe('private networks', () => {
  const member = { sandbox_id: 'sb', status: 'running', joined_at: '2026-12-01T00:00:00Z', services: [{ name: 'db', port: 5432 }], bytes_in_today: 2048, bytes_out_today: 10 };

  it('creates and forks with the private network fields', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, { id: 'sb', status: 'running' });
    api.json('POST', '/api/v1/sandbox/instances/{}/fork', 200, { id: 'f', status: 'done', started: 1, children: [] });
    const c = client();
    await c.sandboxes.create({ privateNetwork: true, services: [{ name: 'db', port: 5432 }] });
    expect(body(0)).toEqual({ private_network: true, services: [{ name: 'db', port: 5432 }] });
    await c.sandboxes.fork('sb', { count: 2, privateNetwork: false });
    expect(body(1)).toEqual({ count: 2, private_network: false });
  });

  it('joins, leaves and sets services', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/private-network', 200, { sandbox_id: 'sb', network_id: 'u:me', scope: 'own_boxes', joined_at: '2026-12-01T00:00:00Z' });
    api.json('DELETE', '/api/v1/sandbox/instances/{}/private-network', 200, { sandbox_id: 'sb' });
    api.json('PUT', '/api/v1/sandbox/instances/{}/services', 200, { sandbox_id: 'sb', network_id: 'u:me', services: [{ name: 'api', port: 8080 }], reaches: [] });
    api.json('GET', '/api/v1/sandbox/instances/{}/services', 200, {
      sandbox_id: 'sb', network_id: 'u:me', services: [], reaches: [{ names: ['db.me.internal'], address: '127.77.0.1', port: 5432, sandbox_id: 'sb2' }],
    });
    const c = client();
    const m = await c.sandboxes.joinPrivateNetwork('sb');
    expect(m).toMatchObject({ sandboxId: 'sb', networkId: 'u:me', scope: 'own_boxes' });
    expect(m.joinedAt?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect((await c.sandboxes.leavePrivateNetwork('sb')).networkId).toBeUndefined();
    const set = await c.sandboxes.setServices('sb', [{ name: 'api', port: 8080 }]);
    expect(body(2)).toEqual({ services: [{ name: 'api', port: 8080 }] });
    expect(set.services).toEqual([{ name: 'api', port: 8080 }]);
    expect((await c.sandboxes.services('sb')).reaches).toEqual([{ names: ['db.me.internal'], address: '127.77.0.1', port: 5432, sandboxId: 'sb2' }]);
  });

  it('lists, reads, kills, lifts and sets the policy', async () => {
    api.json('GET', '/api/v1/sandbox/private-networks', 200, { organization_killed: false, networks: [{ network_id: 'u:me', scope: 'own_boxes', killed: false, members: [member] }] });
    api.json('GET', '/api/v1/sandbox/private-networks/{}', 200, { network_id: 'u:me', scope: 'own_boxes', killed: true, members: [] });
    api.json('POST', '/api/v1/sandbox/private-networks/{}/kill', 200, { network_id: 'u:me', killed: true });
    api.json('DELETE', '/api/v1/sandbox/private-networks/{}/kill', 200, { network_id: 'u:me', killed: false });
    api.json('POST', '/api/v1/sandbox/private-networks:kill-all', 200, { killed: true });
    api.json('DELETE', '/api/v1/sandbox/private-networks:kill-all', 200, { killed: false });
    api.json('GET', '/api/v1/sandbox/policy/private-network', 200, { mode: 'off', wider_peers: false, projects: {}, plan_scope: 'own_boxes', available: true });
    api.json('PUT', '/api/v1/sandbox/policy/private-network', 200, { mode: 'own_boxes', wider_peers: false, projects: { p1: 'off' }, plan_scope: 'own_boxes', available: true });
    const c = client();
    const list = await c.privateNetworks.list();
    expect(list.networks[0].members[0]).toMatchObject({ sandboxId: 'sb', bytesInToday: 2048, services: [{ name: 'db', port: 5432 }] });
    expect((await c.privateNetworks.get('u:me')).killed).toBe(true);
    await c.privateNetworks.kill('u:me', { reason: 'incident' });
    expect(body(2)).toEqual({ reason: 'incident' });
    await c.privateNetworks.lift('u:me');
    await c.privateNetworks.killAll();
    await c.privateNetworks.liftAll();
    expect((await c.privateNetworks.getPolicy()).planScope).toBe('own_boxes');
    const p = await c.privateNetworks.setPolicy({ mode: 'own_boxes', projects: { p1: 'off' } });
    expect(body(7)).toEqual({ mode: 'own_boxes', wider_peers: false, projects: { p1: 'off' } });
    expect(p.projects).toEqual({ p1: 'off' });
  });
});

describe('route contract', () => {
  it.skipIf(!hasInventory())('the server mounts every route these services call', () => {
    const mounted = mountedRoutes();
    expect(seen.size).toBeGreaterThan(60);
    const missing = [...seen].filter((r) => !mounted.has(r));
    expect(missing, `routes called that the server does not mount: ${missing.join(', ')}`).toEqual([]);
  });
});
