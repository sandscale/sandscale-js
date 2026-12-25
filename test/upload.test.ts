// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Upload links: a local folder sent in parts, each PUT with no credential.

import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotFoundError, Sandscale } from '../src/index.js';
import { redactLinkToken } from '../src/http.js';
import { MockServer, errorBody, send } from './mock.js';

let api: MockServer;
let dir: string;

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1' });
  c.transport.sleep = async () => undefined;
  return c;
}

/** The names and contents of a tar stream. */
function untar(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let off = 0;
  let longName: string | undefined;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, n: number) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12), 8);
    const data = buf.subarray(off + 512, off + 512 + size);
    const type = String.fromCharCode(h[156]);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      longName = /path=(.*)\n/.exec(data.toString('utf8'))?.[1];
      continue;
    }
    const prefix = str(345, 155);
    out.set(longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100)), Buffer.from(data));
    longName = undefined;
  }
  return out;
}

let links = 0;
function linkRoutes(): void {
  api.on('POST', '/api/v1/sandbox/instances/{}/files/upload-links', (req, res) => {
    const b = JSON.parse(req.body) as Record<string, unknown>;
    links++;
    send(res, 201, {
      id: `l${links}`,
      path: `/api/v1/sandbox/upload-links/tok${links}.sec.sig`,
      method: 'PUT',
      content_type: 'application/gzip',
      expires_at: '2026-12-21T00:05:00Z',
      ttl_seconds: 300,
      single_use: true,
      sandbox_id: 'sb-1',
      kind: 'archive',
      dir: b.dir ?? '/workspace/project',
      max_bytes: b.max_bytes ?? 67108864,
    });
  });
}

beforeEach(async () => {
  api = await new MockServer().start();
  dir = await mkdtemp(join(tmpdir(), 'sandscale-upload-'));
  links = 0;
});
afterEach(async () => {
  await api.stop();
  await rm(dir, { recursive: true, force: true });
});

describe('uploadLink', () => {
  it('asks for a link and reads it', async () => {
    linkRoutes();
    const link = await client().sandboxes.uploadLink('sb-1', { kind: 'archive', dir: '/workspace/app', maxBytes: 1000 });
    expect(JSON.parse(api.requests[0].body)).toEqual({ kind: 'archive', dir: '/workspace/app', max_bytes: 1000 });
    expect(link).toMatchObject({ id: 'l1', path: '/api/v1/sandbox/upload-links/tok1.sec.sig', contentType: 'application/gzip', ttlSeconds: 300, singleUse: true, kind: 'archive', maxBytes: 1000 });
  });

  it('refuses a link answer that is not an upload link path', async () => {
    api.json('POST', '/api/v1/sandbox/instances/{}/files/upload-links', 201, { id: 'l', path: 'https://elsewhere.example/x', kind: 'archive' });
    await expect(client().sandboxes.uploadLink('sb-1')).rejects.toMatchObject({ code: 'invalid_upload_link' });
  });

  it('keeps the token out of connection error messages', () => {
    expect(redactLinkToken('/api/v1/sandbox/upload-links/aa.bb.cc')).toBe('/api/v1/sandbox/upload-links/<token>');
  });
});

