// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// SANDSCALE_ROUTE_INVENTORY names the server's route inventory files (colon separated; the source
// repository sets it). Without it the checks that the server mounts every route are skipped.

import { existsSync, readFileSync } from 'node:fs';

const FILES = (process.env.SANDSCALE_ROUTE_INVENTORY ?? '').split(':').filter(Boolean);

export function hasInventory(): boolean {
  return FILES.length > 0 && FILES.every(existsSync);
}

/** Every mounted route as `METHOD /path` with path parameters written `{}`. */
export function mountedRoutes(): Set<string> {
  const mounted = new Set<string>();
  for (const f of FILES) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = /^(?:\S+ )?((?:GET|POST|PUT|PATCH|DELETE) \/\S*)/.exec(line);
      if (m) mounted.add(m[1].replace(/\{[^}/]*\}/g, '{}'));
    }
  }
  return mounted;
}
