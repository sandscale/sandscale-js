// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0
//
// A sandbox through its handle: files, a command started without waiting, its lifetime.
//
//   npm run build && SANDSCALE_API_KEY=... node examples/handle.mjs
//
// SANDSCALE_EXAMPLE_DIR is the directory to work in (default /workspace).

import { Sandscale, SandscaleError } from '../dist/index.mjs';

const root = process.env.SANDSCALE_EXAMPLE_DIR || '/workspace';
const sandscale = new Sandscale();
const box = await sandscale.sandboxes.start({ timeoutSeconds: 600, labels: { example: 'handle' } });
try {
  await box.files.makeDir(`${root}/demo`);
  await box.files.write(`${root}/demo/a.txt`, 'one');
  if (root === '/workspace') {
    // Many files in one request: one archive the server unpacks below /workspace.
    await box.files.writeFiles([{ path: 'demo/b.txt', data: 'two' }, { path: 'demo/c.txt', data: 'three' }]);
  }
  console.log('files:', (await box.files.list(`${root}/demo`)).map((e) => e.name));
  console.log('stat:', await box.files.stat(`${root}/demo/a.txt`));

  const cmd = await box.commands.start(`cat ${root}/demo/a.txt && echo done`);
  const result = await cmd.wait({ onStdout: (text) => console.log('live:', text.trim()) });
  console.log('exit code:', result.exitCode);

  const life = await box.setTimeout(300);
  console.log(`ends at ${life.expiresAt?.toISOString()} (cap ${life.limitSeconds} s, set by the ${life.boundBy})`);
  try {
    await box.setTimeout(24 * 3600);
  } catch (e) {
    if (e instanceof SandscaleError) console.log('refused:', e.code);
    else throw e;
  }
  await box.files.remove(`${root}/demo`, { recursive: true });
} finally {
  await box.kill();
}
