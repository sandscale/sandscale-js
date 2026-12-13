// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The typed API (`client.api`, built from the generated operations table) and code mode
// (execute, tasks, search, policy) against a mock server answering the code mode HTTP contract.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  InvalidRequestError,
  NotFoundError,
  Sandscale,
  SandscaleError,
  TaskFailedError,
  TaskTimeoutError,
  buildApi,
  apiOperations as operations,
  type ApiOperation as Operation,
  type Task,
} from '../src/index.js';
import { MockServer, errorBody, send } from './mock.js';

const ORG = 'org-1';
let api: MockServer;

beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

function client(extra: Record<string, unknown> = {}): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: ORG, ...extra });
  c.transport.sleep = async () => undefined;
  return c;
}
const body = (i = 0): unknown => JSON.parse(api.requests[i]!.body);

describe('typed API', () => {
  it('has one function per operation of the table', () => {
    const c = client() as unknown as { api: Record<string, Record<string, unknown>> };
    for (const op of operations) expect(typeof c.api[op.ns]?.[op.fn], `${op.ns}.${op.fn}`).toBe('function');
  });

  it('fills the organization path argument and sends query arguments', async () => {
    api.json('GET', `/api/v1/organizations/${ORG}/members`, 200, { members: [] });
    const out = await client().api.access.membersList({ limit: 5, offset: 10 });
    expect(out).toEqual({ members: [] });
    const r = api.requests[0]!;
    expect(r.path).toBe(`/api/v1/organizations/${ORG}/members`);
    expect(Object.fromEntries(r.query)).toEqual({ limit: '5', offset: '10' });
    expect(r.body).toBe('');
  });

  it('puts body arguments in the JSON body, fills organization_id and sends the idempotency key as a header', async () => {
    api.json('POST', '/api/v1/users/invitations', 201, { id: 'inv-1' });
    await client().api.access.invitationCreate({ email: 'a@example.com', idempotency_key: 'job-42' });
    const r = api.requests[0]!;
    expect(body()).toEqual({ email: 'a@example.com', organization_id: ORG });
    expect(r.headers['idempotency-key']).toBe('job-42');
    expect(r.headers['content-type']).toBe('application/json');
  });

  it('sends a whole-body argument as the body, and {} for a POST without one', async () => {
    api.json('POST', '/api/v1/users/invitations/{}/resend', 200, {});
    const c = client();
    await c.api.access.usersInvitationsResend({ id: 'inv 1', body: { note: 'x' } });
    await c.api.access.usersInvitationsResend({ id: 'inv-2' });
    expect(api.requests[0]!.path).toBe('/api/v1/users/invitations/inv%201/resend');
    expect(body(0)).toEqual({ note: 'x' });
    expect(body(1)).toEqual({});
    expect(api.requests[1]!.headers['idempotency-key']).toBeUndefined();
  });

  it('picks the regional host by the region argument and never sends it', async () => {
    api.json('GET', '/api/v1/audit-logs', 200, { entries: [] });
    // The base URL answers nothing: only the region's URL reaches the mock.
    const c = client({ baseUrl: 'http://127.0.0.1:9', regionUrls: { eu: api.url }, maxRetries: 0 });
    const typed = c.api as unknown as { auditLogs: { auditEventsList(a: Record<string, unknown>): Promise<unknown> } };
    await typed.auditLogs.auditEventsList({ region: 'eu', limit: 3 });
    const r = api.requests[0]!;
    expect(r.path).toBe('/api/v1/audit-logs');
    expect(Object.fromEntries(r.query)).toEqual({ limit: '3' });
  });

  it('joins a rest-of-path argument by segments and sends the fixed query', async () => {
    api.json('GET', '/api/v1/vault/kv/metadata/apps/web%20app', 200, { keys: [] });
    await client().api.vault.secretNamesList({ mount: 'kv', path: '/apps/web app/' });
    const r = api.requests[0]!;
    expect(r.path).toBe('/api/v1/vault/kv/metadata/apps/web%20app');
    expect(r.query.get('list')).toBe('true');
  });

  it('refuses a call that needs confirm without sending it, and strips confirm when given', async () => {
    api.on('DELETE', `/api/v1/organizations/${ORG}/members/{}`, (_req, res) => void res.writeHead(204).end());
    const c = client();
    const err = await c.api.access.memberRemove({ user_id: 'u-1' } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandscaleError);
    expect(err).toMatchObject({ code: 'confirmation_required', status: 0 });
    expect((err as SandscaleError).next).toEqual({ confirm: true });
    expect(api.requests).toHaveLength(0);

    const out = await c.api.access.memberRemove({ user_id: 'u-1', confirm: true });
    expect(out).toEqual({});
    const r = api.requests[0]!;
    expect(r.path).toBe(`/api/v1/organizations/${ORG}/members/u-1`);
    expect([...r.query.keys()]).toEqual([]);
    expect(r.body).toBe('');
  });

  it('refuses malformed arguments before any request', async () => {
    const c = client();
    const a = c.api as unknown as Record<string, Record<string, (x?: unknown) => Promise<unknown>>>;
    await expect(a.access!.membersList!({ nope: 1 })).rejects.toThrow(/has no argument nope/);
    await expect(a.access!.membersList!({ idempotency_key: 'k' })).rejects.toThrow(/applies to operations that change something/);
    await expect(a.access!.membersList!({ id: 'org-2' })).rejects.toThrow(/client's organization/);
    await expect(a.access!.memberRemove!({ user_id: '../x', confirm: true })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(a.access!.memberRemove!({ user_id: 'a/b', confirm: true })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(a.access!.invitationCreate!({})).rejects.toThrow(/email is required/);
    await expect(a.access!.membersList!('x')).rejects.toThrow(/one object of arguments/);
    expect(api.requests).toHaveLength(0);
  });

  it('needs an organization for an organization path argument', async () => {
    const c = new Sandscale({ apiKey: 'k', baseUrl: api.url });
    await expect(c.api.access.membersList({})).rejects.toBeInstanceOf(ConfigurationError);
    expect(api.requests).toHaveLength(0);
  });

  it('sends query_all objects and list values one parameter per item', async () => {
    const table: Operation[] = [
      { ns: 't', fn: 'find', op: 't_find', method: 'GET', path: '/api/v1/t', params: [{ name: 'tag', in: 'query' }, { name: 'q', in: 'query_all' }] },
    ];
    api.json('GET', '/api/v1/t', 200, { ok: true });
    const typed = buildApi(client().transport, table) as unknown as { t: { find(a: unknown): Promise<unknown> } };
    await typed.t.find({ tag: ['a', 'b'], q: { since: '2026-01-01', n: 2 } });
    const q = api.requests[0]!.query;
    expect(q.getAll('tag')).toEqual(['a', 'b']);
    expect(q.get('since')).toBe('2026-01-01');
    expect(q.get('n')).toBe('2');
  });

  it('carries the server refusal like every other call', async () => {
    api.json('GET', `/api/v1/organizations/${ORG}/members`, 404, errorBody('not_found', 'no such organization', { detail: { next: { use: 'x' } } }));
    const err = await client().api.access.membersList({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as SandscaleError).next).toEqual({ use: 'x' });
  });
});

describe('code mode', () => {
  const base = { run_id: 'r-1', segments: 1, script_sha256: 'ab', console: [], truncated: false, created_at: '2026-11-18T00:00:00Z', updated_at: '2026-11-18T00:00:01Z' };

  it('execute posts the script and, on 202, polls until the task succeeds', async () => {
    api.json('POST', '/api/v1/sandbox/code/tasks', 202, { ...base, task_id: 't-1', state: 'running' });
    let reads = 0;
    api.on('GET', '/api/v1/sandbox/code/tasks/{}', (_req, res) => {
      reads++;
      if (reads < 2) return send(res, 200, { ...base, task_id: 't-1', state: 'running' });
      send(res, 200, { ...base, task_id: 't-1', state: 'succeeded', result: { n: 3 }, console: [{ level: 'log', text: 'hi' }], finished_at: '2026-11-18T00:00:02Z' });
    });
    const task: Task = await client().execute('return 3', { waitSeconds: 5, idempotencyKey: 'run-1' });
    expect(task).toMatchObject({ task_id: 't-1', state: 'succeeded', result: { n: 3 }, console: [{ level: 'log', text: 'hi' }] });
    expect(body(0)).toEqual({ code: 'return 3', wait_seconds: 5 });
    expect(api.requests[0]!.headers['idempotency-key']).toBe('run-1');
    expect(api.requests.slice(1).map((r) => [r.path, r.query.get('wait_seconds')])).toEqual([
      ['/api/v1/sandbox/code/tasks/t-1', '5'],
      ['/api/v1/sandbox/code/tasks/t-1', '5'],
    ]);
  });

  it('execute returns a task finished within the wait without reading it again', async () => {
    api.json('POST', '/api/v1/sandbox/code/tasks', 200, { ...base, task_id: 't-2', state: 'succeeded', result: 42 });
    const task = await client().execute('return 42');
    expect(task.result).toBe(42);
    expect(body(0)).toEqual({ code: 'return 42' });
    expect(api.requests).toHaveLength(1);
  });

  it('execute throws a failed task with its error, position and next step', async () => {
    api.json('POST', '/api/v1/sandbox/code/tasks', 202, { ...base, task_id: 't-3', state: 'running' });
    api.json('GET', '/api/v1/sandbox/code/tasks/{}', 200, {
      ...base,
      task_id: 't-3',
      state: 'failed',
      error: {
        code: 'script_error',
        message: 'plan_limit: the Free plan runs 2 boxes',
        line: 3,
        column: 7,
        api_error: { code: 'plan_limit', message: 'the Free plan runs 2 boxes', status: 402, next: { upgrade_to: 'pro' } },
      },
    });
    const err = await client().execute('await sandscale.sandbox.create({})').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TaskFailedError);
    const failed = err as TaskFailedError;
    expect(failed.code).toBe('script_error');
    expect(failed.status).toBe(402);
    expect([failed.line, failed.column]).toEqual([3, 7]);
    expect(failed.apiError?.code).toBe('plan_limit');
    expect(failed.next).toEqual({ upgrade_to: 'pro' });
    expect(failed.task.task_id).toBe('t-3');
  });

  it('execute returns a task awaiting approval as it is', async () => {
    const pending = { request_id: 'ap-1', operation: 'sandbox_terminate', seq: 4 };
    api.json('POST', '/api/v1/sandbox/code/tasks', 202, { ...base, task_id: 't-4', state: 'awaiting_approval', pending_approval: pending });
    const task = await client().execute('await sandscale.sandbox.terminate({ id: "x", confirm: true })');
    expect(task.state).toBe('awaiting_approval');
    expect(task.pending_approval).toEqual(pending);
    expect(api.requests).toHaveLength(1);
  });

  it('execute keeps reading a task awaiting approval with waitForApproval', async () => {
    api.json('POST', '/api/v1/sandbox/code/tasks', 202, { ...base, task_id: 't-5', state: 'awaiting_approval' });
    let reads = 0;
    api.on('GET', '/api/v1/sandbox/code/tasks/{}', (_req, res) => {
      reads++;
      send(res, 200, { ...base, task_id: 't-5', state: reads < 2 ? 'awaiting_approval' : 'succeeded', result: 'done' });
    });
    const task = await client().execute('x', { waitForApproval: true });
    expect(task).toMatchObject({ state: 'succeeded', result: 'done' });
    expect(reads).toBe(2);
  });

  it('tasks.wait gives up at its timeout with the last task read', async () => {
    api.json('GET', '/api/v1/sandbox/code/tasks/{}', 200, { ...base, task_id: 't-6', state: 'running' });
    const err = await client().tasks.wait('t-6', { timeoutMs: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TaskTimeoutError);
    expect((err as TaskTimeoutError).task.state).toBe('running');
  });

  it('tasks.wait returns a failed task rather than throwing it', async () => {
    api.json('GET', '/api/v1/sandbox/code/tasks/{}', 200, { ...base, task_id: 't-7', state: 'failed', error: { code: 'time_limit', message: 'over 60 s' } });
    const task = await client().tasks.wait('t-7');
    expect(task.error?.code).toBe('time_limit');
    expect(api.requests[0]!.query.get('wait_seconds')).toBe('30');
  });

  it('tasks.get of another person\'s or an unknown task is 404', async () => {
    api.json('GET', '/api/v1/sandbox/code/tasks/{}', 404, errorBody('not_found', 'no such task'));
    const err = await client().tasks.get('t-x', { waitSeconds: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).toMatchObject({ code: 'not_found', status: 404 });
    expect(api.requests[0]!.query.get('wait_seconds')).toBe('2');
  });

  it('search runs a script over the API description', async () => {
    api.json('POST', '/api/v1/sandbox/code/search', 200, { result: [{ ns: 'sandbox', fn: 'create' }], console: [], truncated: false });
    const out = await client().search('return api.find("start a sandbox", 3)');
    expect(out.result).toEqual([{ ns: 'sandbox', fn: 'create' }]);
    expect(body()).toEqual({ code: 'return api.find("start a sandbox", 3)' });
  });

  it('search failures carry the script position', async () => {
    api.json('POST', '/api/v1/sandbox/code/search', 422, errorBody('syntax_error', 'unexpected token', { detail: { line: 1, column: 4 } }));
    const err = await client().search('ret urn').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidRequestError);
    expect(err).toMatchObject({ code: 'syntax_error', details: { line: 1, column: 4 } });
  });

  it('reads and sets the ask-first policy', async () => {
    api.json('GET', '/api/v1/sandbox/code/policy', 200, { ask_first: ['destructive'] });
    api.on('PUT', '/api/v1/sandbox/code/policy', (req, res) => send(res, 200, JSON.parse(req.body)));
    const c = client();
    expect(await c.codePolicy.get()).toEqual({ ask_first: ['destructive'] });
    expect(await c.codePolicy.set(['sandbox_terminate', 'writes'])).toEqual({ ask_first: ['sandbox_terminate', 'writes'] });
    expect(body(1)).toEqual({ ask_first: ['sandbox_terminate', 'writes'] });
  });
});
