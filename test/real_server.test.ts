// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Runs against a real sandbox API only when SANDSCALE_REAL_SERVER is set: the server of
// sdk/scripts/test-real-server.sh (Keystone's sandbox API on PostgreSQL, a worker that runs
// commands with the host's sh). Paths are below a fresh temporary directory of that host.

import { describe, expect, it } from 'vitest';
import { NotFoundError, Sandscale, SandscaleError } from '../src/index.js';

const enabled = Boolean(process.env.SANDSCALE_REAL_SERVER);

describe.skipIf(!enabled)('real server (SANDSCALE_REAL_SERVER)', () => {
  const root = `/tmp/sdk-ts-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  it('drives a sandbox through its handle: files, commands, lifetime, filters, forks, metrics', async () => {
    const sandscale = new Sandscale({ maxRetries: 0 });
    const box = await sandscale.sandboxes.start({ labels: { sdk: 'ts', run: root.slice(-6) }, metadata: { suite: 'real' }, timeoutSeconds: 600 });
    try {
      expect(await box.isRunning()).toBe(true);
      const again = await sandscale.sandboxes.connect(box.id);
      expect(again.id).toBe(box.id);

      // Files.
      expect(await box.files.makeDir(`${root}/a/b`)).toBe(true);
      expect(await box.files.makeDir(`${root}/a/b`)).toBe(false);
      await box.files.write(`${root}/a/b/x.txt`, 'hello', { mode: '0640' });
      const info = await box.files.stat(`${root}/a/b/x.txt`);
      expect(info).toMatchObject({ type: 'file', size: 5, mode: '0640', name: 'x.txt' });
      expect(await box.files.exists(`${root}/a/b/x.txt`)).toBe(true);
      expect(await box.files.exists(`${root}/nothing`)).toBe(false);
      await expect(box.files.stat(`${root}/nothing`)).rejects.toBeInstanceOf(NotFoundError);
      const tree = await box.files.list(root, { depth: 3 });
      expect(tree.map((e) => e.path)).toContain(`${root}/a/b/x.txt`);
      expect(tree.find((e) => e.path === `${root}/a/b`)).toMatchObject({ isDir: true, depth: 2 });
      const moved = await box.files.rename(`${root}/a/b/x.txt`, `${root}/c/y.txt`);
      expect(moved).toMatchObject({ path: `${root}/c/y.txt`, size: 5 });
      await box.files.write(`${root}/c/z.txt`, 'z');
      const conflict = await box.files.rename(`${root}/c/y.txt`, `${root}/c/z.txt`).catch((e) => e);
      expect(conflict).toBeInstanceOf(SandscaleError);
      expect((conflict as SandscaleError).code).toBe('destination_exists');
      expect(await box.files.readText(`${root}/c/y.txt`)).toBe('hello');
      const full = await box.files.remove(`${root}/c`).catch((e) => e);
      expect((full as SandscaleError).code).toBe('directory_not_empty');
      expect(await box.files.remove(root, { recursive: true })).toBe(true);
      expect(await box.files.remove(root, { recursive: true })).toBe(false);

      // Commands: run, start and wait with live output, kill.
      const run = await box.commands.run('echo hi && echo oops >&2 && exit 3');
      expect(run).toMatchObject({ exitCode: 3 });
      expect(run.stdout).toContain('hi');
      const cmd = await box.commands.start('echo started && echo err >&2');
      const seen: string[] = [];
      const result = await cmd.wait({ onStdout: (d) => seen.push(d) });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('started');
      expect(result.stderr).toContain('err');
      expect(seen.join('')).toContain('started');
      expect(await cmd.wait()).toBe(result);
      expect(await cmd.kill()).toBe(false);
      const listed = await box.commands.list();
      expect(listed.some((c) => c.runId === cmd.runId)).toBe(true);
      const view = await cmd.view({ kind: 'tail', lines: 5 });
      expect(view.runId).toBe(cmd.runId);

      // Several commands at once (exec batch, #2588).
      const batch = await box.commands.runBatch(['echo a', { command: 'echo b >&2; exit 2', name: 'b' }]);
      expect(batch.finished).toBe(true);
      expect([batch.total, batch.succeeded, batch.failed]).toEqual([2, 1, 1]);
      expect(batch.results[0].stdout).toContain('a');
      expect(batch.results[1]).toMatchObject({ name: 'b', exitCode: 2 });
      expect((await box.commands.batch(batch.batchId)).total).toBe(2);

      // Test results as data (#2603): a run's go test -json output (a report file is read through a
      // streamed transfer, which the harness's worker does not carry; the mock tests cover it).
      const gotest = await box.commands.start(`printf '%s' '{"Action":"run","Package":"p","Test":"TestA"}\n{"Action":"output","Package":"p","Test":"TestA","Output":"a_test.go:12: want 1\\n"}\n{"Action":"fail","Package":"p","Test":"TestA","Elapsed":0.01}\n{"Action":"run","Package":"p","Test":"TestB"}\n{"Action":"pass","Package":"p","Test":"TestB","Elapsed":0.01}\n{"Action":"fail","Package":"p","Elapsed":0.02}\n'`);
      await gotest.wait();
      const fromRun = await gotest.testResults({ format: 'go_test_json' });
      expect([fromRun.total, fromRun.passed, fromRun.failed]).toEqual([2, 1, 1]);
      expect(fromRun.failures[0].name).toBe('TestA');

      // Lifetime: from now, refused past the cap with its numbers.
      const life = await box.setTimeout(900);
      expect(life.ttlSeconds).toBeGreaterThanOrEqual(900);
      expect(life.boundBy).toBe('server');
      const over = await box.setTimeout(86_400).catch((e) => e);
      expect(over).toBeInstanceOf(SandscaleError);
      expect((over as SandscaleError).code).toBe('timeout_exceeds_limit');

      // List filters.
      const mine = await sandscale.sandboxes.list({ region: 'us1', labels: { sdk: 'ts', run: root.slice(-6) } });
      expect(mine.data.map((s) => s.id)).toEqual([box.id]);
      expect(mine.data[0].metadata).toMatchObject({ suite: 'real' });
      const none = await sandscale.sandboxes.list({ region: 'us1', labels: { sdk: 'nobody' } });
      expect(none.data).toEqual([]);
      const recent = await sandscale.sandboxes.list({ region: 'us1', startedAfter: new Date(Date.now() - 3600_000), metadata: { suite: 'real' } });
      expect(recent.data.some((s) => s.id === box.id)).toBe(true);

      // Forks of a sandbox never forked; metrics say they are not sampled here.
      expect(await box.listForks()).toEqual({ data: [], nextCursor: undefined, hasMore: false });
      const metrics = await box.metrics();
      expect(metrics.available).toBe(false);
      expect(metrics.code).toBe('metrics_unavailable');
    } finally {
      await box.kill();
      await box.kill();
    }
  }, 120_000);
});
