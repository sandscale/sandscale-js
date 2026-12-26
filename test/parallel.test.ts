// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Parallel work against a mock server answering the shapes the server documents: queued creates,
// batches, fan out, waits and test shards. A box or run of someone else is that row's refusal.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer, errorBody, send } from './mock.js';

let api: MockServer;

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1', regionUrls: { us: api.url } });
  c.transport.sleep = async () => undefined;
  return c;
}

beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => {
  await api.stop();
});

// Exec without waiting, run reads and output: box "theirs" answers like another person's box and
// run r-theirs like a run the caller may not read.
function fanRoutes(execs: string[]) {
  api.on('POST', '/api/v1/sandbox/instances/{}/exec', (req, res) => {
    const box = req.path.split('/')[5];
    if (box === 'theirs') return send(res, 404, errorBody('sandbox_not_found', 'sandbox instance not found'));
    expect(JSON.parse(req.body).wait).toBe(false);
    execs.push(`${box}:${JSON.parse(req.body).command.at(-1)}`);
    send(res, 200, { run_id: `r-${box}` });
  });
  api.on('GET', '/api/v1/sandbox/runs/{}', (req, res) => {
    const id = req.path.split('/')[5];
    if (id === 'r-theirs') return send(res, 404, errorBody('not_found', 'run not found'));
    if (id === 'r-slow') return send(res, 200, { id, instance_id: 'slow', status: 'running' });
    send(res, 200, { id, instance_id: id.slice(2), finished_at: '2026-12-20T10:00:00Z' });
  });
  api.on('GET', '/api/v1/sandbox/runs/{}/output', (req, res) => {
    const id = req.path.split('/')[5];
    send(res, 200, { status: 'completed', exit_code: id === 'r-b' ? 1 : 0, stdout: `out ${id}` });
  });
}

