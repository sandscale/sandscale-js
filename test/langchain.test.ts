// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';

import type { Sandscale } from '../src/index';
import { SandscaleToolkit } from '../src/integrations/langchain';

function fake() {
  const files = new Map<string, Uint8Array>();
  const sandboxes = {
    create: vi.fn(async () => ({ id: 'sb-1', region: 'us' })),
    stop: vi.fn(async () => undefined),
    run: vi.fn(async () => ({ runId: 'r1', exitCode: 0, stdout: '42\n', stderr: '', durationMs: 1, oomKilled: false, timedOut: false })),
    writeFile: vi.fn(async (_id: string, path: string, data: string) => {
      files.set(path, new TextEncoder().encode(data));
    }),
    readFile: vi.fn(async (_id: string, path: string) => files.get(path) ?? new Uint8Array()),
  };
  return { client: { sandboxes } as unknown as Sandscale, sandboxes };
}

describe('SandscaleToolkit', () => {
  it('runs commands and moves files in its sandbox, and stops the sandbox it started', async () => {
    const { client, sandboxes } = fake();
    const toolkit = await SandscaleToolkit.create(client, { template: 'builtin:node', timeoutSeconds: 900 });
    expect(sandboxes.create).toHaveBeenCalledWith({ template: 'builtin:node', timeoutSeconds: 900 });
    const tools = Object.fromEntries(toolkit.getTools().map((t) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(['sandscale_read_file', 'sandscale_run', 'sandscale_write_file']);

    expect(await tools.sandscale_write_file.invoke({ path: 'app.js', content: 'console.log(42)' })).toBe(
      'wrote 15 bytes to /workspace/app.js',
    );
    expect(await tools.sandscale_read_file.invoke({ path: 'app.js' })).toBe('console.log(42)');
    expect(await tools.sandscale_run.invoke({ command: 'node app.js' })).toBe('exit code 0\n42\n');
    expect(sandboxes.run).toHaveBeenCalledWith('sb-1', 'node app.js', { region: 'us', workdir: '/workspace', timeoutSeconds: 300 });

    await toolkit.close();
    expect(sandboxes.stop).toHaveBeenCalledWith('sb-1', { region: 'us' });
  });

  it('leaves an existing sandbox running', async () => {
    const { client, sandboxes } = fake();
    await SandscaleToolkit.on(client, 'sb-9').close();
    expect(sandboxes.stop).not.toHaveBeenCalled();
  });
});
