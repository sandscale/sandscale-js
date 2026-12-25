// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Downloads, event streams and uploads of bytes (src/blobs.ts) against a mock of the routes.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer, errorBody, send, sse } from './mock.js';
import type { ServerResponse } from 'node:http';

let api: MockServer;
beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

function client(): Sandscale {
  return new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1', regionUrls: { us: api.url } });
}

function bytes(res: ServerResponse, data: Uint8Array, type = 'application/octet-stream'): void {
  res.writeHead(200, { 'Content-Type': type });
  res.end(Buffer.from(data));
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe('downloads', () => {
  const data = new Uint8Array([0, 1, 2, 250, 255]);
  const cases: [string, string, (c: Sandscale) => Promise<Uint8Array>][] = [
    ['/api/v1/audit-logs/cold-segments/{}/bundle', '/api/v1/audit-logs/cold-segments/7/bundle', (c) => c.blobs.auditSegmentBundle(7)],
    ['/api/v1/audit-logs/exports/{}/download', '/api/v1/audit-logs/exports/exp_1/download', (c) => c.blobs.auditExportDownload('exp_1')],
    ['/api/v1/orgs/{}/templates/{}/versions/{}/archive', '/api/v1/orgs/org-1/templates/t1/versions/v1/archive', (c) => c.blobs.templateVersionArchive('t1', 'v1')],
    ['/api/v1/support/cases/{}/attachments/{}', '/api/v1/support/cases/c1/attachments/a1', (c) => c.blobs.supportAttachment('c1', 'a1')],
  ];
  for (const [pattern, path, run] of cases) {
    it(`GET ${path}`, async () => {
      api.on('GET', pattern, (_req, res) => bytes(res, data));
      expect(Array.from(await run(client()))).toEqual(Array.from(data));
      expect(api.requests[0].path).toBe(path);
      expect(api.requests[0].headers.authorization).toBe('Bearer ssk_test');
    });
  }

  it('an invoice is a link, or the PDF bytes', async () => {
    api.json('GET', '/api/v1/orgs/{}/billing/invoices/{}/download', 200, { url: 'https://invoice.example/i.pdf' });
    expect(await client().blobs.invoiceDownload('in_1')).toEqual({ url: 'https://invoice.example/i.pdf' });
    expect(api.requests[0].path).toBe('/api/v1/orgs/org-1/billing/invoices/in_1/download');
    api.on('GET', '/api/v1/orgs/{}/billing/invoices/{}/download', (_req, res) => bytes(res, new Uint8Array([37, 80, 68, 70]), 'application/pdf'));
    const pdf = await client().blobs.invoiceDownload('in_2');
    expect(Array.from(pdf.bytes ?? [])).toEqual([37, 80, 68, 70]);
  });

  it('a refusal is thrown with the server code', async () => {
    api.json('GET', '/api/v1/audit-logs/exports/{}/download', 403, errorBody('permission_denied', 'audit:read is required'));
    await expect(client().blobs.auditExportDownload('exp_1')).rejects.toMatchObject({ code: 'permission_denied' });
  });
});

describe('streams', () => {
  it('reads events, with parsed data and the query', async () => {
    api.on('GET', '/api/v1/sandbox/instances/{}/logs', (_req, res) =>
      sse(res, [
        { event: 'chunk', data: { stream: 'stdout', data: 'hi' } },
        { event: 'done', data: { exit_code: 0 } },
      ]),
    );
    const events = await collect(client().blobs.sandboxLogs('sbx_1', 'run-1', { fromChunk: 3 }));
    expect(events).toEqual([
      { event: 'chunk', data: { stream: 'stdout', data: 'hi' } },
      { event: 'done', data: { exit_code: 0 } },
    ]);
    expect(api.requests[0].path).toBe('/api/v1/sandbox/instances/sbx_1/logs');
    expect(api.requests[0].query.get('run_id')).toBe('run-1');
    expect(api.requests[0].query.get('from_chunk')).toBe('3');
  });

  it('audit stream filters, workspace logs and build logs', async () => {
    api.on('GET', '/api/v1/audit-logs/stream', (_req, res) => sse(res, [{ event: 'entry', data: { action: 'sandbox.create' } }]));
    api.on('GET', '/api/v1/orgs/{}/workspaces/{}/agent/logs/stream', (_req, res) => sse(res, [{ event: 'line', data: 'agent up' }]));
    api.on('GET', '/api/v1/orgs/{}/workspaces/{}/builds/{}/logs/stream', (_req, res) => sse(res, [{ event: 'end', data: { state: 'succeeded' } }]));
    const c = client();
    expect(await collect(c.blobs.auditStream({ actionPrefix: 'sandbox.', actorType: 'agent' }))).toHaveLength(1);
    expect(api.requests[0].query.get('action_prefix')).toBe('sandbox.');
    expect(api.requests[0].query.get('actor_type')).toBe('agent');
    expect(api.requests[0].query.has('action')).toBe(false);
    expect((await collect(c.blobs.workspaceAgentLogs('ws1')))[0].data).toBe('agent up');
    expect((await collect(c.blobs.workspaceBuildLogs('ws1', 'b1')))[0]).toEqual({ event: 'end', data: { state: 'succeeded' } });
    expect(api.requests[1].path).toBe('/api/v1/orgs/org-1/workspaces/ws1/agent/logs/stream');
    expect(api.requests[2].path).toBe('/api/v1/orgs/org-1/workspaces/ws1/builds/b1/logs/stream');
  });

  it('stops at maxMs on a stream that stays open', async () => {
    api.on('GET', '/api/v1/audit-logs/stream', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: entry\ndata: {"n":1}\n\n');
    });
    const events = await collect(client().blobs.auditStream({ maxMs: 200 }));
    expect(events).toEqual([{ event: 'entry', data: { n: 1 } }]);
  });
});

