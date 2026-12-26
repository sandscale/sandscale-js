// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LimitExceededError, Sandscale, SandscaleError } from '../src/index.js';
import { tarArchive } from '../src/sandboxes.js';
import { MockServer, send, sse } from './mock.js';

describe('sandbox handle', () => {
  let api: MockServer;
  let c: Sandscale;
  beforeAll(async () => {
    api = await new MockServer().start();
    c = new Sandscale({ apiKey: 'k', baseUrl: api.url, maxRetries: 0 });
  });
  afterAll(async () => api.stop());

  it('writes many files as one gzip tar that tar reads back', async () => {
    let got: Buffer | undefined;
    let query: URLSearchParams | undefined;
    api.on('POST', '/api/v1/sandbox/instances/{}/project', (req, res) => {
      got = req.raw;
      query = req.query;
      send(res, 200, { files: 2, bytes: 6 });
    });
    const box = c.sandboxes.handle({ id: 'x', status: 'running', raw: {} });
    const long = `${'d'.repeat(120)}/f.txt`;
    const out = await box.files.writeFiles([{ path: '/workspace/a/b.txt', data: 'abc', mode: '0755' }, { path: long, data: new Uint8Array([1, 2, 3]) }]);
    expect(out.files).toBe(2);
    expect(query?.get('dir')).toBe('/workspace');
    const dir = mkdtempSync(join(tmpdir(), 'sdk-tar-'));
    writeFileSync(join(dir, 'a.tar'), gunzipSync(got!));
    execFileSync('tar', ['-xf', join(dir, 'a.tar'), '-C', dir]);
    expect(readFileSync(join(dir, 'a/b.txt'), 'utf8')).toBe('abc');
    expect([...readFileSync(join(dir, long))]).toEqual([1, 2, 3]);
    expect(execFileSync('tar', ['-tvf', join(dir, 'a.tar')]).toString()).toContain('rwxr-xr-x');
    expect(() => tarArchive([{ path: '/etc/passwd', data: 'x' }], '/workspace')).toThrow(SandscaleError);
    expect(() => tarArchive([{ path: 'a/../b', data: 'x' }], '/workspace')).toThrow(/without/);
  });

  it('streams a file up and down as raw bytes', async () => {
    let upload: { type?: string; body: string; path?: string | null } | undefined;
    api.on('PUT', '/api/v1/sandbox/instances/{}/files', (req, res) => {
      upload = { type: String(req.headers['content-type']), body: req.body, path: req.query.get('path') };
      send(res, 200, { path: req.query.get('path'), size_bytes: req.body.length });
    });
    api.on('GET', '/api/v1/sandbox/instances/{}/files', (req, res) => {
      expect(req.query.get('raw')).toBe('1');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from('streamed bytes'));
    });
    const box = c.sandboxes.handle({ id: 'x', status: 'running', raw: {} });
    const source = new Blob(['part one, ', 'part two']).stream();
    await box.files.writeStream('/workspace/big.bin', source);
    expect(upload).toEqual({ type: 'application/octet-stream', body: 'part one, part two', path: '/workspace/big.bin' });
    const stream = await box.files.readStream('/workspace/big.bin');
    expect(await new Response(stream).text()).toBe('streamed bytes');
  });

  it('answers kill, remove, exists and connect idempotently', async () => {
    api.on('DELETE', '/api/v1/sandbox/runs/{}', (_req, res) => send(res, 409, { error: { code: 'already_finished', message: 'run has already completed' } }));
    api.on('GET', '/api/v1/sandbox/instances/{}/files/stat', (_req, res) => send(res, 404, { error: { code: 'file_not_found', message: 'nothing is at /x' } }));
    api.on('DELETE', '/api/v1/sandbox/instances/{}/files', (_req, res) => send(res, 200, { path: '/x', removed: false }));
    api.on('GET', '/api/v1/sandbox/instances/{}', (_req, res) => send(res, 200, { id: 'x', status: 'terminated' }));
    const box = c.sandboxes.handle({ id: 'x', status: 'running', raw: {} });
    expect(await box.commands.kill('r')).toBe(false);
    expect(await box.files.exists('/x')).toBe(false);
    expect(await box.files.remove('/x')).toBe(false);
    const err = await c.sandboxes.connect('x').catch((e) => e);
    expect(err).toBeInstanceOf(SandscaleError);
    expect(err.code).toBe('instance_not_active');
    api.on('POST', '/api/v1/sandbox/instances/{}/timeout', (_req, res) =>
      send(res, 422, { error: { code: 'timeout_exceeds_limit', message: 'at most 4 hours', detail: { max_timeout_seconds: 299 } } }));
    const over = await box.setTimeout(9999).catch((e) => e);
    expect(over).toBeInstanceOf(LimitExceededError);
    expect(over.code).toBe('timeout_exceeds_limit');
  });
});

