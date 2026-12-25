// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { RegionError, Sandscale } from '../src/index.js';

// A call that names no region is sent once to the home region a 421 wrong_region answer names
//, and the client remembers it.

const wrong = (regionUrl: string) =>
  new Response(JSON.stringify({ code: 'wrong_region', message: 'm', region: 'eu1', region_url: regionUrl, error: { code: 'wrong_region', message: 'm' } }), {
    status: 421,
  });
const ok = () => new Response(JSON.stringify({ id: 'sb', status: 'running' }), { status: 200 });

function recorder(answer: (url: string, n: number) => Response) {
  const calls: { url: string; auth: string; body?: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: String((init.headers as Record<string, string>).Authorization), body: init.body as string | undefined });
    return answer(url, calls.length);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('home region', () => {
  it('follows wrong_region once to a Sandscale regional API and remembers it', async () => {
    const { calls, fetchImpl } = recorder((url) => (url.startsWith('https://api.sandscale.dev') ? wrong('https://api.eu.sandscale.dev') : ok()));
    const c = new Sandscale({ apiKey: 'k', fetch: fetchImpl });
    await c.sandboxes.get('sb');
    expect(calls.map((x) => new URL(x.url).origin)).toEqual(['https://api.sandscale.dev', 'https://api.eu.sandscale.dev']);
    expect(calls[1].auth).toBe('Bearer k');
    await c.sandboxes.get('sb');
    expect(calls.map((x) => new URL(x.url).origin)).toEqual(['https://api.sandscale.dev', 'https://api.eu.sandscale.dev', 'https://api.eu.sandscale.dev']);
  });

  it('resends a write with its body once', async () => {
    const { calls, fetchImpl } = recorder((url) => (url.startsWith('https://api.sandscale.dev') ? wrong('https://api.eu.sandscale.dev') : ok()));
    await new Sandscale({ apiKey: 'k', fetch: fetchImpl }).transport.request({ method: 'POST', path: '/api/v1/sandbox/instances', json: { template: 'builtin:base' } });
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toBe(calls[0].body);
  });

  it('never sends the credential to a host that is not a Sandscale regional API', async () => {
    for (const target of ['https://evil.example.com', 'http://api.eu.sandscale.dev', 'https://api.eu.sandscale.dev.evil.com', 'https://u:p@api.eu.sandscale.dev', 'not a url']) {
      const { calls, fetchImpl } = recorder(() => wrong(target));
      const err = await new Sandscale({ apiKey: 'k', fetch: fetchImpl }).sandboxes.get('sb').catch((e) => e);
      expect(err, target).toBeInstanceOf(RegionError);
      expect(calls, target).toHaveLength(1);
    }
  });

  it('follows at most once', async () => {
    const { calls, fetchImpl } = recorder((url) => (url.startsWith('https://api.sandscale.dev') ? wrong('https://api.eu.sandscale.dev') : wrong('https://api.us.sandscale.dev')));
    const err = await new Sandscale({ apiKey: 'k', fetch: fetchImpl }).sandboxes.get('sb').catch((e) => e);
    expect(err).toBeInstanceOf(RegionError);
    expect(err.regionUrl).toBe('https://api.us.sandscale.dev');
    expect(calls).toHaveLength(2);
  });

  it('keeps the error for a call that named a region', async () => {
    const { calls, fetchImpl } = recorder(() => wrong('https://api.eu.sandscale.dev'));
    const err = await new Sandscale({ apiKey: 'k', fetch: fetchImpl }).sandboxes.get('sb', { region: 'us' }).catch((e) => e);
    expect(err).toBeInstanceOf(RegionError);
    expect(err.region).toBe('eu1');
    expect(calls).toHaveLength(1);
  });

  it('follows only an API URL of the server region list elsewhere', async () => {
    const regions = { regions: [{ id: 'eu1', status: 'live', api_url: 'https://api.eu1.example.org' }] };
    const make = (target: string) =>
      recorder((url) =>
        url.endsWith('/api/v1/regions') ? new Response(JSON.stringify(regions), { status: 200 }) : url.startsWith('https://api.example.org') ? wrong(target) : ok(),
      );
    const good = make('https://api.eu1.example.org');
    await new Sandscale({ apiKey: 'k', baseUrl: 'https://api.example.org', fetch: good.fetchImpl }).sandboxes.get('sb');
    expect(good.calls.map((x) => new URL(x.url).origin)).toContain('https://api.eu1.example.org');
    const bad = make('https://api.other.example.org');
    const err = await new Sandscale({ apiKey: 'k', baseUrl: 'https://api.example.org', fetch: bad.fetchImpl }).sandboxes.get('sb').catch((e) => e);
    expect(err).toBeInstanceOf(RegionError);
    expect(bad.calls.some((x) => x.url.startsWith('https://api.other.example.org'))).toBe(false);
  });

  it('lists regions from the client', async () => {
    const { fetchImpl } = recorder(() => new Response(JSON.stringify({ regions: [{ id: 'eu1', status: 'live', api_url: 'https://api.eu.sandscale.dev' }] }), { status: 200 }));
    const r = await new Sandscale({ apiKey: 'k', fetch: fetchImpl }).regions();
    expect(r.map((x) => x.id)).toEqual(['eu1']);
  });
});
