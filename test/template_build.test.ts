// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Sandscale } from '../src/index.js';
import { MockServer, send } from './mock.js';

describe('templates built from a Dockerfile', () => {
  let api: MockServer;
  beforeEach(async () => {
    api = await new MockServer().start();
  });
  afterEach(async () => {
    await api.stop();
  });
  const client = () => new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url });

  it('build sends the Dockerfile and context as multipart and returns the template and build', async () => {
    api.on('POST', '/api/v1/sandbox/templates', (req, res) => {
      expect(req.headers['content-type']).toMatch(/^multipart\/form-data; boundary=sandscale-/);
      expect(req.body).toContain('name="name"\r\n\r\nmytool\r\n');
      expect(req.body).toContain('name="build_args"\r\n\r\n{"V":"1"}\r\n');
      expect(req.body).toContain('name="dockerfile"; filename="Dockerfile"');
      expect(req.body).toContain('FROM python:3.13\n');
      expect(req.body).toContain('name="context"; filename="context.tar.gz"');
      send(res, 202, { template: { id: 't1', name: 'mytool', status: 'building' }, build: { id: 'b1', template_id: 't1', status: 'queued' } });
    });
    const out = await client().templates.build({ name: 'mytool', dockerfile: 'FROM python:3.13\n', context: new Uint8Array([0x1f, 0x8b, 1]), buildArgs: { V: '1' } });
    expect(out.template).toMatchObject({ id: 't1' });
    expect(out.build).toMatchObject({ id: 'b1', templateId: 't1', status: 'queued' });
  });

  it('buildLogs, buildStatus and waitForBuild read the build', async () => {
    let polls = 0;
    api.on('GET', '/api/v1/sandbox/templates/{}/build-status', (_req, res) => {
      polls++;
      send(res, 200, polls < 2
        ? { status: 'building', progress_percent: 50, build: { id: 'b1', template_id: 't1', status: 'building' } }
        : { status: 'failed', progress_percent: 0, error: 'the Dockerfile did not build', build: { id: 'b1', template_id: 't1', status: 'failed', failure_code: 'build_failed' } });
    });
    api.json('GET', '/api/v1/sandbox/templates/{}/build-logs', 200, { build: { id: 'b1', template_id: 't1', status: 'failed' }, log: 'Step 1/2\n' });
    const t = client().templates;
    const st = await t.waitForBuild('t1', { intervalMs: 5 });
    expect(st).toMatchObject({ status: 'failed', error: 'the Dockerfile did not build', build: { failureCode: 'build_failed' } });
    expect(polls).toBe(2);
    expect(await t.buildLogs('t1')).toMatchObject({ log: 'Step 1/2\n', build: { id: 'b1' } });
  });
});