describe('notices', () => {
  it('reads the notices of a waited command and of a command handle, with their own fields', async () => {
    const api = await new MockServer().start();
    try {
      const notice = { id: 'egress_denied:registry.npmjs.org:443', kind: 'egress_denied', severity: 'warning', message: 'refused', host: 'registry.npmjs.org', action: 'Add the host.' };
      api.on('POST', '/api/v1/sandbox/instances/{}/exec', (req, res) => {
        if (JSON.parse(req.body).wait === false) return send(res, 202, { run_id: 'r1', status: 'queued' });
        send(res, 200, { run_id: 'r0', exit_code: 1, stdout: '', stderr: '', notices: [notice, { message: 'no kind' }] });
      });
      api.on('GET', '/api/v1/sandbox/instances/{}/logs', (_req, res) => sse(res, [{ event: 'done', data: { run_id: 'r1', exit_code: 0, notices: [{ kind: 'session_ending', message: 'soon', seconds_left: 60 }] } }]));
      const c = new Sandscale({ apiKey: 'k', baseUrl: api.url, maxRetries: 0 });
      const box = c.sandboxes.handle({ id: 'x', status: 'running', raw: {} });
      const run = await box.commands.run('npm ci');
      expect(run.notices).toHaveLength(1);
      expect(run.notices[0]).toMatchObject({ kind: 'egress_denied', host: 'registry.npmjs.org', action: 'Add the host.' });
      const cmd = await box.commands.start('sleep 1');
      const done = await cmd.wait();
      expect(done.notices[0]).toMatchObject({ id: 'session_ending', kind: 'session_ending', severity: 'info', seconds_left: 60 });
    } finally {
      await api.stop();
    }
  });
});

describe('git on the handle', () => {
  it('grants, lists, opens a pull request and ends, on the sandbox', async () => {
    const api = await new MockServer().start();
    try {
      api.json('POST', '/api/v1/sandbox/instances/{}/git/repositories', 201, { grant_id: 'g1', repository: 'github.com/acme/app', mode: 'read_write', clone_url: 'https://git.example/acme/app', git_config: [], branches: [] });
      api.json('GET', '/api/v1/sandbox/instances/{}/git/repositories', 200, { repositories: [{ grant_id: 'g1', repository: 'github.com/acme/app', mode: 'read' }] });
      api.json('POST', '/api/v1/sandbox/instances/{}/git/pull-requests', 201, { url: 'https://github.com/acme/app/pull/7' });
      api.on('DELETE', '/api/v1/sandbox/instances/{}/git/repositories/{}', (_req, res) => void res.writeHead(204).end());
      const c = new Sandscale({ apiKey: 'k', baseUrl: api.url, maxRetries: 0 });
      const box = c.sandboxes.handle({ id: 'x', status: 'running', raw: {} });
      const g = await box.git.grant('github.com/acme/app', { connectionId: 'c1' });
      expect(g).toMatchObject({ grantId: 'g1', mode: 'read_write', cloneUrl: 'https://git.example/acme/app' });
      expect((await box.git.grants()).map((x) => x.grantId)).toEqual(['g1']);
      expect((await box.git.pullRequest('g1', 'sandscale/fix', 'Fix', { base: 'main' })).url).toBe('https://github.com/acme/app/pull/7');
      await box.git.end('g1');
      const grant = api.requests.find((r) => r.method === 'POST' && r.path.endsWith('/git/repositories'));
      expect(JSON.parse(grant!.body)).toEqual({ repository: 'github.com/acme/app', connection_id: 'c1' });
      const pr = api.requests.find((r) => r.path.endsWith('/pull-requests'));
      expect(JSON.parse(pr!.body)).toEqual({ grant_id: 'g1', branch: 'sandscale/fix', title: 'Fix', base: 'main' });
    } finally {
      await api.stop();
    }
  });
});

describe('test results on the handle', () => {
  it('reads a run and a report file as test results', async () => {
    const api = await new MockServer().start();
    try {
      const report = { format: 'junit_xml', total: 2, passed: 1, failed: 1, skipped: 0, duration_ms: 5, failures: [{ name: 'b', file: 'b.py', line: 3, message: 'boom' }] };
      api.json('GET', '/api/v1/sandbox/runs/{}/test-results', 200, { ...report, format: 'go_test_json' });
      api.json('GET', '/api/v1/sandbox/instances/{}/test-results', 200, report);
      const c = new Sandscale({ apiKey: 'k', baseUrl: api.url, maxRetries: 0 });
      const box = c.sandboxes.handle({ id: 'x', status: 'running', raw: {} });
      const fromRun = await box.commands.connect('r1').testResults({ format: 'go_test_json' });
      expect(fromRun).toMatchObject({ format: 'go_test_json', failed: 1 });
      const fromFile = await box.files.testResults('/workspace/junit.xml', { format: 'junit_xml' });
      expect(fromFile.failures[0]).toMatchObject({ name: 'b', file: 'b.py', line: 3, message: 'boom' });
      const fileReq = api.requests.find((r) => r.path.endsWith('/instances/x/test-results'));
      expect(Object.fromEntries(fileReq!.query)).toEqual({ path: '/workspace/junit.xml', format: 'junit_xml' });
    } finally {
      await api.stop();
    }
  });
});

describe('open in sandscale', () => {
  it('opens a pull request of a repository in a new sandbox', async () => {
    const api = await new MockServer().start();
    try {
      api.json('POST', '/api/v1/sandbox/open', 201, {
        sandbox: { id: 'sb', status: 'running' }, repository: 'acme/app', platform: 'github', pull_request: 42,
        grant_id: 'g1', mode: 'read', dir: '/workspace/app', clone_run_id: 'r1',
      });
      const c = new Sandscale({ apiKey: 'k', baseUrl: api.url, maxRetries: 0 });
      const opened = await c.sandboxes.open('acme/app', { pullRequest: 42 });
      expect(opened).toMatchObject({ repository: 'acme/app', pullRequest: 42, grantId: 'g1', dir: '/workspace/app', cloneRunId: 'r1' });
      expect(opened.sandbox.id).toBe('sb');
      expect(JSON.parse(api.requests[0].body)).toEqual({ repository: 'acme/app', pull_request: 42 });
    } finally {
      await api.stop();
    }
  });
});