describe('uploads', () => {
  it('stores an artifact as the bytes with its query', async () => {
    api.json('POST', '/api/v1/orgs/{}/build/leases/{}/artifacts', 201, { id: 'art_1' });
    const out = await client().blobs.storeArtifact('l1', new Uint8Array([1, 2, 3]), { name: 'app.bin', runId: 'r1' });
    expect(out).toEqual({ id: 'art_1' });
    const r = api.requests[0];
    expect(r.path).toBe('/api/v1/orgs/org-1/build/leases/l1/artifacts');
    expect(r.query.get('name')).toBe('app.bin');
    expect(r.query.get('run_id')).toBe('r1');
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(Array.from(r.raw)).toEqual([1, 2, 3]);
  });

  it('stores a cache entry, a run log and a template version', async () => {
    api.json('PUT', '/api/v1/orgs/{}/build/leases/{}/caches/{}/entries', 200, { stored: true });
    api.json('PUT', '/api/v1/orgs/{}/build/leases/{}/runs/{}/log', 200, { stored: true });
    api.json('POST', '/api/v1/orgs/{}/templates/{}/versions', 201, { version_id: 'v2' });
    const c = client();
    await c.blobs.storeCacheEntry('l1', 'npm', 'key1', new Uint8Array([9]));
    await c.blobs.storeRunLog('l1', 'r1', 'log text\n');
    expect(await c.blobs.importTemplateVersion('t1', new Uint8Array([80, 75]))).toEqual({ version_id: 'v2' });
    expect(api.requests[0].path).toBe('/api/v1/orgs/org-1/build/leases/l1/caches/npm/entries');
    expect(api.requests[0].query.get('key')).toBe('key1');
    expect(api.requests[1].raw.toString()).toBe('log text\n');
    expect(api.requests[1].headers['content-type']).toContain('text/plain');
    expect(api.requests[2].headers['content-type']).toBe('application/zip');
  });

  it('a refused upload is thrown and nothing is retried', async () => {
    api.json('PUT', '/api/v1/orgs/{}/build/leases/{}/runs/{}/log', 409, errorBody('already_stored', 'the log is stored once'));
    await expect(client().blobs.storeRunLog('l1', 'r1', 'x')).rejects.toMatchObject({ code: 'already_stored' });
    expect(api.requests).toHaveLength(1);
  });
});
