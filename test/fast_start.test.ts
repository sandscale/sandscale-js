// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Starting a sandbox from a repository, and the warm or cold answer.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotFoundError, Sandscale, SandscaleError } from '../src/index.js';
import { MockServer, errorBody, send } from './mock.js';

let api: MockServer;

function client(): Sandscale {
  const c = new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1' });
  c.transport.sleep = async () => undefined;
  return c;
}

beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

describe('fast start', () => {
  it('sends repo, ref and caches and reads start and the checkout', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, {
      id: 'sb-1',
      status: 'running',
      created_at: '2026-12-20T00:00:00Z',
      start: 'warm',
      repo: {
        repository: 'acme/app',
        ref: 'main',
        commit: '0123456789abcdef0123456789abcdef01234567',
        dir: '/workspace/app',
        grant_id: 'gr-1',
        mode: 'read',
        clone_ms: 812,
        caches: [
          { ecosystem: 'npm', lockfile: 'package-lock.json', status: 'restored', saved_by: 'usr-mate' },
          { ecosystem: 'pip', lockfile: 'requirements.txt', status: 'skipped', reason: 'no network' },
        ],
      },
    });
    const box = await client().sandboxes.create({ template: 'builtin:node', repo: 'acme/app', ref: 'main', caches: true });
    expect(JSON.parse(api.requests[0].body)).toEqual({ template_id: 'builtin:node', repo: 'acme/app', ref: 'main', caches: true });
    expect(box.start).toBe('warm');
    expect(box.repo).toEqual({
      repository: 'acme/app',
      ref: 'main',
      commit: '0123456789abcdef0123456789abcdef01234567',
      dir: '/workspace/app',
      grantId: 'gr-1',
      mode: 'read',
      cloneMs: 812,
      caches: [
        { ecosystem: 'npm', lockfile: 'package-lock.json', status: 'restored', reason: undefined, savedBy: 'usr-mate' },
        { ecosystem: 'pip', lockfile: 'requirements.txt', status: 'skipped', reason: 'no network', savedBy: undefined },
      ],
    });
  });

  it('sends no caches field unless caches is true', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, { id: 'sb-4', status: 'running', start: 'cold' });
    await client().sandboxes.create({ repo: 'acme/app', caches: false });
    expect(JSON.parse(api.requests[0].body)).toEqual({ repo: 'acme/app' });
  });

  it('sends neither field when none is named and has no checkout', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, { id: 'sb-2', status: 'running', start: 'cold' });
    const box = await client().sandboxes.create();
    expect(JSON.parse(api.requests[0].body)).toEqual({});
    expect(box.start).toBe('cold');
    expect(box.repo).toBeUndefined();
  });

  it('leaves start undefined for an answer without it or with a value it does not know', async () => {
    api.json('POST', '/api/v1/sandbox/instances', 201, { id: 'sb-3', status: 'running', start: 'lukewarm' });
    expect((await client().sandboxes.create()).start).toBeUndefined();
    api.json('GET', '/api/v1/sandbox/instances/{}', 200, { id: 'sb-3', status: 'running' });
    const got = await client().sandboxes.get('sb-3');
    expect(got.start).toBeUndefined();
    expect(got.repo).toBeUndefined();
  });

  it('lists dependency caches and volumes from the keys the server answers', async () => {
    api.json('GET', '/api/v1/regions', 200, { current: 'us1', regions: [{ id: 'us1', status: 'live', api_url: api.url }] });
    api.json('GET', '/api/v1/sandbox/caches', 200, {
      caches: [{ id: 'ca-1', ecosystem: 'npm', key: 'k1', lockfile_name: 'package-lock.json', path: '/root/.npm', status: 'ready', size_bytes: 2048 }],
      usage: {},
    });
    api.json('GET', '/api/v1/sandbox/volumes', 200, { volumes: [{ id: 'vol-1', name: 'data', status: 'ready' }], usage: {} });
    const caches = await client().caches.list({ region: 'us1' });
    expect(caches.data.map((c) => [c.id, c.ecosystem, c.lockfileName, c.sizeBytes])).toEqual([['ca-1', 'npm', 'package-lock.json', 2048]]);
    const volumes = await client().volumes.list({ region: 'us1' });
    expect(volumes.data.map((v) => v.id)).toEqual(['vol-1']);
  });

  it('surfaces the refusals of a repository as typed errors with their codes', async () => {
    api.on('POST', '/api/v1/sandbox/instances', (_req, res) =>
      send(res, 404, errorBody('repository_not_covered', 'no source connection covers the repository')),
    );
    const err = await client()
      .sandboxes.create({ repo: 'other/secret' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as SandscaleError).code).toBe('repository_not_covered');

    api.on('POST', '/api/v1/sandbox/instances', (_req, res) =>
      send(res, 501, errorBody('source_git_region_unavailable', 'not in this region')),
    );
    const region = await client()
      .sandboxes.create({ repo: 'acme/app' })
      .catch((e) => e);
    expect(region).toBeInstanceOf(SandscaleError);
    expect((region as SandscaleError).code).toBe('source_git_region_unavailable');
  });
});
