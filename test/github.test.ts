// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { Sandscale } from '../src/index.js';
import { MockServer } from './mock.js';

describe('the GitHub integration', () => {
  it('lists what a connection reaches and publishes from a sandbox', async () => {
    const api = await new MockServer().start();
    try {
      api.json('GET', '/api/v1/sandbox/sources/{}/available-repositories', 200, {
        source_id: 's1', truncated: false, configure_url: 'https://github.com/apps/sandscale/installations/new',
        repositories: [{ repository: 'acme/app', private: true, default_branch: 'main', listed: true }, { repository: 'acme/lib', private: false, listed: false }],
      });
      api.json('POST', '/api/v1/sandbox/instances/{}/git/publish', 201, {
        grant_id: 'g1', repository: 'acme/app', branch: 'sandscale/fix-login', commit: '0123456789abcdef0123456789abcdef01234567', committed: true, run_id: 'r1',
        pull_request: { number: 7, url: 'https://github.com/acme/app/pull/7' },
      });
      const c = new Sandscale({ apiKey: 'k', baseUrl: api.url, maxRetries: 0 });
      const av = await c.sandboxes.sourceAvailableRepositories('s1');
      expect(av.repositories).toEqual([
        { repository: 'acme/app', private: true, defaultBranch: 'main', listed: true },
        { repository: 'acme/lib', private: false, defaultBranch: undefined, listed: false },
      ]);
      expect(av.configureUrl).toBe('https://github.com/apps/sandscale/installations/new');
      const box = c.sandboxes.handle({ id: 'x', status: 'running', raw: {} });
      const res = await box.git.publish({ repository: 'acme/app', branch: 'fix-login', title: 'Fix login', body: 'Why' });
      expect(res).toMatchObject({ branch: 'sandscale/fix-login', committed: true, runId: 'r1', pullRequest: { number: 7, url: 'https://github.com/acme/app/pull/7' } });
      const sent = api.requests.find((r) => r.path.endsWith('/git/publish'));
      expect(sent!.path).toBe('/api/v1/sandbox/instances/x/git/publish');
      expect(JSON.parse(sent!.body)).toEqual({ branch: 'fix-login', title: 'Fix login', repository: 'acme/app', body: 'Why' });
    } finally {
      await api.stop();
    }
  });
});
