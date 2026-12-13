// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The typed Sandscale API (`client.api`): the same functions a code mode script calls
// (`sandscale.<namespace>.<fn>(args)`), built from the generated operations table in api.gen.ts.
// Nothing here is written per operation: each function maps its argument object onto the request
// as the table says, and the call goes through the shared transport (auth, regions, retries and
// error mapping), so it behaves like every other call of the SDK. The server decides what is
// allowed; the checks here only keep a malformed call from being sent.

import { operations, type Operation, type OperationParam, type SandscaleApi } from './api.gen.js';
import { ConfigurationError, SandscaleError } from './errors.js';
import type { QueryValue, Region, RequestSpec, Transport } from './http.js';

export type { SandscaleApi, Operation, OperationParam, VaultRef } from './api.gen.js';
export { operations } from './api.gen.js';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const ORG_PARAM_NAMES = new Set(['organization_id', 'organizationid', 'org_id', 'orgid']);
const MAX_IDEMPOTENCY_KEY = 255;

/** Builds the typed API over a transport: one object per namespace, one function per operation. */
export function buildApi(transport: Transport, table: readonly Operation[] = operations): SandscaleApi {
  const api: Record<string, Record<string, (input?: unknown) => Promise<unknown>>> = {};
  for (const op of table) {
    const ns = (api[op.ns] ??= {});
    ns[op.fn] = (input?: unknown) => callOperation(transport, op, input);
  }
  return api as unknown as SandscaleApi;
}

/** Finds an operation by its catalogue name (e.g. `sandbox_create`). */
export function findOperation(name: string, table: readonly Operation[] = operations): Operation | undefined {
  return table.find((op) => op.op === name);
}

/**
 * Whether a parameter names the caller's Organization: the table's `from: "org"`, or an argument
 * that names an Organization by its id (`organization_id` and the like), which is always the
 * caller's own (the server's rule, toolcatalog.IsOrgParam).
 */
function isOrgParam(p: OperationParam): boolean {
  if (p.from === 'org') return true;
  if (p.in === 'region') return false;
  return ORG_PARAM_NAMES.has((p.wire || p.name).toLowerCase());
}

/** Maps one call's arguments onto a request and sends it. Exported for tests and wrappers. */
export async function callOperation(transport: Transport, op: Operation, input?: unknown): Promise<unknown> {
  const spec = requestFor(transport, op, input);
  const answer = await transport.request<unknown>(spec);
  return answer === undefined ? {} : answer;
}

