// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sandscale, ServerError } from '../src/index.js';
import { MockServer, send } from './mock.js';

let api: MockServer;
beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1' });
  c.transport.sleep = async () => undefined;
  return c;
}

describe('capabilities', () => {
  it('merges the server answers and takes the reset time from the server', async () => {
    api.json('GET', '/api/v1/sandbox/launch-options', 200, {
      can_start: true,
      templates: [
        { id: 'builtin:base', startable: true, description: 'Python 3, Node.js' },
        { id: 'builtin:python', startable: false, reason: 'not available here' },
      ],
      size: { max_cpu: 4, max_mem_mb: 8192, default_cpu: 1, default_mem_mb: 512 },
      ttl: { default_seconds: 3600, max_seconds: 86400 },
      network: {
        options: [
          { value: 'none', available: true },
          { value: 'allowlist', available: false, reason: 'turn on a preset first' },
        ],
      },
      features: { snapshots: { available: true }, ssh: { available: false } },
    });
    api.json('GET', '/api/v1/sandbox/quota', 200, { active_instances: 1, max_instances: 5, plan: 'pro', plan_name: 'Pro', plan_upgradable: true });
    api.json('GET', '/api/v1/sandscale/usage', 200, {
      limits: { vcpu_seconds: 720000 },
      vcpu_seconds_used: 36000,
      vcpu_seconds_left: 684000,
      month: '2026-11',
      period: { starts_at: '2026-11-07T00:00:00Z', resets_at: '2026-12-07T00:00:00Z' },
    });
    api.json('GET', '/api/v1/regions', 200, { regions: [{ id: 'us1', status: 'live' }, { id: 'eu1', status: 'live' }] });
    api.json('GET', '/api/v1/workstations/launch-options', 200, {
      can_create: true,
      limits: { max_workstations: 10, used: 3, max_vcpu: 16, disk_gb: 50, max_awake_hours: 24, max_idle_minutes: 480 },
    });
    const c = await client().capabilities();
    expect(c.plan).toEqual({ code: 'pro', name: 'Pro', upgradable: true });
    expect(c.limits).toMatchObject({ maxVcpuPerBox: 4, maxMemMb: 8192, maxConcurrentBoxes: 5, runningBoxes: 1, maxTtlSeconds: 86400, network: ['none'] });
    expect(c.limits.networkUnavailable).toEqual({ allowlist: 'turn on a preset first' });
    expect(c.templates.map((t) => [t.id, t.startable])).toEqual([['builtin:base', true], ['builtin:python', false]]);
    expect(c.features).toEqual({ snapshots: true, ssh: false });
    expect(c.usage).toEqual({
      available: true,
      vcpuHoursUsed: 10,
      vcpuHoursIncluded: 200,
      vcpuHoursRemaining: 190,
      resetsAt: '2026-12-07T00:00:00Z',
      windowStart: '2026-11-07T00:00:00Z',
      month: '2026-11',
    });
    expect(c.regions.map((r) => r.id)).toEqual(['us1', 'eu1']);
    expect(c.workstations).toEqual({
      available: true,
      used: 3,
      max: 10,
      maxVcpu: 16,
      diskGb: 50,
      maxAwakeHours: 24,
      maxIdleMinutes: 480,
      canCreate: true,
    });
  });

  it('reports the workstation refusal and unlimited counts as the server says them', async () => {
    api.json('GET', '/api/v1/sandbox/launch-options', 200, { templates: [] });
    api.json('GET', '/api/v1/sandbox/quota', 200, { plan: 'max' });
    api.json('GET', '/api/v1/sandscale/usage', 200, {});
    api.json('GET', '/api/v1/workstations/launch-options', 200, {
      can_create: false,
      refusal: { code: 'workstation_limit', message: 'The organization has 10 of 10 workstations.' },
      limits: { max_workstations: -1, used: 10, max_vcpu: 16, disk_gb: 50, max_awake_hours: 24, max_idle_minutes: 480 },
    });
    const c = await client().capabilities();
    expect(c.workstations).toMatchObject({
      available: true,
      max: 'unlimited',
      canCreate: false,
      cannotCreate: { code: 'workstation_limit', reason: 'The organization has 10 of 10 workstations.' },
    });
  });

  it('reports usage as unavailable without billing:read and still answers', async () => {
    api.json('GET', '/api/v1/sandbox/launch-options', 200, { can_start: false, refusal: { code: 'quota_exceeded', message: 'full' }, templates: [] });
    api.json('GET', '/api/v1/sandbox/quota', 200, { plan: 'free' });
    api.json('GET', '/api/v1/sandscale/usage', 403, { error: { code: 'forbidden', message: 'billing:read is required' } });
    const c = await client().capabilities();
    expect(c.usage).toEqual({ available: false, code: 'forbidden', reason: 'billing:read is required' });
    expect(c.cannotStart).toEqual({ code: 'quota_exceeded', reason: 'full' });
    expect(c.regions).toEqual([]);
    expect(c.workstations.available).toBe(false);
  });
});

