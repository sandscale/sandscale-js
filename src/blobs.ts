// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { enc, type CallOptions, type Region, type Transport } from './http.js';
import { SandscaleError } from './errors.js';
import { opts } from './sandboxes.js';

/** One server-sent event of a stream: its name (`message` when it sent none) and data (parsed when JSON). */
export interface StreamEvent {
  event: string;
  data: unknown;
  id?: string;
}

/** An invoice: the hosted page or PDF link, or the PDF's bytes when the server sends them. */
export interface InvoiceDownload {
  url?: string;
  bytes?: Uint8Array;
}

export interface StreamOptions extends CallOptions {
  /** Stop after this many milliseconds (default: until the stream ends or `signal` aborts). */
  maxMs?: number;
}

export interface AuditStreamFilter extends StreamOptions {
  action?: string;
  actionPrefix?: string;
  resourceType?: string;
  actorType?: string;
}

export interface ArtifactUploadOptions extends CallOptions {
  /** The artifact's name. */
  name?: string;
  /** The run that made it. */
  runId?: string;
}

type Bytes = Uint8Array | Blob | string;

/**
 * Downloads, event streams and uploads of bytes: the operations whose answer or request is not a
 * JSON value (audit exports, invoices, template archives, workspace and build logs, build artifacts
 * and caches, support attachments). Each is one call to the route of the same catalogue action;
 * the server decides what is allowed.
 */
export class Blobs {
  constructor(private readonly t: Transport) {}

  private org(): string {
    return enc(this.t.requireOrg());
  }

  private async read(response: Promise<Response>): Promise<Uint8Array> {
    return new Uint8Array(await (await response).arrayBuffer());
  }

  private async *events(options: StreamOptions, send: (o: { region?: Region; approvalId?: string; signal: AbortSignal }) => Promise<Response>): AsyncGenerator<StreamEvent> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    options.signal?.addEventListener('abort', onAbort);
    const timer = options.maxMs !== undefined ? setTimeout(() => controller.abort(), options.maxMs) : undefined;
    try {
      const response = await send({ region: options.region, approvalId: options.approvalId, signal: controller.signal });
      if (!response.body) throw new SandscaleError(502, 'empty_body', 'the server sent no stream');
      yield* parseEvents(response.body);
    } catch (e) {
      if (controller.signal.aborted && (e as { name?: string }).name === 'AbortError') return;
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  private async put<T>(method: 'POST' | 'PUT', path: string, query: Record<string, string | undefined>, data: Bytes, contentType: string, options: CallOptions): Promise<T> {
    return this.t.request<T>({ method, path, query, body: toBytes(data), contentType, timeoutMs: 600 * 1000, ...opts(options) });
  }

  // Audit

  /** One sealed audit segment with its signed manifest (`GET /api/v1/audit-logs/cold-segments/{seq}/bundle`). */
  auditSegmentBundle(seq: number | string, options: CallOptions = {}): Promise<Uint8Array> {
    return this.read(this.t.request<Response>({ method: 'GET', path: `/api/v1/audit-logs/cold-segments/${enc(String(seq))}/bundle`, accept: '*/*', raw: true, timeoutMs: 600 * 1000, ...opts(options) }));
  }

  /** An audit export's signed file (`GET /api/v1/audit-logs/exports/{exportID}/download`); the download is audited. */
  auditExportDownload(exportId: string, options: CallOptions = {}): Promise<Uint8Array> {
    return this.read(this.t.request<Response>({ method: 'GET', path: `/api/v1/audit-logs/exports/${enc(exportId)}/download`, accept: '*/*', raw: true, timeoutMs: 600 * 1000, ...opts(options) }));
  }

  /** The organization's new audit entries as they happen (`GET /api/v1/audit-logs/stream`). */
  auditStream(filter: AuditStreamFilter = {}): AsyncGenerator<StreamEvent> {
    const { action, actionPrefix, resourceType, actorType, ...options } = filter;
    return this.events(options, (o) => this.t.request<Response>({ method: 'GET', path: '/api/v1/audit-logs/stream', query: { action, action_prefix: actionPrefix, resource_type: resourceType, actor_type: actorType }, accept: 'text/event-stream', raw: true, timeoutMs: 24 * 3600 * 1000, ...o }));
  }

  // Billing

  /** An invoice: its PDF or hosted page link, or the PDF itself (`GET /api/v1/orgs/{orgID}/billing/invoices/{invoiceID}/download`). */
  async invoiceDownload(invoiceId: string, options: CallOptions = {}): Promise<InvoiceDownload> {
    const response = await this.t.request<Response>({
      method: 'GET',
      path: `/api/v1/orgs/${this.org()}/billing/invoices/${enc(invoiceId)}/download`,
      accept: '*/*',
      raw: true,
      ...opts(options),
    });
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('json')) {
      const body = (await response.json()) as { url?: unknown };
      return { url: typeof body.url === 'string' ? body.url : undefined };
    }
    return { bytes: new Uint8Array(await response.arrayBuffer()) };
  }

  // Build hosts

  /** Stores a build output of a lease (`POST .../build/leases/{leaseID}/artifacts`); answers the artifact the server made. */
  storeArtifact(leaseId: string, data: Bytes, options: ArtifactUploadOptions = {}): Promise<Record<string, unknown>> {
    return this.put('POST', `/api/v1/orgs/${this.org()}/build/leases/${enc(leaseId)}/artifacts`, { name: options.name, run_id: options.runId }, data, 'application/octet-stream', options);
  }