describe('uploadFolder', () => {
  it('sends the folder with no credential, without .git', async () => {
    linkRoutes();
    api.on('PUT', '/api/v1/sandbox/upload-links/{}', (_req, res) => send(res, 200, { kind: 'archive', project: { dir: '/workspace/project', files: 3, bytes: 20 } }));
    await mkdir(join(dir, 'src', 'deep'), { recursive: true });
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(dir, '.gitignore'), 'dist/\n');
    await writeFile(join(dir, 'src', 'main.ts'), 'console.log(1)\n');
    const long = `${'a'.repeat(120)}/${'b'.repeat(120)}/${'c'.repeat(80)}.txt`;
    await mkdir(join(dir, 'src', 'deep', 'a'.repeat(120), 'b'.repeat(120)), { recursive: true });
    await writeFile(join(dir, 'src', 'deep', long), 'long');

    const out = await client().sandboxes.uploadFolder('sb-1', dir);
    expect(out.parts).toEqual([{ kind: 'archive', project: { dir: '/workspace/project', files: 3, bytes: 20 }, file: undefined }]);
    expect(out.files).toBe(3);

    const put = api.requests.find((r) => r.method === 'PUT')!;
    expect(put.path).toBe('/api/v1/sandbox/upload-links/tok1.sec.sig');
    expect(put.headers.authorization).toBeUndefined();
    expect(put.headers['x-org-id']).toBeUndefined();
    expect(put.headers['content-type']).toBe('application/gzip');
    const post = api.requests.find((r) => r.method === 'POST')!;
    expect(post.headers.authorization).toBe('Bearer ssk_test');
    expect(JSON.parse(post.body)).toEqual({ kind: 'archive', max_bytes: put.raw.length });

    const files = untar(gunzipSync(put.raw));
    expect([...files.keys()].sort()).toEqual(['.gitignore', `src/deep/${long}`, 'src/main.ts']);
    expect(files.get('src/main.ts')?.toString()).toBe('console.log(1)\n');
  });

  it('splits a large folder into parts, each with the .gitignore files', async () => {
    linkRoutes();
    const bodies: Buffer[] = [];
    api.on('PUT', '/api/v1/sandbox/upload-links/{}', (req, res) => {
      bodies.push(req.raw);
      send(res, 200, { kind: 'archive', project: { files: 1 } });
    });
    await writeFile(join(dir, '.gitignore'), 'tmp/\n');
    for (let i = 0; i < 6; i++) await writeFile(join(dir, `f${i}.bin`), randomBytes(1100 << 10));

    const out = await client().sandboxes.uploadFolder('sb-1', dir, { dir: '/workspace/app', maxPartBytes: 3 << 20 });
    expect(bodies.length).toBeGreaterThan(1);
    expect(out.parts).toHaveLength(bodies.length);
    const seen: string[] = [];
    for (const b of bodies) {
      expect(b.length).toBeLessThanOrEqual(3 << 20);
      const names = [...untar(gunzipSync(b)).keys()];
      expect(names[0]).toBe('.gitignore');
      seen.push(...names.slice(1));
    }
    expect(seen.sort()).toEqual(['f0.bin', 'f1.bin', 'f2.bin', 'f3.bin', 'f4.bin', 'f5.bin']);
    for (const r of api.requests.filter((x) => x.method === 'POST')) expect(JSON.parse(r.body).dir).toBe('/workspace/app');
  });

  it('asks for a new link after a 503 and never retries a 404', async () => {
    linkRoutes();
    let puts = 0;
    api.on('PUT', '/api/v1/sandbox/upload-links/{}', (_req, res) => {
      puts++;
      if (puts === 1) return send(res, 503, errorBody('service_unavailable', 'try again'));
      send(res, 200, { kind: 'archive', project: {} });
    });
    await writeFile(join(dir, 'a.txt'), 'a');
    await client().sandboxes.uploadFolder('sb-1', dir);
    const putPaths = api.requests.filter((r) => r.method === 'PUT').map((r) => r.path);
    expect(putPaths).toEqual(['/api/v1/sandbox/upload-links/tok1.sec.sig', '/api/v1/sandbox/upload-links/tok2.sec.sig']);

    api.json('PUT', '/api/v1/sandbox/upload-links/{}', 404, errorBody('not_found', 'not found'));
    const before = api.requests.length;
    await expect(client().sandboxes.uploadFolder('sb-1', dir)).rejects.toBeInstanceOf(NotFoundError);
    expect(api.requests.slice(before).filter((r) => r.method === 'PUT')).toHaveLength(1);
  });

  it('leaves out files above 32 MiB and lists them', async () => {
    linkRoutes();
    api.json('PUT', '/api/v1/sandbox/upload-links/{}', 200, { kind: 'archive', project: {} });
    await writeFile(join(dir, 'small.txt'), 'x');
    await writeFile(join(dir, 'huge.bin'), '');
    await truncate(join(dir, 'huge.bin'), (32 << 20) + 1);
    const out = await client().sandboxes.uploadFolder('sb-1', dir);
    expect(out.tooLarge).toEqual(['huge.bin']);
    const put = api.requests.find((r) => r.method === 'PUT')!;
    expect([...untar(gunzipSync(put.raw)).keys()]).toEqual(['small.txt']);
  });
});