describe('idempotent create', () => {
  it('sends the key and retries a failed start with it', async () => {
    let n = 0;
    api.on('POST', '/api/v1/sandbox/instances', (_req, res) => {
      n++;
      if (n === 1) return send(res, 503, { error: { code: 'service_unavailable', message: 'retry' } });
      send(res, 201, { id: 'sb-1', status: 'running', created_at: '2026-11-19T00:00:00Z' });
    });
    const box = await client().sandboxes.create({ idempotencyKey: 'agent-retry-0001', network: 'none' });
    expect(box.id).toBe('sb-1');
    expect(n).toBe(2);
    expect(api.requests.map((r) => r.headers['idempotency-key'])).toEqual(['agent-retry-0001', 'agent-retry-0001']);
    expect(JSON.parse(api.requests[0]!.body)).toEqual({ network: 'none' });
  });

  it('gives a start without a key one of its own, the same on every retry of it (technical-issue #28)', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 503, { error: { code: 'service_unavailable', message: 'retry' } });
    const c = client();
    await expect(c.sandboxes.create({})).rejects.toBeInstanceOf(ServerError);
    const first = api.requests.map((r) => r.headers['idempotency-key']);
    expect(first.length).toBeGreaterThan(1);
    expect(first[0]).toMatch(/^create-[0-9a-f]{32}$/);
    expect(new Set(first).size).toBe(1);
    await expect(c.sandboxes.create({})).rejects.toBeInstanceOf(ServerError);
    expect(api.requests[first.length]!.headers['idempotency-key']).not.toBe(first[0]);
  });

  it('carries the refusal detail (the next step) on the error', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 400, {
      error: { code: 'template_unavailable', message: 'x', detail: { retryable: false, available_templates: ['builtin:base'] } },
    });
    await expect(client().sandboxes.create({ template: 'builtin:python' })).rejects.toMatchObject({
      code: 'template_unavailable',
      details: { retryable: false, available_templates: ['builtin:base'] },
    });
  });
});

describe('text files and background processes', () => {
  function execLocally(): void {
    api.on('POST', '/api/v1/sandbox/instances/{}/exec', (req, res) => {
      const body = JSON.parse(req.body) as { command: string[] };
      const r = spawnSync(body.command[0]!, body.command.slice(1), { encoding: 'utf8' });
      send(res, 200, { run_id: 'r', exit_code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, duration_ms: 1 });
    });
  }

  it('reads a text file as a string', async () => {
    api.json('GET', '/api/v1/sandbox/instances/{}/files', 200, { type: 'file', content: Buffer.from('héllo\n').toString('base64') });
    expect(await client().sandboxes.readText('sb-1', '/workspace/a.txt')).toBe('héllo\n');
  });

  it('runs the scripts: start, read the log from an offset, list, kill, wait for a port', async () => {
    execLocally();
    const box = client().sandboxes;
    const { processId } = await box.startProcess('sb-1', 'echo first; sleep 1; echo second; exit 3');
    let logs = await box.processLogs('sb-1', processId);
    for (let i = 0; i < 50 && logs.state !== 'exited'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      logs = await box.processLogs('sb-1', processId);
    }
    expect(logs).toMatchObject({ state: 'exited', exitCode: 3, text: 'first\nsecond\n' });
    const rest = await box.processLogs('sb-1', processId, { offset: 6 });
    expect(rest).toMatchObject({ text: 'second\n', nextOffset: 13 });
    const listed = await box.listProcesses('sb-1');
    const mine = listed.filter((p) => p.processId === processId);
    expect(mine).toMatchObject([
      { processId, state: 'exited', exitCode: 3, command: 'echo first; sleep 1; echo second; exit 3', lastLine: 'second' },
    ]);
    expect(mine[0]!.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(mine[0]!.pid).toBeGreaterThan(0);

    const sleeper = (await box.startProcess('sb-1', 'sleep 300')).processId;
    expect((await box.processLogs('sb-1', sleeper)).state).toBe('running');
    expect(await box.killProcess('sb-1', sleeper)).toBe(true);
    for (let i = 0; i < 50 && (await box.processLogs('sb-1', sleeper)).state !== 'exited'; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await box.processLogs('sb-1', sleeper)).state).toBe('exited');

    const server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    expect(await box.waitForPort('sb-1', port, { timeoutSeconds: 3 })).toBe(true);
    await new Promise<void>((r) => server.close(() => r()));
    expect(await box.waitForPort('sb-1', port, { timeoutSeconds: 2 })).toBe(false);
  }, 20_000);
});