  /** Stores a cache entry under a key (`PUT .../build/leases/{leaseID}/caches/{cacheName}/entries`); keys are immutable. */
  storeCacheEntry(leaseId: string, cacheName: string, key: string, data: Bytes, options: CallOptions = {}): Promise<Record<string, unknown>> {
    return this.put('PUT', `/api/v1/orgs/${this.org()}/build/leases/${enc(leaseId)}/caches/${enc(cacheName)}/entries`, { key }, data, 'application/octet-stream', options);
  }

  /** Stores a run's log, plain text up to 8 MiB, once, by the lease's holder (`PUT .../runs/{runID}/log`). */
  storeRunLog(leaseId: string, runId: string, log: string | Uint8Array, options: CallOptions = {}): Promise<Record<string, unknown>> {
    return this.put('PUT', `/api/v1/orgs/${this.org()}/build/leases/${enc(leaseId)}/runs/${enc(runId)}/log`, {}, log, 'text/plain; charset=utf-8', options);
  }

  // Templates

  /** Imports a new template version from a zip archive (`POST /api/v1/orgs/{orgID}/templates/{id}/versions`). */
  importTemplateVersion(templateId: string, zip: Uint8Array | Blob, options: CallOptions = {}): Promise<Record<string, unknown>> {
    return this.put('POST', `/api/v1/orgs/${this.org()}/templates/${enc(templateId)}/versions`, {}, zip, 'application/zip', options);
  }

  /** A template version's source archive (`GET .../templates/{id}/versions/{vid}/archive`). */
  templateVersionArchive(templateId: string, versionId: string, options: CallOptions = {}): Promise<Uint8Array> {
    return this.read(this.t.request<Response>({ method: 'GET', path: `/api/v1/orgs/${this.org()}/templates/${enc(templateId)}/versions/${enc(versionId)}/archive`, accept: '*/*', raw: true, timeoutMs: 600 * 1000, ...opts(options) }));
  }

  // Workspaces and sandboxes: log streams

  /** The workspace agent's logs (`GET .../workspaces/{wsID}/agent/logs/stream`). */
  workspaceAgentLogs(workspaceId: string, options: StreamOptions = {}): AsyncGenerator<StreamEvent> {
    return this.events(options, (o) => this.t.request<Response>({ method: 'GET', path: `/api/v1/orgs/${this.org()}/workspaces/${enc(workspaceId)}/agent/logs/stream`, accept: 'text/event-stream', raw: true, timeoutMs: 24 * 3600 * 1000, ...o }));
  }

  /** A workspace build's log lines, then an end event with its final state (`GET .../builds/{buildID}/logs/stream`). */
  workspaceBuildLogs(workspaceId: string, buildId: string, options: StreamOptions = {}): AsyncGenerator<StreamEvent> {
    return this.events(options, (o) => this.t.request<Response>({ method: 'GET', path: `/api/v1/orgs/${this.org()}/workspaces/${enc(workspaceId)}/builds/${enc(buildId)}/logs/stream`, accept: 'text/event-stream', raw: true, timeoutMs: 24 * 3600 * 1000, ...o }));
  }

  /** The chunk stream of a run started with `sandboxes.exec`; resume with `fromChunk` (`GET /api/v1/sandbox/instances/{id}/logs`). */
  sandboxLogs(sandboxId: string, runId: string, options: StreamOptions & { fromChunk?: number } = {}): AsyncGenerator<StreamEvent> {
    const { fromChunk, ...rest } = options;
    return this.events(rest, (o) => this.t.request<Response>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(sandboxId)}/logs`, query: { run_id: runId, from_chunk: fromChunk }, accept: 'text/event-stream', raw: true, timeoutMs: 24 * 3600 * 1000, ...o }));
  }

  // Support

  /** One attachment of a support case the caller may read (`GET /api/v1/support/cases/{caseID}/attachments/{attachmentID}`). */
  supportAttachment(caseId: string, attachmentId: string, options: CallOptions = {}): Promise<Uint8Array> {
    return this.read(this.t.request<Response>({ method: 'GET', path: `/api/v1/support/cases/${enc(caseId)}/attachments/${enc(attachmentId)}`, accept: '*/*', raw: true, timeoutMs: 600 * 1000, ...opts(options) }));
  }
}

function toBytes(data: Bytes): Uint8Array | Blob {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

/** Reads server-sent events from a body: `event:`, `data:` (several lines join with a newline), `id:`; comments are skipped. */
export async function* parseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let id: string | undefined;
  let data: string[] = [];
  const flush = (): StreamEvent | undefined => {
    if (!event && data.length === 0) return undefined;
    const text = data.join('\n');
    let parsed: unknown = text;
    try {
      if (text) parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    const out: StreamEvent = { event: event || 'message', data: parsed };
    if (id !== undefined) out.id = id;
    event = '';
    data = [];
    return out;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          const ev = flush();
          if (ev) yield ev;
        } else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        else if (line.startsWith('id:')) id = line.slice(3).trim();
      }
      if (done) break;
    }
    const last = flush();
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}