/** The request one call sends; throws before any request when the arguments do not fit. */
export function requestFor(transport: Transport, op: Operation, input?: unknown): RequestSpec {
  if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
    throw new ConfigurationError(`${op.ns}.${op.fn} takes one object of arguments`);
  }
  const args: Record<string, unknown> = { ...((input ?? {}) as Record<string, unknown>) };
  const params = new Map(op.params.map((p) => [p.name, p]));

  // The SDK's own arguments: confirm and idempotency_key are never sent as arguments.
  const ownKey = params.has('idempotency_key');
  const ownConfirm = params.has('confirm');
  let idempotencyKey: string | undefined;
  if (!ownKey && 'idempotency_key' in args) {
    const key = args.idempotency_key;
    delete args.idempotency_key;
    if (key !== undefined) {
      if (!op.mutates) throw new ConfigurationError(`${op.ns}.${op.fn}: idempotency_key applies to operations that change something`);
      if (typeof key !== 'string' || key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY || /[^\x20-\x7e]/.test(key)) {
        throw new ConfigurationError(`${op.ns}.${op.fn}: idempotency_key must be 1 to ${MAX_IDEMPOTENCY_KEY} printable characters`);
      }
      idempotencyKey = key;
    }
  }
  let confirmed = false;
  if (!ownConfirm && 'confirm' in args) {
    if (!op.confirm) throw new ConfigurationError(`${op.ns}.${op.fn} has no argument confirm`);
    confirmed = args.confirm === true;
    delete args.confirm;
  }

  const unknown = Object.keys(args).filter((k) => !params.has(k)).sort();
  if (unknown.length > 0) {
    throw new ConfigurationError(`${op.ns}.${op.fn} has no argument ${unknown.join(', ')}`);
  }
  if (op.confirm && !confirmed) {
    throw new SandscaleError(0, 'confirmation_required', `${op.ns}.${op.fn} removes or ends something, or changes billing: pass confirm: true to run it`, {
      details: { operation: op.op, next: { confirm: true } },
    });
  }

  let path = op.path;
  const query: Record<string, QueryValue | QueryValue[]> = { ...(op.fixed_query ?? {}) };
  let body: Record<string, unknown> | undefined;
  let whole: unknown;
  let region: Region | undefined;
  for (const p of op.params) {
    let value = args[p.name];
    if (isOrgParam(p)) {
      if (value !== undefined && value !== null) {
        if (typeof value !== 'string' || (transport.orgId !== undefined && value !== transport.orgId)) {
          throw new ConfigurationError(`${op.ns}.${op.fn}: ${p.name} is the client's organization; leave it out`);
        }
      } else {
        value = transport.orgId;
        if (value === undefined && (p.in === 'path' || p.required)) transport.requireOrg();
      }
    }
    if (value === undefined || value === null) {
      if (p.required) throw new ConfigurationError(`${op.ns}.${op.fn}: ${p.name} is required`);
      continue;
    }
    const wire = p.wire || p.name;
    switch (p.in) {
      case 'path': {
        const rest = path.includes(`{${p.name}...}`);
        const segment = pathValue(op, p.name, value, rest);
        path = path.replace(`{${p.name}...}`, segment).replace(`{${p.name}}`, segment);
        break;
      }
      case 'query':
        addQuery(op, query, wire, value);
        break;
      case 'query_all':
        if (typeof value !== 'object' || Array.isArray(value)) throw new ConfigurationError(`${op.ns}.${op.fn}: ${p.name} must be an object`);
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined && v !== null) addQuery(op, query, k, v);
        break;
      case 'body':
        (body ??= {})[wire] = value;
        break;
      case 'whole':
        whole = value;
        break;
      case 'region':
        if (typeof value !== 'string' || !value) throw new ConfigurationError(`${op.ns}.${op.fn}: ${p.name} must be a region name`);
        region = value;
        break;
      default:
        throw new ConfigurationError(`${op.ns}.${op.fn}: the SDK does not know where ${p.name} goes (${p.in}); update the SDK`);
    }
  }
  if (/\{[^}]*\}/.test(path)) throw new ConfigurationError(`${op.ns}.${op.fn} needs all of its path arguments`);

  let json: unknown;
  if (whole !== undefined) json = whole;
  else if (body !== undefined) json = body;
  else if (BODY_METHODS.has(op.method)) json = {};
  return {
    method: op.method,
    path,
    query: Object.keys(query).length > 0 ? query : undefined,
    json,
    region,
    idempotencyKey,
  };
}

/**
 * One path argument: a plain string or number that is one segment (or, for a rest-of-path
 * argument, plain segments joined by `/`), so no argument can change which route is served.
 */
function pathValue(op: Operation, name: string, value: unknown, rest: boolean): string {
  let s: string;
  if (typeof value === 'string') s = value;
  else if (typeof value === 'number' && Number.isFinite(value)) s = String(value);
  else throw new ConfigurationError(`${op.ns}.${op.fn}: ${name} must be a string`);
  if (rest) s = s.replace(/^\/+|\/+$/g, '');
  const segments = rest ? s.split('/') : [s];
  for (const segment of segments) {
    if (!safeSegment(segment)) throw new ConfigurationError(`${op.ns}.${op.fn}: ${name} must be a plain name or id`);
  }
  return segments.map(encodeURIComponent).join('/');
}

/** Non-empty, at most 256 characters, not . or .., and none of / \ ? # % or a control character. */
function safeSegment(s: string): boolean {
  if (s === '' || s === '.' || s === '..' || s.length > 256) return false;
  return !/[\x00-\x1f\x7f/\\?#%]/.test(s);
}

function addQuery(op: Operation, query: Record<string, QueryValue | QueryValue[]>, key: string, value: unknown): void {
  const items = Array.isArray(value) ? value : [value];
  const out: QueryValue[] = [];
  for (const item of items) {
    if (typeof item === 'string' || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) out.push(item);
    else if (typeof item === 'object' && item !== null && !Array.isArray(item)) out.push(JSON.stringify(item));
    else throw new ConfigurationError(`${op.ns}.${op.fn}: ${key} must be a string, number, boolean or list`);
  }
  const prior = query[key];
  const merged = prior === undefined ? out : [...(Array.isArray(prior) ? prior : [prior]), ...out];
  query[key] = merged.length === 1 ? merged[0] : merged;
}