describe('parallel', () => {
  it('queues a create when asked and follows the queued start', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 202, { queued: { id: 'q1', state: 'queued', wait_reason: 'plan_limit', position: 0 }, depth: 1 });
    api.json('GET', '/api/v1/sandbox/queue/q1', 200, { id: 'q1', state: 'started', instance_id: 'sb9' });
    const c = client();
    const box = await c.sandboxes.create({ template: 'builtin:go', queue: true, priority: 5 });
    expect(box.status).toBe('queued');
    expect(box.id).toBe('');
    expect(box.queued).toMatchObject({ id: 'q1', waitReason: 'plan_limit', position: 0 });
    expect(JSON.parse(api.requests[0].body)).toMatchObject({ queue: true, priority: 5 });
    expect(await c.parallel.queuedStart('q1')).toMatchObject({ state: 'started', sandboxId: 'sb9' });
  });

  it('starts many boxes and waits for the batch', async () => {
    let reads = 0;
    api.json('POST', '/api/v1/sandbox/batches', 202, { batch_id: 'b1', count: 2, starts: [{ id: 's1', state: 'queued' }, { id: 's2', state: 'queued' }] });
    api.on('GET', '/api/v1/sandbox/batches/b1', (_req, res) => {
      reads++;
      send(res, 200, {
        starts: [
          { id: 's1', state: 'started', instance_id: 'sb1' },
          reads === 1 ? { id: 's2', state: 'queued', wait_reason: 'plan_limit', position: 0 } : { id: 's2', state: 'started', instance_id: 'sb2' },
        ],
      });
    });
    const res = await client().parallel.createMany({ template: 'builtin:go', count: 2, waitSeconds: 10 });
    expect(res).toMatchObject({ batchId: 'b1', waiting: false, sandboxIds: ['sb1', 'sb2'], states: { started: 2 } });
    expect(JSON.parse(api.requests[0].body)).toEqual({ count: 2, template_id: 'builtin:go' });
    await expect(client().parallel.createMany({ count: 0 })).rejects.toMatchObject({ code: 'invalid_arguments' });
  });

  it('fans out, refusing another caller box in its row', async () => {
    const execs: string[] = [];
    fanRoutes(execs);
    const res = await client().parallel.fanOutCommand(['a', 'b', 'theirs'], 'make test', { waitSeconds: 5 });
    expect(execs).toEqual(['a:make test', 'b:make test']);
    expect(res).toMatchObject({ passed: 1, failed: 1, refused: 1, running: [] });
    expect(res.runs[2]).toMatchObject({ status: 'refused', finished: true });
    expect(res.runs[2].runId).toBeUndefined();
    expect(res.runs[2].error?.code).toBe('sandbox_not_found');
    expect(res.runs[0].stdout).toBe('out r-a');
  });

  it('waits for the first run to end and never reads a run of someone else', async () => {
    fanRoutes([]);
    const res = await client().parallel.waitRuns(['r-slow', 'r-a', 'r-theirs'], { any: true, waitSeconds: 5 });
    expect(res.running).toEqual(['r-slow']);
    expect(res.runs[2]).toMatchObject({ status: 'unreadable' });
    expect(res.runs[2].stdout).toBeUndefined();
    expect(res.runs[1]).toMatchObject({ sandboxId: 'a', exitCode: 0 });
    expect(api.requests.some((r) => r.path === '/api/v1/sandbox/runs/r-theirs/output')).toBe(false);
  });

  it('shards tests across forks and stops only the forks', async () => {
    const execs: string[] = [];
    fanRoutes(execs);
    const stopped: string[] = [];
    api.json('POST', '/api/v1/sandbox/instances/parent/fork', 200, {
      id: 'f1',
      parent_id: 'parent',
      children: [
        { id: 'c1', status: 'running' },
        { id: 'c2', status: 'running' },
      ],
    });
    api.on('DELETE', '/api/v1/sandbox/instances/{}', (req, res) => {
      stopped.push(req.path.split('/')[5]);
      send(res, 204, '');
    });
    api.json('GET', '/api/v1/sandbox/runs/{}/test-results', 200, { format: 'go_test_json', total: 1, passed: 1, failed: 0, skipped: 0, failures: [] });
    const res = await client().parallel.shardTests('parent', { shards: 3, tests: ['./c', './a', './b', './d'], command: 'go test -json {tests} # {shard}', waitSeconds: 5 });
    expect(res.passed).toBe(true);
    expect(res.shards[0].tests).toEqual(['./a', './d']);
    expect(execs).toContain("parent:go test -json './a' './d' # 0");
    expect(stopped.sort()).toEqual(['c1', 'c2']);
    expect(res.shards[0].results?.format).toBe('go_test_json');
  });

  it('runs shards on separate boxes from a snapshot when the host has no room for forks', async () => {
    const execs: string[] = [];
    fanRoutes(execs);
    const stopped: string[] = [];
    let batchBody: Record<string, unknown> = {};
    let snapDeleted = false;
    api.json('POST', '/api/v1/sandbox/instances/parent/fork', 503, {
      error: { code: 'provisioner_unavailable', message: "the sandbox's host has no room for a child of its size", detail: { fork: { fit_now: 0 } } },
    });
    api.json('POST', '/api/v1/sandbox/instances/parent/snapshot', 200, { id: 'snap1', status: 'ready' });
    api.json('GET', '/api/v1/sandbox/instances/parent', 200, { id: 'parent', status: 'running', cpu_count: 2, mem_mb: 2048, network: 'allowlist' });
    api.on('POST', '/api/v1/sandbox/batches', (req, res) => {
      batchBody = JSON.parse(req.body) as Record<string, unknown>;
      send(res, 202, { batch_id: 'b1', starts: [{ id: 'e1', state: 'started', instance_id: 'c1' }, { id: 'e2', state: 'started', instance_id: 'c2' }] });
    });
    api.on('DELETE', '/api/v1/sandbox/snapshots/{}', (_req, res) => {
      snapDeleted = true;
      send(res, 204, '');
    });
    api.on('DELETE', '/api/v1/sandbox/instances/{}', (req, res) => {
      stopped.push(req.path.split('/')[5]);
      send(res, 204, '');
    });
    api.json('GET', '/api/v1/sandbox/runs/{}/test-results', 200, { format: 'go_test_json', total: 1, passed: 1, failed: 0, skipped: 0, failures: [] });
    const res = await client().parallel.shardTests('parent', { shards: 3, tests: ['./c', './a', './b', './d'], command: 'go test -json {tests} # {shard}', waitSeconds: 5 });
    expect(res.passed).toBe(true);
    expect(res.forkId).toBe('');
    expect(batchBody).toMatchObject({ snapshot_id: 'snap1', count: 2, cpu_count: 2, mem_mb: 2048, network: 'allowlist' });
    expect(snapDeleted).toBe(true);
    expect(stopped.sort()).toEqual(['c1', 'c2']);
  });
});
