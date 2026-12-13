// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { SandscaleError } from './errors.js';
import { enc, type CallOptions, type Transport } from './http.js';
import { OPERATIONS, type Operation } from './operations.gen.js';

const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** The operations `call` can run: every JSON operation of the Sandscale API. */
export function operations(): readonly Operation[] {
  return OPERATIONS;
}

export interface GenericCallOptions extends CallOptions {
  /** Makes a retried write run once (sent as Idempotency-Key). */
  idempotencyKey?: string;
}

/**
 * Runs any operation of the Sandscale API by its catalogue name (`sandbox_create`,
 * `workspace_list`, ...; `operations()` lists them with their arguments). The request is built
 * from the generated operation table; the server decides everything else, so a call the plan or
 * the permissions do not allow is refused with the server's own code.
 */
export async function call<T = unknown>(
  t: Transport,
  operation: string,
  args: Record<string, unknown> = {},
  options: GenericCallOptions = {},
): Promise<T> {
  const op = BY_NAME.get(operation);
  if (!op) throw new SandscaleError(400, 'unknown_operation', `there is no operation ${JSON.stringify(operation)}`);
  const known = new Set(op.params.map((p) => p.name));
  const unknown = Object.keys(args).filter((k) => !known.has(k));
  if (unknown.length > 0) throw new SandscaleError(400, 'invalid_arguments', `${operation} has no argument ${unknown.sort().join(', ')}`);

  let path = op.path;
  const query: Record<string, string | number | boolean> = { ...(op.fixed_query ?? {}) };
  let body: Record<string, unknown> | undefined;
  let whole: unknown;
  let region = options.region;
  for (const p of op.params) {
    let v: unknown = args[p.name];
    if (p.org) v = t.requireOrg();
    if (v === undefined || v === null) {
      if (p.required && p.in !== 'region') throw new SandscaleError(400, 'invalid_arguments', `${p.name} is required`);
      continue;
    }
    const wire = p.wire ?? p.name;
    switch (p.in) {
      case 'path': {
        const rest = path.includes(`{${p.name}...}`);
        const seg = rest
          ? String(v)
              .replace(/^\/+|\/+$/g, '')
              .split('/')
              .map(enc)
              .join('/')
          : enc(String(v));
        path = path.replace(`{${p.name}...}`, seg).replace(`{${p.name}}`, seg);
        break;
      }
      case 'query':
        if (typeof v === 'object') throw new SandscaleError(400, 'invalid_arguments', `${p.name} must be a string, number or boolean`);
        query[wire] = v as string | number | boolean;
        break;
      case 'query_all':
        for (const [k, qv] of Object.entries(v as Record<string, unknown>)) {
          if (typeof qv === 'object') throw new SandscaleError(400, 'invalid_arguments', `${p.name}.${k} must be a string, number or boolean`);
          query[k] = qv as string | number | boolean;
        }
        break;
      case 'body':
        (body ??= {})[wire] = v;
        break;
      case 'whole':
        whole = v;
        break;
      case 'region':
        region = String(v);
        break;
    }
  }
  if (path.includes('{')) throw new SandscaleError(400, 'invalid_arguments', `${operation} needs all of its path arguments`);
  const write = op.method !== 'GET' && op.method !== 'HEAD';
  const json = whole ?? body ?? (write && op.method !== 'DELETE' ? {} : undefined);
  return t.request<T>({
    method: op.method,
    path,
    query,
    json,
    region: region as CallOptions['region'],
    signal: options.signal,
    idempotencyKey: options.idempotencyKey,
  });
}
