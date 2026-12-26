// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { toMembership, toServices, type PrivateNetworkMembership, type PrivateService, type PrivateServices } from './private_network.js';
import { CommandHandle, SandboxHandle, type CommandInfo, type FileInfo, type FileListing, type ForkPage, type SandboxLifetime, type SandboxMetrics, type WriteEntry } from './handle.js';
import { SandboxWakingError, SandscaleError, ServerError } from './errors.js';
import { enc, type CallOptions, type Region, type Transport } from './http.js';
import { toAttachment, toCacheResult, toVolume } from './volumes.js';
import {
  PROCESS_KILL_SCRIPT,
  PROCESS_LIST_SCRIPT,
  PROCESS_LOGS_SCRIPT,
  PROCESS_START_SCRIPT,
  PROCESS_WAIT_PORT_SCRIPT,
} from './processes.js';
import type { CreatePreviewLinkOptions, ExposePortOptions, PortExposure, PreviewLink, PublicPreviewPolicy, PublicPreviewStatus, SandboxSshCertificate, SandboxSshInfo } from './models.js';
import type {
  AttachVolumeOptions,
  BatchCommand,
  BatchReadOptions,
  BatchResult,
  Notice,
  CacheOptions,
  CacheResult,
  CreateManyOptions,
  CreateSandboxOptions,
  DetachVolumeOptions,
  FileEntry,
  Fork,
  ForkOptions,
  ListResult,
  ListSandboxesOptions,
  OutputChunk,
  RegionPage,
  RepoCheckout,
  RunBatchOptions,
  RunOptions,
  RunResult,
  QueuedStart,
  Sandbox,
  SandboxActivity,
  SandboxActivityOptions,
  ComputeActivity,
  ComputeActivityGroup,
  ComputeActivityOptions,
  ComputeActivityScope,
  AddHostsResult,
  SandboxNetwork,
  Snapshot,
  SnapshotBatch,
  Volume,
  VolumeAttachment,
} from './types.js';
import { LiveOutput } from './live.js';
import {
  fillUploadLink,
  requestUploadLink,
  uploadFolder,
  type UploadFolderOptions,
  type UploadFolderResult,
  type UploadLink,
  type UploadLinkOptions,
  type UploadLinkResult,
} from './upload.js';

// The server waits for the command up to its timeout plus a 30 s worker margin.
const EXEC_MARGIN_SECONDS = 30;
/** The longest a batch may take as a whole (the server's bound, batch_too_long above it). */
const BATCH_MAX_SECONDS = 3600 + 45;
// keepAwake retries a sandbox that is still waking this often, waiting at most this long each time.
/** How long `createMany` waits for its answer: the server bounds the whole batch to 4 minutes. */
const SNAPSHOT_BATCH_TIMEOUT_MS = 5 * 60_000;
const WAKING_RETRIES = 3;
const WAKING_MAX_WAIT_MS = 10_000;

type Raw = Record<string, unknown>;

/** A background process of a sandbox (`startProcess`). */
export interface ProcessInfo {
  processId: string;
  state: 'running' | 'exited' | 'lost';
  exitCode?: number;
  command: string;
  /** The process's pid in the sandbox. */
  pid?: number;
  /** When it started and, once it exited, ended (seconds since the epoch, the sandbox's clock). */
  startedAt?: number;
  endedAt?: number;
  /** How long it has run (running) or ran (exited), in seconds. */
  durationSeconds?: number;
  /** The last line of its output, at most 160 bytes. */
  lastLine?: string;
}

/** A read of a background process's output (`processLogs`). */
export interface ProcessLogs {
  processId: string;
  state: 'running' | 'exited' | 'lost';
  exitCode?: number;
  text: string;
  /** Pass as `offset` to read on from here. */
  nextOffset: number;
  logBytes: number;
}

/** The error code of a command sent to a box still restoring its /workspace from a snapshot. */
export const SANDBOX_RESTORING = 'sandbox_restoring';
/** The end reason of a box whose /workspace could not be restored from its snapshot. */
export const END_RESTORE_FAILED = 'restore_failed';
/** How long a long create, snapshot or batch is waited on by default. */
const LONG_WAIT_DEFAULT_SECONDS = 1800;
/** How long a command keeps retrying a box that is still restoring. */
const RESTORING_RETRY_MS = 10 * 60_000;

/** A key of one call's own: sent on that call and every retry of it, never on another call. */
function callKey(kind: string): string {
  return `${kind}-${randomHex(16)}`;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Runs a shell line with bash -lc where the sandbox's image has bash, else sh -c (the server's
 * sandboxwire.ShellCommand); the line is an argument, so its quoting and exit code are kept. */
const SHELL_SCRIPT = 'command -v bash >/dev/null 2>&1 && exec bash -lc "$1"; exec sh -c "$1"';
function shellCommand(line: string): string[] {
  return ['sh', '-c', SHELL_SCRIPT, 'sh', line];
}

export class Sandboxes {
  constructor(private readonly t: Transport) {}

  /**
   * A handle on sandbox `id` with its files, commands and sessions. A paused sandbox is resumed
   * first; one that ended answers 409 `instance_not_active`.
   */
  async connect(id: string, options: CallOptions = {}): Promise<SandboxHandle> {
    let box = await this.get(id, options);
    if (box.status === 'paused') {
      await this.resume(id, options);
      box = await this.get(id, options);
    }
    if (!['pending', 'starting', 'running'].includes(box.status)) {
      throw new SandscaleError(409, 'instance_not_active', `the sandbox has ended (${box.status}); start a new one`);
    }
    return new SandboxHandle(this, box);
  }

  /** Starts a sandbox (as `create`) and returns a handle on it. */
  async start(options: CreateSandboxOptions = {}): Promise<SandboxHandle> {
    return new SandboxHandle(this, await this.create(options));
  }

  /** A handle on a sandbox record already read (`get`, `list`, `create`). */
  handle(box: Sandbox): SandboxHandle {
    return new SandboxHandle(this, box);
  }

  /**
   * Makes the sandbox end `seconds` from now, longer or shorter than before, never past its plan's
   * session length counted from its start (422 `timeout_exceeds_limit` names the cap and what is left).
   */
  async setTimeout(id: string, seconds: number, options: CallOptions = {}): Promise<SandboxLifetime> {
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/timeout`,
      json: { timeout_seconds: seconds },
      // Setting the same lifetime again is harmless: a retry is safe.
      idempotencyKey: `timeout-${id}-${seconds}-${randomHex(4)}`,
      ...opts(options),
    });
    return {
      id: String(raw.id ?? id),
      ttlSeconds: Number(raw.ttl_seconds ?? 0),
      startedAt: date(raw.started_at),
      expiresAt: date(raw.expires_at),
      maxExpiresAt: date(raw.max_expires_at),
      limitSeconds: Number(raw.limit_seconds ?? 0),
      boundBy: String(raw.bound_by ?? ''),
    };
  }

  /** Describes one path: 404 `file_not_found` (a `NotFoundError`) when nothing is there. */
  async stat(id: string, path: string, options: CallOptions = {}): Promise<FileInfo> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/files/stat`, query: { path }, ...opts(options) });
    return toFileInfo(raw);
  }

  /** Whether anything (a file, a directory, a link) is at `path`. */
  async exists(id: string, path: string, options: CallOptions = {}): Promise<boolean> {
    try {
      await this.stat(id, path, options);
      return true;
    } catch (e) {
      if (e instanceof SandscaleError && e.code === 'file_not_found') return false;
      throw e;
    }
  }

  /**
   * Removes a file, link or empty directory (with `recursive`, a directory and its content). False
   * when nothing was there, so a retry is safe.
   */
  async remove(id: string, path: string, options: CallOptions & { recursive?: boolean } = {}): Promise<boolean> {
    const raw = await this.t.request<Raw>({
      method: 'DELETE',
      path: `/api/v1/sandbox/instances/${enc(id)}/files`,
      query: { path, recursive: options.recursive ? 'true' : undefined },
      ...opts(options),
    });
    return raw.removed === true;
  }

  /** Moves `from` to `to`, creating the directories above `to`; a file at `to` is replaced only with `overwrite`. */
  async rename(id: string, from: string, to: string, options: CallOptions & { overwrite?: boolean } = {}): Promise<FileInfo> {
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/files/rename`,
      json: { from, to, overwrite: options.overwrite === true },
      ...opts(options),
    });
    return toFileInfo((raw.entry as Raw | undefined) ?? {});
  }

  /** Makes a directory with its parents. False when it was already there. */
  async makeDir(id: string, path: string, options: CallOptions = {}): Promise<boolean> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/files/mkdir`, json: { path }, ...opts(options) });
    return raw.created === true;
  }

  /** Lists a directory `depth` levels deep (1 to 10, default 1); at most 10,000 entries (`truncated`). */
  async listTree(id: string, path: string, options: CallOptions & { depth?: number } = {}): Promise<FileListing> {
    const depth = options.depth ?? 1;
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/files`, query: { path, depth }, ...opts(options) });
    const entries = ((raw.entries as Raw[] | undefined) ?? []).map((e) => ({
      name: String(e.name ?? ''),
      path: String(e.path ?? ''),
      type: String(e.type ?? 'other'),
      isDir: e.type === 'dir',
      size: Number(e.size_bytes ?? 0),
      depth: Number(e.depth ?? 1),
    }));
    return { path: String(raw.path ?? path), depth: Number(raw.depth ?? depth), entries, truncated: raw.truncated === true };
  }

  /** Reads a file as a stream (the raw transfer route, up to its bound, 1 GiB by default). */
  async readStream(id: string, path: string, options: CallOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const response = await this.t.request<Response>({
      method: 'GET',
      path: `/api/v1/sandbox/instances/${enc(id)}/files`,
      query: { path, raw: 1 },
      accept: 'application/octet-stream',
      raw: true,
      timeoutMs: 3600 * 1000,
      ...opts(options),
    });
    if (!response.body) throw new SandscaleError(502, 'empty_body', `the server sent no content for ${path}`);
    return response.body;
  }

  /** Streams a file into the sandbox; it appears at `path` only when every byte arrived. */
  async writeStream(
    id: string,
    path: string,
    data: ReadableStream<Uint8Array> | Blob | Uint8Array,
    options: CallOptions & { mode?: string } = {},
  ): Promise<void> {
    await this.t.request({
      method: 'PUT',
      path: `/api/v1/sandbox/instances/${enc(id)}/files`,
      query: { path, mode: options.mode },
      body: data,
      contentType: 'application/octet-stream',
      timeoutMs: 3600 * 1000,
      ...opts(options),
    });
  }

  /** Writes many files in one request: a gzip tar archive the server unpacks below `dir` (/workspace). */
  async writeFiles(id: string, files: WriteEntry[], options: CallOptions & { dir?: string } = {}): Promise<{ files: number; bytes: number }> {
    const dir = options.dir ?? '/workspace';
    const archive = await gzip(tarArchive(files, dir));
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/project`,
      query: { dir },
      body: archive,
      contentType: 'application/gzip',
      timeoutMs: 600 * 1000,
      ...opts(options),
    });
    return { files: Number(raw.files ?? files.length), bytes: Number(raw.bytes ?? raw.size_bytes ?? 0) };
  }

  /**
   * A single-use upload link (5 minutes): fill it with one PUT of `contentType` and no credential,
   * for example from a local tool. Only a person's own sign-in or an API key gets one.
   */
  async uploadLink(id: string, options: UploadLinkOptions = {}): Promise<UploadLink> {
    return requestUploadLink(this.t, id, { ...options, ...opts(options) });
  }

  /** Fills an upload link (no credential is sent). On 404 the link was refused: ask for a new one. */
  async fillUploadLink(link: UploadLink, data: Uint8Array, options: CallOptions = {}): Promise<UploadLinkResult> {
    return fillUploadLink(this.t, link, data, opts(options));
  }

  /**
   * Uploads a local folder fast (Node.js): gzip tar archives of at most 64 MiB, each sent to its
   * own upload link with no credential, unpacked into `dir` (default /workspace/project). `.git` is
   * left out; the server applies the folder's .gitignore files and its secret file rules to every
   * part. Files above 32 MiB are left out and listed in `tooLarge`.
   */
  async uploadFolder(id: string, localDir: string, options: UploadFolderOptions = {}): Promise<UploadFolderResult> {
    return uploadFolder(this.t, id, localDir, options);
  }

  /** CPU, memory and disk samples; `available` false with the server's reason where none are taken. */
  async metrics(id: string, options: CallOptions = {}): Promise<SandboxMetrics> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/metrics`, ...opts(options) });
    const alloc = (raw.allocation as Raw | undefined) ?? {};
    const samples = ((raw.metrics as Raw[] | undefined) ?? []).map((m) => ({
      timestamp: date(m.timestamp),
      cpuUsedPct: m.cpu_used_pct as number | undefined,
      memUsedMb: m.mem_used_mb as number | undefined,
      diskUsedMb: m.disk_used_mb as number | undefined,
      diskTotalMb: m.disk_total_mb as number | undefined,
      raw: m,
    }));
    return {
      available: raw.available === true || (samples.length > 0 && !raw.code),
      code: (raw.code as string) || undefined,
      reason: (raw.reason as string) || undefined,
      status: String(raw.status ?? ''),
      allocation: { cpuCount: alloc.cpu_count as number | undefined, memoryMb: alloc.mem_total_mb as number | undefined },
      samples,
    };
  }

  /** Starts a command without waiting and returns its handle (`wait`, `kill`, `output`). */
  async startCommand(id: string, command: string[] | string, options: Omit<RunOptions, 'onStdout' | 'onStderr'> = {}): Promise<CommandHandle> {
    const argv = typeof command === 'string' ? shellCommand(command) : command;
    const body: Raw = { command: argv, timeout_sec: options.timeoutSeconds ?? 60, wait: false };
    if (options.env !== undefined) body.env = options.env;
    if (options.notifyAfterSeconds !== undefined) body.notify_after_sec = options.notifyAfterSeconds;
    if (options.workdir !== undefined) body.workdir = options.workdir;
    if (options.stdin !== undefined) body.stdin = toBase64(options.stdin);
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/exec`, json: body, ...opts(options) });
    const runId = String(raw.run_id ?? raw.id ?? '');
    if (!runId) throw new SandscaleError(502, 'no_run_id', 'the server started the command without naming its run');
    return new CommandHandle(this, id, runId, this.t.regionOf(options.region));
  }

  /** Reads one run (its status and, once ended, its exit code). */
  async getRun(runId: string, options: CallOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/runs/${enc(runId)}`, ...opts(options) });
  }

  /** The commands run in a sandbox, newest first. */
  async listCommands(id: string, options: CallOptions = {}): Promise<CommandInfo[]> {
    const raw = await this.t.request<{ data?: Raw[] }>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/runs`, ...opts(options) });
    return (raw.data ?? []).map((r) => ({
      runId: String(r.id ?? ''),
      status: String(r.status ?? ''),
      command: Array.isArray(r.command) ? r.command.map(String) : [],
      exitCode: typeof r.exit_code === 'number' ? r.exit_code : undefined,
      startedAt: date(r.started_at),
      finishedAt: date(r.finished_at),
    }));
  }

  /** Stops a run. False when it had already ended (409 `already_finished`), so a retry is safe. */
  async cancelRun(runId: string, options: CallOptions = {}): Promise<boolean> {
    try {
      await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/runs/${enc(runId)}`, ...opts(options) });
      return true;
    } catch (e) {
      if (e instanceof SandscaleError && e.code === 'already_finished') return false;
      throw e;
    }
  }

  /** The forks made from a sandbox, newest first, each with its children. */
  async listForks(id: string, options: CallOptions & { limit?: number; cursor?: string } = {}): Promise<ForkPage> {
    const raw = await this.t.request<{ data?: Raw[]; next_cursor?: string | null; has_more?: boolean }>({
      method: 'GET',
      path: `/api/v1/sandbox/instances/${enc(id)}/forks`,
      query: { limit: options.limit, cursor: options.cursor },
      ...opts(options),
    });
    const region = this.t.regionOf(options.region);
    return { data: (raw.data ?? []).map((f) => toFork(f, region)), nextCursor: raw.next_cursor ?? undefined, hasMore: raw.has_more === true };
  }

  /**
   * A URL on the preview domain for `port`: exposes the port to you (or reuses your exposure) and
   * shares it, `team` visibility unless asked otherwise.
   */
  async previewUrl(id: string, port: number, options: CallOptions & Partial<CreatePreviewLinkOptions> = {}): Promise<string> {
    await this.exposePort(id, port, { region: options.region, signal: options.signal });
    const link = await this.createPreviewLink(id, port, { ...options, visibility: options.visibility ?? 'team' });
    return link.url;
  }

  /** Starts a sandbox. Limits, entitlement and policy are decided by the server. */
  async create(options: CreateSandboxOptions = {}): Promise<Sandbox> {
    const body: Raw = {};
    const set = (key: string, value: unknown) => {
      if (value !== undefined) body[key] = value;
    };
    set('template_id', options.template);
    set('snapshot_id', options.snapshotId);
    set('repo', options.repo);
    set('ref', options.ref);
    if (options.caches) body.caches = true;
    set('cpu_count', options.cpuCount);
    set('mem_mb', options.memoryMb);
    set('disk_mb', options.diskMb);
    set('ttl_seconds', options.timeoutSeconds);
    set('network', options.network);
    set('image', options.image);
    set('runtime', options.runtime);
    set('environment_id', options.environmentId);
    set('env', options.env);
    set('vault_env', options.vaultEnv);
    set('command', options.command);
    set('name', options.name);
    set('labels', options.labels);
    set('metadata', options.metadata);
    set('queue', options.queue);
    set('priority', options.priority);
    set('private_network', options.privateNetwork);
    set('services', options.services);
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: '/api/v1/sandbox/instances',
      json: body,
      idempotencyKey: options.idempotencyKey ?? callKey('create'),
      ...opts(options),
    });
    if (raw.queued && typeof raw.queued === 'object') {
      return { id: '', status: 'queued', queued: toQueuedStart(raw.queued as Raw), raw, region: this.t.regionOf(options.region) };
    }
    const box = toSandbox(raw, this.t.regionOf(options.region));
    if (box.status === 'restoring' && options.wait !== false) {
      return this.waitRestored(box.id, options);
    }
    return box;
  }

  /**
   * Waits until a box started from a snapshot has its /workspace restored (status `running`). A
   * box the server ended because its restore failed throws with its end reason.
   */
  async waitRestored(id: string, options: CallOptions & { waitTimeoutSeconds?: number } = {}): Promise<Sandbox> {
    const deadline = Date.now() + (options.waitTimeoutSeconds ?? LONG_WAIT_DEFAULT_SECONDS) * 1000;
    for (let attempt = 0; ; attempt++) {
      const box = await this.get(id, options);
      if (box.status !== 'restoring') {
        if (box.status === 'running') return box;
        throw new SandscaleError(0, box.endReason === END_RESTORE_FAILED ? 'snapshot_restore_failed' : 'sandbox_ended',
          `sandbox ${id} ended while its /workspace was restored from a snapshot: ${box.endSummary ?? box.statusReason ?? box.status}`);
      }
      if (Date.now() >= deadline || options.signal?.aborted) {
        throw new SandscaleError(0, 'timeout', `sandbox ${id} is still restoring /workspace from snapshot ${box.restore?.snapshotId ?? ''}; read it again later`);
      }
      await this.t.sleep(Math.min(2000, 500 * 2 ** attempt));
    }
  }

  /**
   * Starts `count` (1 to 64) sandboxes from one snapshot in one call. Each box is admitted like a
   * single start from the snapshot; nothing waits in the queue, so a box the plan's concurrent
   * boxes, the region's capacity or any other check refuses is listed `failed` with its code:
   * start the rest with another batch once boxes have ended. A whole batch is refused with an
   * error: `snapshot_not_found`, `snapshot_not_ready`, `start_not_queueable`, `invalid_request`,
   * `kill_switch_engaged`, `snapshot_restore_failed`, `snapshot_batches_busy` (with
   * `retryAfterMs`), `queue_full`, `queue_unavailable` or `not_sandscale`. Never retried: it starts
   * sandboxes.
   */
  async createMany(options: CreateManyOptions): Promise<SnapshotBatch> {
    if (!options.snapshotId && !options.template) {
      throw new SandscaleError(0, 'invalid_request', 'createMany starts sandboxes from a snapshot: set snapshotId, or template to a template made from a snapshot');
    }
    const body: Raw = { count: options.count };
    const set = (key: string, value: unknown) => {
      if (value !== undefined) body[key] = value;
    };
    set('snapshot_id', options.snapshotId);
    set('template_id', options.template);
    set('cpu_count', options.cpuCount);
    set('mem_mb', options.memoryMb);
    set('disk_mb', options.diskMb);
    set('ttl_seconds', options.timeoutSeconds);
    set('network', options.network);
    set('image', options.image);
    set('command', options.command);
    set('name', options.name);
    set('labels', options.labels);
    set('metadata', options.metadata);
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: '/api/v1/sandbox/batches',
      json: body,
      // The server answers within about 20 seconds and bounds the whole batch to 4 minutes.
      timeoutMs: SNAPSHOT_BATCH_TIMEOUT_MS,
      // The batch runs once however often the call is sent (a retry after a timeout included).
      idempotencyKey: options.idempotencyKey ?? callKey('batch'),
      ...opts(options),
    });
    let batch = toSnapshotBatch(raw, this.t.regionOf(options.region));
    if (batch.complete || options.wait === false) return batch;
    // Still starting its boxes: read the batch until no start is dispatching.
    const deadline = Date.now() + (options.waitTimeoutSeconds ?? LONG_WAIT_DEFAULT_SECONDS) * 1000;
    for (let attempt = 0; !batch.complete; attempt++) {
      if (Date.now() >= deadline || options.signal?.aborted) {
        throw new SandscaleError(0, 'timeout', `batch ${batch.batchId} is still starting ${batch.starting} sandboxes; read it with sandboxes.batch`);
      }
      await this.t.sleep(Math.min(2000, 500 * 2 ** attempt));
      const read = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/batches/${enc(batch.batchId)}`, ...opts(options) });
      batch = toSnapshotBatch({ ...read, snapshot_id: raw.snapshot_id, complete: undefined, started: undefined, failed: undefined }, batch.region);
    }
    return batch;
  }

  async get(id: string, options: CallOptions = {}): Promise<Sandbox> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}`, ...opts(options) });
    return toSandbox(raw, this.t.regionOf(options.region));
  }

  /** Lists sandboxes: of one region when one is named, else of every live region. */
  async list(options: ListSandboxesOptions = {}): Promise<ListResult<Sandbox>> {
    return listAcrossRegions(this.t, options.region, async (region) => {
      const raw = await this.t.request<{ data?: Raw[]; next_cursor?: string | null; has_more?: boolean }>({
        method: 'GET',
        path: '/api/v1/sandbox/instances',
        query: {
          status: options.status,
          project_id: options.projectId,
          template: options.template,
          started_after: options.startedAfter?.toISOString().replace(/\.\d{3}Z$/, 'Z'),
          ...Object.fromEntries(Object.entries(options.labels ?? {}).map(([k, v]) => [`label.${k}`, v])),
          ...Object.fromEntries(Object.entries(options.metadata ?? {}).map(([k, v]) => [`metadata.${k}`, v])),
          limit: options.limit,
          cursor: options.cursor,
        },
        region,
        signal: options.signal,
      });
      return {
        data: (raw.data ?? []).map((s) => toSandbox(s, region)),
        page: { region, nextCursor: raw.next_cursor ?? undefined, hasMore: raw.has_more ?? false },
      };
    });
  }

  /**
   * Your own commands (one per exec) per UTC day for the last `days` days ending today, in one
   * region. Other people's commands are never counted.
   */
  async activity(options: SandboxActivityOptions = {}): Promise<SandboxActivity> {
    const raw = await this.t.request<Raw>({
      method: 'GET',
      path: '/api/v1/sandbox/activity',
      query: { days: options.days },
      ...opts(options),
    });
    const days = Array.isArray(raw.days) ? raw.days : [];
    return {
      from: String(raw.from ?? ''),
      to: String(raw.to ?? ''),
      total: Number(raw.total ?? 0),
      days: days.map((d) => {
        const day = (d ?? {}) as Raw;
        return { date: String(day.date ?? ''), count: Number(day.count ?? 0) };
      }),
      region: this.t.regionOf(options.region),
    };
  }

  /**
   * What you did on compute (sandbox commands and starts, batch runs, workspace sessions and
   * commands, workstation sessions, build host leases and jobs, agent runs) per UTC day, with the
   * vCPU-hours each day used, in one region. `scope: 'organization'` counts everyone in the
   * organization (no person is named) and is for Owners and Administrators: a Member gets a
   * `PermissionDeniedError` with code `forbidden`; a credential that acts for no person gets
   * `person_required`.
   */
  async computeActivity(options: ComputeActivityOptions = {}): Promise<ComputeActivity> {
    const raw = await this.t.request<Raw>({
      method: 'GET',
      path: '/api/v1/sandbox/compute-activity',
      query: { days: options.days, scope: options.scope },
      ...opts(options),
    });
    const list = (v: unknown): Raw[] => (Array.isArray(v) ? (v as Raw[]) : []);
    const scopeOf = (v: unknown): ComputeActivityScope => (v === 'organization' ? 'organization' : 'me');
    return {
      from: String(raw.from ?? ''),
      to: String(raw.to ?? ''),
      scope: scopeOf(raw.scope),
      scopes: list(raw.scopes).map(scopeOf),
      kinds: list(raw.kinds).map((k) => ({ kind: String(k.kind ?? ''), group: String(k.group ?? ''), label: String(k.label ?? '') })),
      groups: list(raw.groups).map((g): ComputeActivityGroup => {
        const b = g.busiest as Raw | undefined | null;
        return {
          id: String(g.id ?? '') as ComputeActivityGroup['id'],
          label: String(g.label ?? ''),
          total: Number(g.total ?? 0),
          vcpuHours: Number(g.vcpu_hours ?? 0),
          headline: String(g.headline ?? ''),
          busiest: b ? { date: String(b.date ?? ''), count: Number(b.count ?? 0), text: String(b.text ?? '') } : undefined,
          days: list(g.days).map((d) => ({
            date: String(d.date ?? ''),
            count: Number(d.count ?? 0),
            kinds: Object.fromEntries(Object.entries((d.kinds ?? {}) as Raw).map(([k, n]) => [k, Number(n)])),
            vcpuHours: Number(d.vcpu_hours ?? 0),
            summary: String(d.summary ?? ''),
          })),
        };
      }),
      region: this.t.regionOf(options.region),
    };
  }

  /** What the sandbox's network reaches now, the hosts added to it and by whom, and how to add more. */
  async network(id: string, options: CallOptions = {}): Promise<SandboxNetwork> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/network`, ...opts(options) });
    return toSandboxNetwork(raw, this.t.regionOf(options.region));
  }

  /**
   * Adds public hosts to this sandbox's allowlist and puts them in force at once, with no list and
   * no approval. Only a sandbox started with network allowlist takes added hosts (its network mode
   * never changes), and an agent or API key adds them only to its own person's sandboxes. At most
   * 16 hosts per call and 32 per sandbox; addresses, ports, internal and reserved names are refused.
   */
  async addHosts(id: string, hosts: string[], options: CallOptions = {}): Promise<AddHostsResult> {
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/network/hosts`,
      json: { hosts },
      ...opts(options),
    });
    const region = this.t.regionOf(options.region);
    return {
      added: strings(raw.added),
      alreadyInForce: strings(raw.already_in_force),
      refused: (Array.isArray(raw.refused) ? raw.refused : []).map((r) => {
        const x = (r ?? {}) as Raw;
        return { host: String(x.host ?? ''), code: String(x.code ?? ''), reason: String(x.reason ?? '') };
      }),
      applied: raw.applied !== false,
      notices: toNotices(raw.notices),
      network: raw.network ? toSandboxNetwork(raw.network as Raw, region) : undefined,
      region,
    };
  }

  /** Takes a host added to this sandbox away (the organization's own hosts are not removed here). */
  async removeHost(id: string, host: string, options: CallOptions = {}): Promise<void> {
    await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/instances/${enc(id)}/network/hosts/${enc(host)}`, ...opts(options) });
  }

  /** Stops the sandbox and releases it. */
  async stop(id: string, options: CallOptions = {}): Promise<void> {
    await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/instances/${enc(id)}`, ...opts(options) });
  }

  /** Pauses a microVM sandbox (409 pause_unsupported for a container sandbox). */
  async pause(id: string, options: CallOptions = {}): Promise<{ id: string; status: string }> {
    return this.t.request({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/pause`, ...opts(options) });
  }

  async resume(id: string, options: CallOptions = {}): Promise<{ id: string; status: string }> {
    return this.t.request({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/resume`, ...opts(options) });
  }

  /**
   * Keeps the sandbox from hibernating between tool calls for `ttlSeconds` (0 clears it; at most
   * 86400), with a reason people can read back. A sandbox that is idle between two calls is
   * hibernated (its memory is compressed in RAM) and woken by the next call; use this for a box
   * that must stay awake, such as one that waits on a slow external reply.
   */
  async keepAwake(
    id: string,
    ttlSeconds: number,
    options: CallOptions & { reason?: string } = {},
  ): Promise<{ id: string; keep_awake: boolean; until?: string; reason?: string; ttl_seconds: number }> {
    // Setting a keep-awake time is idempotent, so a 503 `sandbox_waking` (the sandbox is resuming)
    // is retried a few times after the server's Retry-After before it is raised.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.t.request({
          method: 'POST',
          path: `/api/v1/sandbox/instances/${enc(id)}/keep-awake`,
          json: { ttl_seconds: ttlSeconds, reason: options.reason },
          ...opts(options),
        });
      } catch (e) {
        if (!(e instanceof SandboxWakingError) || attempt >= WAKING_RETRIES || options.signal?.aborted) throw e;
        await this.t.sleep(e.retryAfterMs > 0 ? Math.min(e.retryAfterMs, WAKING_MAX_WAIT_MS) : 500 * 2 ** attempt);
      }
    }
  }

  /**
   * Grows a running sandbox's disk to `diskMb` MiB in place: no restart, its files and processes
   * stay. The disk only grows, within the plan's and the policy's max_disk_mb; the part above the
   * plan's included disk drains the plan's hours from now (`extra_disk_mb`).
   */
  async growDisk(
    id: string,
    diskMb: number,
    options: CallOptions = {},
  ): Promise<{ id: string; disk_mb: number; previous_disk_mb: number; extra_disk_mb: number; file_system_bytes?: number }> {
    return this.t.request({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/disk`,
      json: { disk_mb: diskMb },
      ...opts(options),
    });
  }

  /**
   * Optional hint that a call to the sandbox is about to start (for example once a model has
   * answered and before the tool call runs): a hibernated sandbox starts waking early. It is
   * fire-and-forget: it never throws (a `SandboxWakingError` included: the wake is already under
   * way), never waits for the wake, and skipping it changes nothing but the latency of the next call.
   */
  prepare(id: string, options: CallOptions = {}): void {
    void this.t
      .request({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/prepare`, ...opts(options) })
      .catch(() => undefined);
  }

  /** Snapshots the sandbox's /workspace. Start a new sandbox from it with `create({snapshotId})`. */
  async snapshot(
    id: string,
    options: CallOptions & { label?: string; idempotencyKey?: string; wait?: boolean; waitTimeoutSeconds?: number } = {},
  ): Promise<Snapshot> {
    const json = options.label !== undefined ? { label: options.label } : undefined;
    // One snapshot however often the call is sent: a retry after a timeout never takes another.
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/snapshot`,
      json,
      idempotencyKey: options.idempotencyKey ?? callKey('snapshot'),
      ...opts(options),
    });
    let snap = toSnapshot(raw, this.t.regionOf(options.region));
    if (snap.status !== 'creating' || options.wait === false) return snap;
    // Still being taken (202): read it until it is ready or failed.
    const deadline = Date.now() + (options.waitTimeoutSeconds ?? LONG_WAIT_DEFAULT_SECONDS) * 1000;
    for (let attempt = 0; snap.status === 'creating'; attempt++) {
      if (Date.now() >= deadline || options.signal?.aborted) {
        throw new SandscaleError(0, 'timeout', `snapshot ${snap.id} is still being taken; read it again later`);
      }
      await this.t.sleep(Math.min(2000, 500 * 2 ** attempt));
      const read = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/snapshots/${enc(snap.id)}`, signal: options.signal, approvalId: options.approvalId });
      snap = toSnapshot(read, snap.region);
    }
    if (snap.status === 'failed') {
      throw new SandscaleError(0, 'snapshot_failed', `snapshot ${snap.id} failed: ${snap.failure ?? 'no reason given'}`);
    }
    return snap;
  }

  /**
   * Forks a running microVM sandbox into `count` sandboxes from one memory snapshot, each with a
   * copy-on-write copy of its disk (best-of-N, evaluations, rollouts). Every child is a sandbox of
   * its own: use its id with `run`, `readFile`, `stop`. Children that did not start are listed
   * with their error; the call fails only when none started.
   */
  async fork(id: string, options: ForkOptions & CallOptions): Promise<Fork> {
    const json: Raw = { count: options.count };
    if (options.timeoutSeconds !== undefined) json.ttl_seconds = options.timeoutSeconds;
    if (options.vaultEnv?.length) json.vault_env = options.vaultEnv;
    if (options.forUser) {
      json.for_user = options.forUser;
      json.copy_acknowledged = options.copyAcknowledged === true;
    }
    if (options.privateNetwork !== undefined) json.private_network = options.privateNetwork;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/fork`, json, ...opts(options) });
    return toFork(raw, this.t.regionOf(options.region));
  }

  /**
   * Joins a running sandbox to its private network (yours, or the project's when the setting says
   * so). It then reaches what the other members offer by name. The server decides: the setting, the
   * plan, your Run code permission on the box, the same worker and the kill switches.
   */
  async joinPrivateNetwork(id: string, options: CallOptions = {}): Promise<PrivateNetworkMembership> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/private-network`, ...opts(options) });
    return toMembership(raw, this.t.regionOf(options.region));
  }

  /** Takes a sandbox out of its private network; its links close. */
  async leavePrivateNetwork(id: string, options: CallOptions = {}): Promise<PrivateNetworkMembership> {
    const raw = await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/sandbox/instances/${enc(id)}/private-network`, ...opts(options) });
    return toMembership(raw, this.t.regionOf(options.region));
  }

  /** What a sandbox offers on its private network and the services of other members it reaches. */
  async services(id: string, options: CallOptions = {}): Promise<PrivateServices> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/services`, ...opts(options) });
    return toServices(raw, this.t.regionOf(options.region));
  }

  /** Replaces what a sandbox offers (at most 16 services); an empty list offers nothing. */
  async setServices(id: string, services: PrivateService[], options: CallOptions = {}): Promise<PrivateServices> {
    const raw = await this.t.request<Raw>({
      method: 'PUT',
      path: `/api/v1/sandbox/instances/${enc(id)}/services`,
      json: { services: services.map((x) => ({ name: x.name, port: x.port })) },
      ...opts(options),
    });
    return toServices(raw, this.t.regionOf(options.region));
  }

  /** Reads a fork and its children. */
  async getFork(forkId: string, options: CallOptions = {}): Promise<Fork> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/forks/${enc(forkId)}`, ...opts(options) });
    return toFork(raw, this.t.regionOf(options.region));
  }

  /** The snapshots of one sandbox. */
  async listSnapshots(id: string, options: CallOptions = {}): Promise<Snapshot[]> {
    // The server answers {"snapshots": [...]}.
    const raw = await this.t.request<{ snapshots?: Raw[] }>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/snapshots`, ...opts(options) });
    return (raw.snapshots ?? []).map((s) => toSnapshot(s, this.t.regionOf(options.region)));
  }

  /**
   * Runs a command and returns its exit code and output. With `onStdout` or `onStderr` the
   * command is started without waiting (`wait: false`): the server answers with its run id at
   * once and the output is delivered live from that run's log stream, the exit code from the
   * stream's end. A server that answers with the finished result instead (a server before
   * `wait`, or a sandbox without live output) gets the callbacks the final output once
   * (`streamed: false`).
   */
  /**
   * Sends one exec. A box still restoring its /workspace from a snapshot (409 sandbox_restoring:
   * nothing ran) is asked again after the server's retry_after, for at most 10 minutes.
   */
  private async execRestored(id: string, body: Raw, timeoutSeconds: number, options: RunOptions): Promise<Raw> {
    const deadline = Date.now() + RESTORING_RETRY_MS;
    for (;;) {
      try {
        return await this.t.request<Raw>({
          method: 'POST',
          path: `/api/v1/sandbox/instances/${enc(id)}/exec`,
          json: body,
          timeoutMs: (timeoutSeconds + EXEC_MARGIN_SECONDS) * 1000,
          ...opts(options),
        });
      } catch (e) {
        if (!(e instanceof SandscaleError) || e.code !== SANDBOX_RESTORING || Date.now() >= deadline || options.signal?.aborted) throw e;
        const after = 'retryAfterMs' in e && (e.retryAfterMs as number) > 0 ? (e.retryAfterMs as number) : 5000;
        await this.t.sleep(Math.min(after, 30_000));
      }
    }
  }

  async run(id: string, command: string[] | string, options: RunOptions = {}): Promise<RunResult> {
    const argv = typeof command === 'string' ? shellCommand(command) : command;
    const timeoutSeconds = options.timeoutSeconds ?? 60;
    const body: Raw = { command: argv, timeout_sec: timeoutSeconds };
    if (options.env !== undefined) body.env = options.env;
    if (options.notifyAfterSeconds !== undefined) body.notify_after_sec = options.notifyAfterSeconds;
    if (options.workdir !== undefined) body.workdir = options.workdir;
    if (options.stdin !== undefined) body.stdin = toBase64(options.stdin);
    const live = options.onStdout !== undefined || options.onStderr !== undefined;
    if (live) body.wait = false;
    const raw = await this.execRestored(id, body, timeoutSeconds, options);
    if (!live || 'exit_code' in raw) {
      const result = toRunResult(raw, String(raw.stdout ?? ''), String(raw.stderr ?? ''), false);
      if (live) {
        if (result.stdout) options.onStdout?.(result.stdout);
        if (result.stderr) options.onStderr?.(result.stderr);
      }
      return result;
    }
    // 202: the run is queued; its output and end come from its log stream.
    const runId = String(raw.run_id ?? '');
    const out = { stdout: '', stderr: '' };
    let end: RunEnd | undefined;
    const clock = new LiveOutput();
    for await (const chunk of this.logs(id, runId, { ...opts(options), onDone: (d) => { end = d; clock.ended(); } })) {
      out[chunk.stream] += chunk.data;
      clock.arrived(chunk.data);
      clock.call(chunk.stream === 'stderr' ? options.onStderr : options.onStdout, chunk.data);
    }
    clock.ended();
    let final: Raw = end?.raw ?? {};
    if (end?.exitCode === undefined) {
      // A server whose stream end carries no result: read the run.
      final = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/runs/${enc(runId)}`, ...opts(options) });
    }
    return toRunResult({ ...final, run_id: runId }, out.stdout, out.stderr, clock.streamed);
  }

  /**
   * Runs several commands at once in one sandbox (test shards) and waits for all of them: every
   * exit code and output, in order. At most the box's parallelism run at once (2 per vCPU, at
   * most 16; `maxParallel` lowers it). Each command is checked, recorded and audited as `run`'s.
   * With `wait: false` the answer comes as soon as every command is recorded: read it with `batch()`.
   */
  async runBatch(id: string, commands: Array<BatchCommand | string[] | string>, options: RunBatchOptions = {}): Promise<BatchResult> {
    const timeoutSeconds = options.timeoutSeconds ?? 60;
    const body: Raw = {
      commands: commands.map((c) => {
        const cmd: BatchCommand = typeof c === 'string' || Array.isArray(c) ? { command: c } : c;
        const out: Raw = { command: typeof cmd.command === 'string' ? shellCommand(cmd.command) : cmd.command };
        if (cmd.name !== undefined) out.name = cmd.name;
        if (cmd.env !== undefined) out.env = cmd.env;
        if (cmd.workdir !== undefined) out.workdir = cmd.workdir;
        if (cmd.timeoutSeconds !== undefined) out.timeout_sec = cmd.timeoutSeconds;
        if (cmd.stdin !== undefined) out.stdin = toBase64(cmd.stdin);
        return out;
      }),
      timeout_sec: timeoutSeconds,
    };
    if (options.env !== undefined) body.env = options.env;
    if (options.workdir !== undefined) body.workdir = options.workdir;
    if (options.maxParallel !== undefined) body.max_parallel = options.maxParallel;
    if (options.failFast !== undefined) body.fail_fast = options.failFast;
    if (options.tailBytes !== undefined) body.tail_bytes = options.tailBytes;
    if (options.wait !== undefined) body.wait = options.wait;
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/exec/batch`,
      json: body,
      timeoutMs: (BATCH_MAX_SECONDS + EXEC_MARGIN_SECONDS) * 1000,
      ...opts(options),
    });
    return toBatchResult(raw);
  }

  /** Reads a batch `runBatch` started: every command as it stands, the ended ones with their output. */
  async batch(id: string, batchId: string, options: BatchReadOptions = {}): Promise<BatchResult> {
    const raw = await this.t.request<Raw>({
      method: 'GET',
      path: `/api/v1/sandbox/instances/${enc(id)}/exec/batch/${enc(batchId)}`,
      query: { wait: options.waitSeconds, tail_bytes: options.tailBytes },
      timeoutMs: ((options.waitSeconds ?? 0) + EXEC_MARGIN_SECONDS) * 1000,
      ...opts(options),
    });
    return toBatchResult(raw);
  }

  /**
   * Reads the output of a run started without waiting (`wait: false`, the run id an exec
   * answered 202 with), once it ended. `finished` false: still running, read again later;
   * `outputAvailable` false with `reason` `not_kept`: no output is kept (a waited run's went to
   * its caller, or the retention in `outputExpiresAt` passed).
   *
   * With `view`, part of the output comes back in `view` instead of both streams, each line with
   * its number (the last or first lines, a range, a search or the lines that look like errors);
   * a view also reads a run that is still running (its output so far, `view.partial`).
   */
  async runOutput(runId: string, options: CallOptions & { view?: OutputViewRequest } = {}): Promise<RunOutput> {
    const raw = await this.t.request<Raw>({
      method: 'GET',
      path: `/api/v1/sandbox/runs/${enc(runId)}/output`,
      query: options.view ? viewQuery(options.view) : undefined,
      ...opts(options),
    });
    return toRunOutput(raw);
  }

  /** Streams a run's output (Server-Sent Events), resuming after a dropped connection. */
  async *logs(
    id: string,
    runId: string,
    options: CallOptions & { fromChunk?: number; onDone?: (end: RunEnd) => void } = {},
  ): AsyncGenerator<OutputChunk> {
    let next = options.fromChunk;
    let reconnects = 0;
    for (;;) {
      const response = await this.t.request<Response>({
        method: 'GET',
        path: `/api/v1/sandbox/instances/${enc(id)}/logs`,
        query: { run_id: runId, from_chunk: next },
        accept: 'text/event-stream',
        raw: true,
        timeoutMs: 24 * 3600 * 1000,
        region: options.region,
        signal: options.signal,
      });
      let done = false;
      try {
        for await (const event of readEvents(response)) {
          const data = parseJSON(event.data);
          if (event.event === 'done') {
            done = true;
            options.onDone?.(toRunEnd(runId, data ?? {}));
            break;
          }
          if (event.event === 'error') {
            // The server withheld the rest (its DLP scan failed): never a silently cut output.
            throw new ServerError(503, String(data?.code ?? 'stream_error'), String(data?.message ?? 'the output stream ended with an error'));
          }
          if (event.event === 'chunk' && data && typeof data.data === 'string') {
            const chunkIndex = Number(data.chunk_index ?? 0);
            next = chunkIndex + 1;
            yield { stream: data.stream === 'stderr' ? 'stderr' : 'stdout', data: data.data, chunkIndex };
          }
        }
      } catch (e) {
        if (e instanceof SandscaleError || options.signal?.aborted || reconnects >= 3) throw e;
      }
      if (done || options.signal?.aborted) return;
      reconnects++;
    }
  }

  /** Writes a file into the sandbox (at most what the server accepts per request). */
  async writeFile(id: string, path: string, data: Uint8Array | string, options: CallOptions & { mode?: string } = {}): Promise<void> {
    const json: Raw = { path, content: toBase64(data) };
    if (options.mode) json.mode = options.mode;
    await this.t.request({ method: 'PUT', path: `/api/v1/sandbox/instances/${enc(id)}/files`, json, ...opts(options) });
  }

  /** Reads a file from the sandbox. */
  async readFile(id: string, path: string, options: CallOptions = {}): Promise<Uint8Array> {
    const raw = await this.files(id, path, options);
    if (raw.type !== 'file') throw new SandscaleError(400, 'not_a_file', `${path} is not a regular file`);
    return fromBase64(String(raw.content ?? ''));
  }

  /** Reads a UTF-8 text file from the sandbox as a string (a file that is not valid UTF-8 throws). */
  async readText(id: string, path: string, options: CallOptions = {}): Promise<string> {
    return new TextDecoder('utf-8', { fatal: true }).decode(await this.readFile(id, path, options));
  }

  /**
   * Starts a shell line in the background and returns at once with its `processId`. Read its
   * output with `processLogs`, stop it with `killProcess`, wait for a port with `waitForPort`. The
   * process, its log and its exit code live in the sandbox and go with it.
   */
  async startProcess(
    id: string,
    command: string,
    options: CallOptions & { workdir?: string; env?: Record<string, string> } = {},
  ): Promise<{ processId: string; pid: number }> {
    const processId = `p${randomHex(4)}`;
    const out = await this.shell(id, PROCESS_START_SCRIPT, [processId, options.workdir ?? '', command], options, options.env);
    return { processId, pid: Number.parseInt(out.trim(), 10) || 0 };
  }

  /** The background processes of the sandbox with their state (`running`, `exited` with `exitCode`, or `lost`). */
  async listProcesses(id: string, options: CallOptions = {}): Promise<ProcessInfo[]> {
    const out = await this.shell(id, PROCESS_LIST_SCRIPT, [], options);
    const procs: ProcessInfo[] = [];
    let now = 0;
    for (const line of out.split('\n')) {
      if (line.startsWith('now ')) {
        now = Number.parseInt(line.slice(4), 10) || 0;
        continue;
      }
      const f = line.split('\t');
      if (f.length < 5) continue;
      const info: ProcessInfo = { processId: f[0]!, state: f[1] as ProcessInfo['state'], command: f[4]!.trim() };
      if (f[2] !== '') info.exitCode = Number.parseInt(f[2]!, 10);
      if (f[3] !== '') info.pid = Number.parseInt(f[3]!, 10);
      if (f.length >= 9) {
        const started = Number.parseInt(f[5]!, 10) || 0;
        const ended = Number.parseInt(f[6]!, 10) || 0;
        if (started > 0) {
          info.startedAt = started;
          if (ended > 0) info.endedAt = ended;
          const end = ended || (info.state === 'running' ? now : 0);
          if (end >= started && end > 0) info.durationSeconds = end - started;
        }
        const last = f.slice(8).join(' ').trim();
        if (last !== '') info.lastLine = last;
      }
      procs.push(info);
    }
    procs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return procs;
  }

  /**
   * Reads a process's output. With `offset` it reads from that byte and `nextOffset` is where to
   * continue; without it, the last `tailBytes` (default 8192, at most 65536).
   */
  async processLogs(
    id: string,
    processId: string,
    options: CallOptions & { offset?: number; tailBytes?: number } = {},
  ): Promise<ProcessLogs> {
    const limit = Math.min(Math.max(options.tailBytes ?? 8192, 1), 65536);
    const offset = options.offset ?? -1;
    const out = await this.shell(id, PROCESS_LOGS_SCRIPT, [processId, String(offset), String(limit)], options);
    const first = out.indexOf('\n');
    const second = out.indexOf('\n', first + 1);
    const size = Number.parseInt(out.slice(0, first), 10) || 0;
    let state = out.slice(first + 1, second).trim();
    let exitCode: number | undefined;
    if (state.startsWith('exited ')) {
      exitCode = Number.parseInt(state.slice('exited '.length), 10);
      state = 'exited';
    }
    const text = out.slice(second + 1);
    const result: ProcessLogs = {
      processId,
      state: state as ProcessLogs['state'],
      text,
      nextOffset: offset < 0 ? size : offset + text.length,
      logBytes: size,
    };
    if (exitCode !== undefined) result.exitCode = exitCode;
    return result;
  }

  /** Stops a background process (SIGTERM, or SIGKILL with `force`). Returns false when it was not running. */
  async killProcess(id: string, processId: string, options: CallOptions & { force?: boolean } = {}): Promise<boolean> {
    const out = await this.shell(id, PROCESS_KILL_SCRIPT, [processId, options.force ? 'KILL' : 'TERM'], options);
    return out.trim() === 'signalled';
  }

  /** Waits until a TCP port listens in the sandbox (default 30 s, at most 120). Returns whether it did. */
  async waitForPort(id: string, port: number, options: CallOptions & { timeoutSeconds?: number } = {}): Promise<boolean> {
    const wait = Math.min(Math.max(options.timeoutSeconds ?? 30, 1), 120);
    const result = await this.run(id, ['sh', '-c', PROCESS_WAIT_PORT_SCRIPT, 'sh', String(port), String(wait)], {
      timeoutSeconds: wait + 15,
      ...opts(options),
    });
    return result.exitCode === 0 && result.stdout.trim() === 'ready';
  }

  /**
   * A finished run's output read as test results: `go test -json`
   * prints its report. The counts and every failed test with its file, line and message.
   */
  async runTestResults(runId: string, options: CallOptions & { format?: TestReportFormat } = {}): Promise<TestResults> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/runs/${enc(runId)}/test-results`, query: { format: options.format }, ...opts(options) });
    return toTestResults(raw);
  }

  /** A report file the sandbox wrote (JUnit XML, pytest or Jest/Vitest JSON, go test -json) read as test results. */
  async testResults(id: string, path: string, options: CallOptions & { format?: TestReportFormat } = {}): Promise<TestResults> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/test-results`, query: { path, format: options.format }, ...opts(options) });
    return toTestResults(raw);
  }

  /**
   * Lets the sandbox reach a repository through the organization's SCM connection:
   * the answer's `cloneUrl` works inside the sandbox, with no token in
   * it, and `gitConfig` points the repository's usual URL at it.
   */
  async gitGrant(id: string, repository: string, options: CallOptions & { connectionId?: string } = {}): Promise<SandboxGitGrant> {
    const json: Raw = { repository };
    if (options.connectionId !== undefined) json.connection_id = options.connectionId;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/git/repositories`, json, ...opts(options) });
    return toGitGrant(raw);
  }

  /**
   * Clones a repository into the sandbox through a source connection:
   * grants it, points git's usual URL at the grant (`git config --global ... insteadOf`) and runs
   * `git clone`. No token enters the sandbox. The clone's exit code and error output are returned;
   * 0 is success.
   */
  async gitClone(
    id: string,
    repository: string,
    options: CallOptions & { connectionId?: string; dir?: string } = {},
  ): Promise<{ grant: SandboxGitGrant; exitCode: number; stderr: string }> {
    const grant = await this.gitGrant(id, repository, options);
    for (const line of grant.gitConfig) {
      const at = line.lastIndexOf('.insteadOf=');
      if (at < 0) continue;
      await this.run(id, ['git', 'config', '--global', '--add', line.slice(0, at + '.insteadOf'.length), line.slice(at + '.insteadOf='.length)]);
    }
    const dir = options.dir ?? repository.split('/').pop() ?? 'repo';
    const res = await this.run(id, ['git', 'clone', grant.cloneUrl, dir], { timeoutSeconds: 600 });
    return { grant, exitCode: res.exitCode, stderr: res.stderr };
  }

  /** The sandbox's repository grants. */
  async gitGrants(id: string, options: CallOptions = {}): Promise<SandboxGitGrant[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/git/repositories`, ...opts(options) });
    return Array.isArray(raw.repositories) ? raw.repositories.map((g) => toGitGrant((g ?? {}) as Raw)) : [];
  }

  /** Ends a repository grant. */
  async gitEndGrant(id: string, grantId: string, options: CallOptions = {}): Promise<void> {
    await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/sandbox/instances/${enc(id)}/git/repositories/${enc(grantId)}`, ...opts(options) });
  }

  /**
   * Opens a repository in a new sandbox: starts one, grants it
   * the repository through the source connection that covers it and starts cloning it into `dir`
   * (a pull request's head, a ref or the default branch). Nothing starts when no source connection
   * reaches the repository (404 `repository_not_covered`). Wait for `cloneRunId` before running
   * commands in `dir`.
   */
  async open(
    repository: string,
    options: CallOptions & { ref?: string; pullRequest?: number; template?: string; name?: string } = {},
  ): Promise<OpenedRepository> {
    const json: Raw = { repository };
    if (options.ref !== undefined) json.ref = options.ref;
    if (options.pullRequest !== undefined) json.pull_request = options.pullRequest;
    if (options.template !== undefined) json.template_id = options.template;
    if (options.name !== undefined) json.name = options.name;
    const raw = await this.t.request<Raw>({ method: 'POST', path: '/api/v1/sandbox/open', json, ...opts(options) });
    return {
      sandbox: toSandbox((raw.sandbox ?? {}) as Raw, this.t.regionOf(options.region)),
      repository: String(raw.repository ?? ''),
      platform: raw.platform === 'gitlab' ? 'gitlab' : 'github',
      ref: typeof raw.ref === 'string' && raw.ref !== '' ? raw.ref : undefined,
      pullRequest: typeof raw.pull_request === 'number' && raw.pull_request > 0 ? raw.pull_request : undefined,
      grantId: String(raw.grant_id ?? ''),
      mode: raw.mode === 'read_write' ? 'read_write' : 'read',
      dir: String(raw.dir ?? ''),
      cloneRunId: typeof raw.clone_run_id === 'string' && raw.clone_run_id !== '' ? raw.clone_run_id : undefined,
      cloneError: typeof raw.clone_error === 'string' && raw.clone_error !== '' ? raw.clone_error : undefined,
    };
  }

  /** Opens a pull request from a branch the sandbox pushed, through write mode. */
  async gitPullRequest(id: string, grantId: string, branch: string, title: string, options: CallOptions & { body?: string; base?: string } = {}): Promise<Raw> {
    const json: Raw = { grant_id: grantId, branch, title };
    if (options.body !== undefined) json.body = options.body;
    if (options.base !== undefined) json.base = options.base;
    return this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/git/pull-requests`, json, ...opts(options) });
  }

  /**
   * The organization's source connections: which
   * repositories sandboxes may be granted with `gitGrant`, never a credential. Connecting and
   * changing them is a person's in the console.
   */
  async sources(options: CallOptions = {}): Promise<Source[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandbox/sources', ...opts(options) });
    return Array.isArray(raw.sources) ? raw.sources.map((s) => toSource((s ?? {}) as Raw)) : [];
  }

  /** The repositories sandboxes may be granted through one source connection. */
  async sourceRepositories(sourceId: string, options: CallOptions = {}): Promise<string[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/sources/${enc(sourceId)}/repositories`, ...opts(options) });
    return Array.isArray(raw.repositories) ? raw.repositories.map((r) => String(((r ?? {}) as Raw).repository ?? '')).filter((r) => r !== '') : [];
  }

  /**
   * The repositories one source connection reaches (a GitHub installation's repositories), each
   * marked `listed` when sandboxes may be granted it. Adding one to the list is a person's act in
   * the console; `configureUrl` is where a person changes what the GitHub installation reaches.
   */
  async sourceAvailableRepositories(sourceId: string, options: CallOptions = {}): Promise<AvailableRepositories> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/sources/${enc(sourceId)}/available-repositories`, ...opts(options) });
    return {
      sourceId: String(raw.source_id ?? ''),
      repositories: Array.isArray(raw.repositories)
        ? raw.repositories.map((r) => {
            const x = (r ?? {}) as Raw;
            return {
              repository: String(x.repository ?? ''),
              private: x.private === true,
              defaultBranch: typeof x.default_branch === 'string' && x.default_branch !== '' ? x.default_branch : undefined,
              listed: x.listed === true,
            };
          })
        : [],
      truncated: raw.truncated === true,
      configureUrl: typeof raw.configure_url === 'string' && raw.configure_url !== '' ? raw.configure_url : undefined,
    };
  }

  /**
   * Commits every change in the checkout, pushes it on a branch through the sandbox's git relay (no
   * token in the sandbox) and opens a pull request from it, in one call. The grant's branch prefix
   * is added to `branch` when it is missing.
   */
  async gitPublish(id: string, publish: GitPublishOptions, options: CallOptions = {}): Promise<GitPublishResult> {
    const json: Raw = { branch: publish.branch, title: publish.title };
    if (publish.grantId !== undefined) json.grant_id = publish.grantId;
    if (publish.repository !== undefined) json.repository = publish.repository;
    if (publish.dir !== undefined) json.dir = publish.dir;
    if (publish.message !== undefined) json.message = publish.message;
    if (publish.body !== undefined) json.body = publish.body;
    if (publish.base !== undefined) json.base = publish.base;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/git/publish`, json, ...opts(options) });
    const pr = (raw.pull_request ?? {}) as Raw;
    return {
      grantId: String(raw.grant_id ?? ''),
      repository: String(raw.repository ?? ''),
      branch: String(raw.branch ?? ''),
      commit: String(raw.commit ?? ''),
      committed: raw.committed === true,
      runId: String(raw.run_id ?? ''),
      pullRequest: { number: typeof pr.number === 'number' ? pr.number : 0, url: String(pr.url ?? ''), raw: pr },
    };
  }

  /**
   * The organization's Discord servers connected through the Sandscale Discord app, with the
   * channels people picked for event groups: the only channels `postDiscordMessage` reaches.
   * Connecting, picking channels and disconnecting are a person's in the console
   * (Integrations > Discord).
   */
  async discordConnections(options: CallOptions = {}): Promise<Raw[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandbox/integrations/discord/connections', ...opts(options) });
    return Array.isArray(raw.connections) ? (raw.connections as Raw[]).filter((c) => c !== null && typeof c === 'object') : [];
  }

  /** The text channels of a connected Discord server. */
  async discordChannels(guildId: string, options: CallOptions = {}): Promise<Raw[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/integrations/discord/guilds/${enc(guildId)}/channels`, ...opts(options) });
    return Array.isArray(raw.channels) ? (raw.channels as Raw[]).filter((c) => c !== null && typeof c === 'object') : [];
  }

  /**
   * Posts text (1 to 2000 characters) as the Sandscale bot to a channel a person picked; any other
   * channel is refused with `discord_channel_not_linked`. Mentions never ping.
   */
  async postDiscordMessage(guildId: string, channelId: string, text: string, options: CallOptions = {}): Promise<void> {
    await this.t.request<Raw>({ method: 'POST', path: '/api/v1/sandbox/integrations/discord/messages', json: { guild_id: guildId, channel_id: channelId, text }, ...opts(options) });
  }

  /**
   * The Linear workspaces and Jira sites the organization connected (docs: issue links). Only their
   * issues can be linked. Connecting and disconnecting are a person's in the console.
   */
  async issueTrackers(options: CallOptions = {}): Promise<Raw[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandbox/issue-trackers', ...opts(options) });
    return Array.isArray(raw.connections) ? (raw.connections as Raw[]) : [];
  }

  /**
   * Links a run or sandbox you started, or a pull request URL of a repository on the organization's
   * source connections, to an issue named by its key (ENG-123) or URL. Sandscale comments the link on
   * the issue once (never output); the same pair again answers the existing link.
   */
  async linkIssue(
    issue: string,
    targetKind: 'run' | 'sandbox' | 'pull_request',
    targetId: string,
    options: CallOptions & { provider?: 'linear' | 'jira' } = {},
  ): Promise<Raw> {
    const json: Raw = { issue, target_kind: targetKind, target_id: targetId };
    if (options.provider !== undefined) json.provider = options.provider;
    return this.t.request<Raw>({ method: 'POST', path: '/api/v1/sandbox/issue-links', json, ...opts(options) });
  }

  /** The organization's issue links, newest first, filtered by provider, target or issue key. */
  async issueLinks(
    filter: { provider?: 'linear' | 'jira'; targetKind?: 'run' | 'sandbox' | 'pull_request'; targetId?: string; issueKey?: string } = {},
    options: CallOptions = {},
  ): Promise<Raw[]> {
    const q = new URLSearchParams();
    if (filter.provider) q.set('provider', filter.provider);
    if (filter.targetKind) q.set('target_kind', filter.targetKind);
    if (filter.targetId) q.set('target_id', filter.targetId);
    if (filter.issueKey) q.set('issue_key', filter.issueKey);
    const qs = q.toString();
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandbox/issue-links' + (qs ? `?${qs}` : ''), ...opts(options) });
    return Array.isArray(raw.links) ? (raw.links as Raw[]) : [];
  }

  /** Removes an issue link you made; the comment on the issue stays. */
  async unlinkIssue(linkId: string, options: CallOptions = {}): Promise<void> {
    await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/sandbox/issue-links/${enc(linkId)}`, ...opts(options) });
  }

  /**
   * Starts an interactive session: a shell, or `command`, kept by the
   * sandbox between calls, its standard input open, on a terminal with `pty`.
   */
  async startSession(id: string, options: StartSessionOptions = {}): Promise<SessionInfo> {
    const body: Raw = {};
    if (options.command !== undefined) body.command = typeof options.command === 'string' ? shellCommand(options.command) : options.command;
    if (options.pty) body.pty = true;
    if (options.rows !== undefined) body.rows = options.rows;
    if (options.cols !== undefined) body.cols = options.cols;
    if (options.env !== undefined) body.env = options.env;
    if (options.workdir !== undefined) body.workdir = options.workdir;
    if (options.timeoutSeconds !== undefined) body.timeout_sec = options.timeoutSeconds;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/sessions`, json: body, ...opts(options) });
    return toSessionInfo(raw);
  }

  /** Writes to a session's standard input; `eof` closes it afterwards. */
  async sendSessionInput(id: string, sessionId: string, data: string | Uint8Array, options: CallOptions & { eof?: boolean } = {}): Promise<SessionInfo> {
    const json: Raw = typeof data === 'string' ? { data } : { data_base64: toBase64(data) };
    if (options.eof) json.eof = true;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/sessions/${enc(sessionId)}/input`, json, ...opts(options) });
    return toSessionInfo(raw);
  }

  /** Reads a session's output from `offset`, waiting up to `waitSeconds` (at most 20); pass `next` on. */
  async readSession(id: string, sessionId: string, options: CallOptions & { offset?: number; waitSeconds?: number; maxBytes?: number } = {}): Promise<SessionOutput> {
    const raw = await this.t.request<Raw>({
      method: 'GET',
      path: `/api/v1/sandbox/instances/${enc(id)}/sessions/${enc(sessionId)}`,
      query: { offset: options.offset, wait: options.waitSeconds, max_bytes: options.maxBytes },
      timeoutMs: ((options.waitSeconds ?? 0) + 30) * 1000,
      ...opts(options),
    });
    return {
      session: toSessionInfo((raw.session ?? {}) as Raw),
      offset: Number(raw.offset ?? 0),
      next: Number(raw.next ?? 0),
      stdout: String(raw.stdout ?? ''),
      stderr: String(raw.stderr ?? ''),
      truncated: raw.truncated === true,
      more: raw.more === true,
    };
  }

  /** Resizes a session's terminal. */
  async resizeSession(id: string, sessionId: string, rows: number, cols: number, options: CallOptions = {}): Promise<SessionInfo> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/sessions/${enc(sessionId)}/resize`, json: { rows, cols }, ...opts(options) });
    return toSessionInfo(raw);
  }

  /** Signals a session's process (SIGKILL by default; SIGINT, SIGTERM, SIGHUP and others). */
  async signalSession(id: string, sessionId: string, signal = 'SIGKILL', options: CallOptions = {}): Promise<SessionInfo> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/sessions/${enc(sessionId)}/signal`, json: { signal }, ...opts(options) });
    return toSessionInfo(raw);
  }

  /** Kills a session if it runs and forgets it. */
  async closeSession(id: string, sessionId: string, options: CallOptions = {}): Promise<void> {
    await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/sandbox/instances/${enc(id)}/sessions/${enc(sessionId)}`, ...opts(options) });
  }

  /** The sandbox's sessions: running ones, and those that ended in the last 10 minutes. */
  async listSessions(id: string, options: CallOptions = {}): Promise<SessionInfo[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/sessions`, ...opts(options) });
    return Array.isArray(raw.sessions) ? raw.sessions.map((s) => toSessionInfo((s ?? {}) as Raw)) : [];
  }

  /**
   * A single-use ticket for a session's live WebSocket, for a browser page that holds no token:
   * call it from your server with the person's own sign-in session, then the page opens
   * `wss://<api host>` + `path` offering `subprotocols` within 30 seconds.
   */
  async sessionTicket(id: string, sessionId: string, origin: string, options: CallOptions = {}): Promise<SessionTicket> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/sessions/${enc(sessionId)}/tickets`, json: { origin }, ...opts(options) });
    return {
      ticket: String(raw.ticket ?? ''),
      expiresAt: date(raw.expires_at),
      path: String(raw.path ?? ''),
      subprotocols: Array.isArray(raw.subprotocols) ? raw.subprotocols.map(String) : [],
    };
  }

  private async shell(id: string, script: string, args: string[], options: CallOptions, env?: Record<string, string>): Promise<string> {
    const result = await this.run(id, ['sh', '-c', script, 'sh', ...args], { timeoutSeconds: 60, env, ...opts(options) });
    if (result.exitCode !== 0) {
      const line = result.stderr.trim().split('\n')[0] ?? '';
      throw new SandscaleError(422, 'process_failed', `${line || 'the command failed'} (exit ${result.exitCode})`);
    }
    return result.stdout;
  }

  async listFiles(id: string, path: string, options: CallOptions = {}): Promise<FileEntry[]> {
    const raw = await this.files(id, path, options);
    if (raw.type !== 'dir') throw new SandscaleError(400, 'not_a_directory', `${path} is not a directory`);
    const dir = path.endsWith('/') ? path : `${path}/`;
    return ((raw.entries as Raw[] | undefined) ?? []).map((e) => ({
      name: String(e.name),
      path: `${dir}${String(e.name)}`,
      isDir: e.type === 'dir',
      size: typeof e.size_bytes === 'number' ? e.size_bytes : undefined,
    }));
  }

  /**
   * Attaches a persistent volume at `mountPath` (read-write unless `mode: 'ro'`). One sandbox at a
   * time may hold a volume read-write (409 volume_writer_attached otherwise).
   */
  async attachVolume(id: string, options: AttachVolumeOptions): Promise<VolumeAttachment> {
    const json: Raw = { volume_id: options.volumeId, mount_path: options.mountPath, mode: options.mode ?? 'rw' };
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/volumes`, json, ...opts(options) });
    return toAttachment(raw);
  }

  /** The volumes attached to the sandbox. */
  async listAttachments(id: string, options: CallOptions = {}): Promise<VolumeAttachment[]> {
    const raw = await this.t.request<{ data?: Raw[] }>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/volumes`, ...opts(options) });
    return (raw.data ?? []).map(toAttachment);
  }

  /**
   * Writes a read-write attachment's contents back as the volume's next version (409
   * volume_read_only for a read-only attachment).
   */
  async commitVolume(id: string, volumeId: string, options: CallOptions = {}): Promise<Volume> {
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/volumes/${enc(volumeId)}/commit`,
      ...opts(options),
    });
    return toVolume(raw, this.t.regionOf(options.region));
  }

  /** Detaches a volume; a read-write attachment is committed first unless `commit: false`. */
  async detachVolume(id: string, volumeId: string, options: DetachVolumeOptions = {}): Promise<void> {
    await this.t.request({
      method: 'DELETE',
      path: `/api/v1/sandbox/instances/${enc(id)}/volumes/${enc(volumeId)}`,
      query: { commit: options.commit === false ? 'false' : undefined },
      ...opts(options),
    });
  }

  /**
   * Restores the organization's dependency cache for the lockfile into the sandbox. The server
   * reads the lockfile in the sandbox and computes the key; `hit` says whether one was restored.
   */
  async restoreCache(id: string, options: CacheOptions): Promise<CacheResult> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/caches/restore`, json: cacheBody(options), ...opts(options) });
    return toCacheResult(raw);
  }

  /** Saves the sandbox's dependency directory as the lockfile's cache; an existing entry is never overwritten (`exists`). */
  async saveCache(id: string, options: CacheOptions): Promise<CacheResult> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/caches/save`, json: cacheBody(options), ...opts(options) });
    return toCacheResult(raw);
  }

  /**
   * Opens a TCP port of the running sandbox to you alone, through Sandscale, within the
   * organization's port policy. Nothing is exposed to the internet: connect through the
   * exposure's `connectPath` (WebSocket) or share it with `createPreviewLink`. Calling it again
   * for a port you already exposed returns that exposure.
   */
  async exposePort(id: string, port: number, options: ExposePortOptions = {}): Promise<PortExposure> {
    const json: Raw = { port };
    if (options.ttlSeconds !== undefined) json.ttl_seconds = options.ttlSeconds;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/ports`, json, ...opts(options) });
    return toPortExposure(raw, this.t.regionOf(options.region));
  }

  /** The sandbox's open port exposures. */
  async listPorts(id: string, options: CallOptions = {}): Promise<PortExposure[]> {
    const raw = await this.t.request<{ ports?: Raw[] }>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/ports`, ...opts(options) });
    return (raw.ports ?? []).map((p) => toPortExposure(p, this.t.regionOf(options.region)));
  }

  /** Closes an exposure, by its id or its port number. */
  async closePort(id: string, port: string | number, options: CallOptions = {}): Promise<void> {
    await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/instances/${enc(id)}/ports/${enc(String(port))}`, ...opts(options) });
  }

  /**
   * Shares your exposure of `port` (its id or port number) as a URL on the preview domain. A
   * `team` link opens for members of the organization after they sign in; `public` only where
   * `previewVisibilities` offers it (otherwise `public_preview_unavailable`: not available yet).
   */
  async createPreviewLink(id: string, port: string | number, options: CreatePreviewLinkOptions): Promise<PreviewLink> {
    const json: Raw = { visibility: options.visibility };
    if (options.ttlSeconds !== undefined) json.ttl_seconds = options.ttlSeconds;
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/ports/${enc(String(port))}/preview-links`,
      json,
      ...opts(options),
    });
    return toPreviewLink(raw, this.t.regionOf(options.region));
  }

  /** The sandbox's live preview links. */
  async listPreviewLinks(id: string, options: CallOptions = {}): Promise<PreviewLink[]> {
    const raw = await this.t.request<{ preview_links?: Raw[] }>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/preview-links`, ...opts(options) });
    return (raw.preview_links ?? []).map((l) => toPreviewLink(l, this.t.regionOf(options.region)));
  }

  /** The visibilities a new preview link may have here: `['team']` while public links are not available yet. */
  async previewVisibilities(id: string, options: CallOptions = {}): Promise<string[]> {
    const raw = await this.t.request<{ visibilities?: string[] }>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/preview-links`, ...opts(options) });
    return raw.visibilities ?? ['team'];
  }

  /** Whether a public link can be made to sandbox `id` now and, if not, why (see `PublicPreviewStatus`). */
  async publicPreviewStatus(id: string, options: CallOptions = {}): Promise<PublicPreviewStatus> {
    const raw = await this.t.request<{ public?: Raw }>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/preview-links`, ...opts(options) });
    if (!raw.public) return { available: false, code: 'public_preview_unavailable', reason: 'public links are not available here', reservedPorts: [] };
    return toPublicPreviewStatus(raw.public);
  }

  /** The organization's public preview switch. */
  async publicPreviewPolicy(options: CallOptions = {}): Promise<PublicPreviewPolicy> {
    return toPublicPreviewPolicy(await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandbox/policy/public-preview', ...opts(options) }));
  }

  /**
   * Turns public preview links on or off for the organization. Turning them on is done by a person
   * in their own signed-in session and is re-verified (`person_required` for API keys and agents).
   * Turning them off ends every live public link of the organization at once.
   */
  async setPublicPreview(on: boolean, options: CallOptions = {}): Promise<PublicPreviewPolicy> {
    return toPublicPreviewPolicy(
      await this.t.request<Raw>({ method: 'PUT', path: '/api/v1/sandbox/policy/public-preview', json: { public_links: on }, ...opts(options) }),
    );
  }

  /** Revokes a preview link; its sessions end with it. */
  async revokePreviewLink(id: string, linkId: string, options: CallOptions = {}): Promise<void> {
    await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/instances/${enc(id)}/preview-links/${enc(linkId)}`, ...opts(options) });
  }

  /** The host key to trust, the user, and the route to connect through (WebSocket `keystone-ssh.v1`). */
  async sshInfo(id: string, options: CallOptions = {}): Promise<SandboxSshInfo> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/ssh`, ...opts(options) });
    return toSshInfo(raw, this.t.regionOf(options.region));
  }

  /** Signs your public key (ed25519 or ECDSA P-256) for this sandbox only, for a few minutes. */
  async sshCertificate(id: string, publicKey: string, options: CallOptions = {}): Promise<SandboxSshCertificate> {
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(id)}/ssh/certificate`,
      json: { public_key: publicKey },
      ...opts(options),
    });
    return {
      ...toSshInfo(raw, this.t.regionOf(options.region)),
      certificate: String(raw.certificate ?? ''),
      serial: String(raw.serial ?? ''),
      keyId: String(raw.key_id ?? ''),
      validBefore: date(raw.valid_before),
    };
  }

  private files(id: string, path: string, options: CallOptions): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}/files`, query: { path }, ...opts(options) });
  }
}

/** Runs one list call per region (or the named one) and merges the pages. */
export async function listAcrossRegions<T>(
  t: Transport,
  named: Region | undefined,
  one: (region: Region | undefined) => Promise<{ data: T[]; page: RegionPage }>,
): Promise<ListResult<T>> {
  const region = t.regionOf(named);
  if (region !== undefined) {
    const { data, page } = await one(region);
    return { data, pages: [page] };
  }
  let regions: (Region | undefined)[];
  try {
    regions = await t.liveRegions();
  } catch {
    regions = [];
  }
  if (regions.length === 0) regions = [undefined]; // a single-region installation
  const results = await Promise.allSettled(regions.map((r) => one(r)));
  const out: ListResult<T> = { data: [], pages: [] };
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      out.data.push(...r.value.data);
      out.pages.push(r.value.page);
    } else {
      const error = r.reason instanceof SandscaleError ? r.reason : new SandscaleError(0, 'unknown_error', String(r.reason));
      out.pages.push({ region: regions[i], hasMore: false, error });
    }
  });
  if (out.pages.every((p) => p.error)) throw out.pages[0].error;
  return out;
}

function cacheBody(options: CacheOptions): Raw {
  const json: Raw = { ecosystem: options.ecosystem, lockfile: options.lockfile };
  if (options.path !== undefined) json.path = options.path;
  return json;
}

export function opts(o: CallOptions): { region?: Region; signal?: AbortSignal; approvalId?: string } {
  return { region: o.region, signal: o.signal, approvalId: o.approvalId };
}

export function date(v: unknown): Date | undefined {
  return typeof v === 'string' && v ? new Date(v) : undefined;
}

/** A queued start as the server answers it. */
export function toQueuedStart(raw: Raw): QueuedStart {
  return {
    id: String(raw.id ?? ''),
    batchId: (raw.batch_id as string) || undefined,
    priority: Number(raw.priority ?? 0),
    state: String(raw.state ?? ''),
    waitReason: (raw.wait_reason as string) || undefined,
    waitDetail: (raw.wait_detail as string) || undefined,
    position: typeof raw.position === 'number' ? raw.position : undefined,
    waitedSeconds: Number(raw.waited_seconds ?? 0),
    sandboxId: (raw.instance_id as string) || undefined,
    errorCode: (raw.error_code as string) || undefined,
    errorMessage: (raw.error_message as string) || undefined,
  };
}

function toSnapshotBatch(raw: Raw, region: Region | undefined): SnapshotBatch {
  const starts = ((raw.starts as Raw[] | undefined) ?? []).map((s) => ({
    startId: String(s.start_id ?? s.id ?? ''),
    sandboxId: ((s.sandbox_id ?? s.instance_id) as string | undefined) || undefined,
    state: String(s.state ?? ''),
    errorCode: (s.error_code as string | undefined) || undefined,
    errorMessage: (s.error_message as string | undefined) || undefined,
    start: (s.start as string | undefined) || undefined,
  }));
  return {
    batchId: String(raw.batch_id ?? ''),
    count: Number(raw.count ?? starts.length),
    depth: Number(raw.depth ?? 0),
    snapshotId: String(raw.snapshot_id ?? ''),
    started: Number(raw.started ?? starts.filter((s) => s.state === 'started').length),
    failed: Number(raw.failed ?? starts.filter((s) => s.state === 'failed').length),
    starting: Number(raw.starting ?? starts.filter((s) => s.state === 'dispatching' || s.state === 'queued').length),
    // An older server answers when the batch ended and sends no complete.
    complete: typeof raw.complete === 'boolean' ? raw.complete : !starts.some((s) => s.state === 'dispatching' || s.state === 'queued'),
    starts,
    sandboxIds: starts.filter((s) => s.state === 'started' && s.sandboxId).map((s) => s.sandboxId as string),
    region,
  };
}

function toSandbox(raw: Raw, region: Region | undefined): Sandbox {
  const suspend = raw.suspend as Raw | undefined;
  return {
    id: String(raw.id),
    status: String(raw.status ?? ''),
    restore: toRestore(raw.restore),
    name: raw.name as string | undefined,
    templateId: (raw.template_id as string) || undefined,
    template: (raw.template as string) || undefined,
    image: (raw.image as string) || undefined,
    cpuCount: raw.cpu_count as number | undefined,
    memoryMb: raw.mem_mb as number | undefined,
    timeoutSeconds: raw.ttl_seconds as number | undefined,
    labels: raw.labels as Record<string, string> | undefined,
    metadata: raw.metadata as Record<string, string> | undefined,
    statusReason: raw.status_reason as string | undefined,
    endReason: raw.end_reason as string | undefined,
    endSummary: raw.end_summary as string | undefined,
    createdAt: date(raw.created_at),
    startedAt: date(raw.started_at),
    terminatedAt: date(raw.terminated_at),
    suspend: suspend
      ? { canPause: suspend.can_pause === true, canResume: suspend.can_resume === true, reason: suspend.reason as string | undefined }
      : undefined,
    start: raw.start === 'warm' || raw.start === 'cold' ? raw.start : undefined,
    repo: toRepoCheckout(raw.repo),
    region: (raw.region as Region | undefined) || region,
    raw,
  };
}

function toRestore(v: unknown): Sandbox['restore'] {
  if (!v || typeof v !== 'object') return undefined;
  const raw = v as Raw;
  return { snapshotId: String(raw.snapshot_id ?? ''), startedAt: date(raw.started_at) };
}

function toRepoCheckout(v: unknown): RepoCheckout | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const raw = v as Raw;
  return {
    repository: String(raw.repository ?? ''),
    ref: (raw.ref as string) || undefined,
    commit: (raw.commit as string) || undefined,
    dir: String(raw.dir ?? ''),
    grantId: (raw.grant_id as string) || undefined,
    mode: (raw.mode as string) || undefined,
    cloneMs: Number(raw.clone_ms ?? 0),
    caches: Array.isArray(raw.caches)
      ? raw.caches.map((c) => {
          const e = (c ?? {}) as Raw;
          return {
            ecosystem: String(e.ecosystem ?? ''),
            lockfile: String(e.lockfile ?? ''),
            status: String(e.status ?? ''),
            reason: (e.reason as string) || undefined,
            savedBy: (e.saved_by as string) || undefined,
          };
        })
      : [],
  };
}

function toPortExposure(raw: Raw, region: Region | undefined): PortExposure {
  return {
    id: String(raw.id ?? ''),
    instanceId: String(raw.instance_id ?? ''),
    port: Number(raw.port ?? 0),
    protocol: String(raw.protocol ?? 'tcp'),
    status: String(raw.status ?? ''),
    createdBy: String(raw.created_by ?? ''),
    createdAt: date(raw.created_at),
    expiresAt: date(raw.expires_at),
    closedAt: date(raw.closed_at),
    closeReason: (raw.close_reason as string) || undefined,
    connectPath: String(raw.connect_path ?? ''),
    subprotocol: String(raw.subprotocol ?? ''),
    region,
    raw,
  };
}

function toPublicPreviewStatus(raw: Raw): PublicPreviewStatus {
  return {
    available: raw.available === true,
    code: typeof raw.code === 'string' && raw.code ? raw.code : undefined,
    reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : undefined,
    reservedPorts: Array.isArray(raw.reserved_ports) ? raw.reserved_ports.filter((p): p is number => typeof p === 'number') : [],
  };
}

function toPublicPreviewPolicy(raw: Raw): PublicPreviewPolicy {
  return {
    ...toPublicPreviewStatus(raw),
    publicLinks: raw.public_links === true,
    updatedBy: typeof raw.updated_by === 'string' && raw.updated_by ? raw.updated_by : undefined,
    updatedAt: typeof raw.updated_at === 'string' && raw.updated_at ? new Date(raw.updated_at) : undefined,
  };
}

function toPreviewLink(raw: Raw, region: Region | undefined): PreviewLink {
  return {
    id: String(raw.id ?? ''),
    instanceId: String(raw.instance_id ?? ''),
    exposureId: String(raw.exposure_id ?? ''),
    port: Number(raw.port ?? 0),
    visibility: String(raw.visibility ?? ''),
    url: String(raw.url ?? ''),
    status: String(raw.status ?? ''),
    createdBy: String(raw.created_by ?? ''),
    createdAt: date(raw.created_at),
    expiresAt: date(raw.expires_at),
    revokedAt: date(raw.revoked_at),
    revokeReason: (raw.revoke_reason as string) || undefined,
    abuseRule: (raw.abuse_rule as string) || undefined,
    region,
    raw,
  };
}

function toSshInfo(raw: Raw, region: Region | undefined): SandboxSshInfo {
  return {
    host: String(raw.host ?? ''),
    user: String(raw.user ?? ''),
    knownHosts: String(raw.known_hosts ?? ''),
    hostKeySha256: String(raw.host_key_sha256 ?? ''),
    certificatePath: String(raw.certificate_path ?? ''),
    connectPath: String(raw.connect_path ?? ''),
    subprotocol: String(raw.subprotocol ?? ''),
    certTtlSeconds: Number(raw.cert_ttl_seconds ?? 0),
    region,
    raw,
  };
}

/** How a run ended, as its log stream's done event says (`exitCode` once it ended). */
export interface RunEnd {
  runId: string;
  status?: string;
  exitCode?: number;
  oomKilled: boolean;
  timedOut: boolean;
  raw: Raw;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

function toSandboxNetwork(r: Raw, region: Region | undefined): SandboxNetwork {
  const limits = (r.limits ?? {}) as Raw;
  return {
    sandboxId: String(r.sandbox_id ?? ''),
    mode: String(r.mode ?? ''),
    canAdd: r.can_add === true,
    reason: r.reason ? String(r.reason) : undefined,
    organizationHosts: strings(r.organization_hosts),
    added: (Array.isArray(r.added) ? r.added : []).map((a) => {
      const x = (a ?? {}) as Raw;
      return {
        host: String(x.host ?? ''),
        personId: String(x.person_id ?? ''),
        agent: x.agent ? String(x.agent) : undefined,
        copiedFrom: x.copied_from ? String(x.copied_from) : undefined,
        createdAt: date(x.created_at),
        appliedAt: date(x.applied_at),
        inForce: x.in_force === true,
      };
    }),
    hostsInForce: strings(r.hosts_in_force),
    howToAdd: r.how_to_add ? String(r.how_to_add) : undefined,
    maxAddedHosts: typeof limits.max_added_hosts === 'number' ? limits.max_added_hosts : undefined,
    region,
  };
}

function toNotices(raw: unknown): Notice[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((n): n is Raw => !!n && typeof n === 'object' && typeof (n as Raw).kind === 'string')
    .map((n) => ({ ...n, id: String(n.id ?? n.kind), kind: String(n.kind), message: String(n.message ?? '') }) as Notice);
}

/** A view of a run's output. */
export interface OutputViewRequest {
  kind: 'tail' | 'head' | 'range' | 'search' | 'errors';
  /** Default both; lines count from 1 in each stream. */
  stream?: 'stdout' | 'stderr' | 'both';
  /** tail and head: default 50, at most 2000. */
  lines?: number;
  /** range: the first and last line (at most 2000 lines). */
  from?: number;
  to?: number;
  /** search: the text, or an RE2 regular expression with `regex`. */
  pattern?: string;
  regex?: boolean;
  ignoreCase?: boolean;
  /** search and errors: lines before and after each match (at most 20). */
  context?: number;
  maxMatches?: number;
}

/** One numbered line of a view. */
export interface OutputLine {
  stream: string;
  n: number;
  text: string;
  match?: boolean;
  /** errors: the kind of error line (`go_compile`, `python_traceback`, ...). */
  rule?: string;
  cutBytes?: number;
}

/** A view's answer. */
export interface OutputView {
  kind: string;
  stream: string;
  lines: OutputLine[];
  totalLines: { stdout: number; stderr: number };
  /** search and errors: every match of the output, also the ones not answered. */
  matchCount?: number;
  rules?: string[];
  truncated: boolean;
  truncatedReason?: string;
  /** The run is still running: its output so far. */
  partial?: boolean;
  /** A running run's start is no longer held: lines count from the oldest held line. */
  numberedFromWindow?: boolean;
}

export function viewQuery(v: OutputViewRequest): Record<string, string | number | boolean | undefined> {
  return {
    view: v.kind,
    stream: v.stream,
    lines: v.lines,
    from: v.from,
    to: v.to,
    pattern: v.pattern,
    regex: v.regex,
    ignore_case: v.ignoreCase,
    context: v.context,
    max_matches: v.maxMatches,
  };
}

export function toOutputView(raw: unknown): OutputView | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const v = raw as Raw;
  const totals = (v.total_lines ?? {}) as Raw;
  const lines = Array.isArray(v.lines) ? (v.lines as Raw[]) : [];
  return {
    kind: String(v.kind ?? ''),
    stream: String(v.stream ?? ''),
    lines: lines.map((l) => ({
      stream: String(l.stream ?? ''),
      n: typeof l.n === 'number' ? l.n : 0,
      text: String(l.text ?? ''),
      match: l.match === true ? true : undefined,
      rule: typeof l.rule === 'string' && l.rule !== '' ? l.rule : undefined,
      cutBytes: typeof l.cut_bytes === 'number' ? l.cut_bytes : undefined,
    })),
    totalLines: {
      stdout: typeof totals.stdout === 'number' ? totals.stdout : 0,
      stderr: typeof totals.stderr === 'number' ? totals.stderr : 0,
    },
    matchCount: typeof v.match_count === 'number' ? v.match_count : undefined,
    rules: Array.isArray(v.rules) ? v.rules.map(String) : undefined,
    truncated: v.truncated === true,
    truncatedReason: typeof v.truncated_reason === 'string' && v.truncated_reason !== '' ? v.truncated_reason : undefined,
    partial: v.partial === true ? true : undefined,
    numberedFromWindow: v.numbered_from_window === true ? true : undefined,
  };
}

/** A run's kept output (`Sandboxes.runOutput`). */
export interface RunOutput {
  runId: string;
  instanceId: string;
  status: string;
  exitCode?: number;
  finished: boolean;
  oomKilled: boolean;
  timedOut: boolean;
  outputAvailable: boolean;
  stdout: string;
  stderr: string;
  /** Why the sandbox could not run the command, or why its output was withheld. */
  error?: string;
  outputExpiresAt?: Date;
  /** `running` or `not_kept` when there is no output. */
  reason?: string;
  /** What about the finished run needs attention (empty when nothing does). */
  notices: Notice[];
  /** The view asked for; stdout and stderr are then empty. */
  view?: OutputView;
  raw: Raw;
}

function toBatchResult(raw: Raw): BatchResult {
  const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.map((x) => (x ?? {}) as Raw) : []);
  const opt = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  return {
    batchId: String(raw.batch_id ?? ''),
    instanceId: String(raw.instance_id ?? ''),
    finished: raw.finished === true,
    parallel: Number(raw.parallel ?? 0),
    total: Number(raw.total ?? 0),
    succeeded: Number(raw.succeeded ?? 0),
    failed: Number(raw.failed ?? 0),
    notStarted: Number(raw.not_started ?? 0),
    running: Number(raw.running ?? 0),
    queued: Number(raw.queued ?? 0),
    results: list(raw.results).map((r) => ({
      index: Number(r.index ?? 0),
      name: opt(r.name),
      runId: String(r.run_id ?? ''),
      status: String(r.status ?? ''),
      finished: r.finished === true,
      exitCode: typeof r.exit_code === 'number' ? r.exit_code : undefined,
      durationMs: Number(r.duration_ms ?? 0),
      oomKilled: r.oom_killed === true,
      timedOut: r.timed_out === true,
      outputAvailable: r.output_available === true,
      stdout: String(r.stdout ?? ''),
      stderr: String(r.stderr ?? ''),
      stdoutTruncated: r.stdout_truncated === true,
      stderrTruncated: r.stderr_truncated === true,
      error: opt(r.error),
      reason: opt(r.reason),
    })),
    notices: list(raw.notices).map((n) => ({
      id: String(n.id ?? ''),
      kind: String(n.kind ?? ''),
      severity: String(n.severity ?? 'info'),
      message: String(n.message ?? ''),
      command: opt(n.command),
      url: opt(n.url),
    })),
  };
}

function toRunOutput(raw: Raw): RunOutput {
  return {
    runId: String(raw.run_id ?? ''),
    instanceId: String(raw.instance_id ?? ''),
    status: String(raw.status ?? ''),
    exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : undefined,
    finished: raw.finished === true,
    oomKilled: raw.oom_killed === true,
    timedOut: raw.timed_out === true,
    outputAvailable: raw.output_available === true,
    stdout: String(raw.stdout ?? ''),
    stderr: String(raw.stderr ?? ''),
    error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : undefined,
    outputExpiresAt: date(raw.output_expires_at),
    reason: typeof raw.reason === 'string' && raw.reason !== '' ? raw.reason : undefined,
    notices: toNotices(raw.notices),
    view: toOutputView(raw.view),
    raw,
  };
}

function toRunEnd(runId: string, raw: Raw): RunEnd {
  return {
    runId: typeof raw.run_id === 'string' ? raw.run_id : runId,
    status: raw.status as string | undefined,
    exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : undefined,
    oomKilled: raw.oom_killed === true,
    timedOut: raw.timed_out === true,
    raw,
  };
}

function toRunResult(raw: Raw, stdout: string, stderr: string, streamed: boolean): RunResult {
  return {
    runId: String(raw.run_id ?? raw.id ?? ''),
    exitCode: Number(raw.exit_code ?? -1),
    stdout,
    stderr,
    durationMs: Number(raw.duration_ms ?? 0),
    oomKilled: raw.oom_killed === true || raw.status === 'oom_killed',
    timedOut: raw.timed_out === true || raw.status === 'timed_out',
    error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : undefined,
    streamed,
    notices: noticesOf(raw.notices),
  };
}

/** The notices of an answer; entries without a kind are left out. */
export function noticesOf(raw: unknown): Notice[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((n): n is Raw => !!n && typeof n === 'object' && typeof (n as Raw).kind === 'string')
    .map((n) => ({ ...n, id: String(n.id ?? n.kind), kind: String(n.kind), severity: String(n.severity ?? 'info'), message: String(n.message ?? '') }) as Notice);
}

export function toSnapshot(raw: Raw, region: Region | undefined): Snapshot {
  return {
    id: String(raw.id),
    instanceId: String(raw.instance_id ?? ''),
    status: String(raw.status ?? ''),
    label: String(raw.label ?? ''),
    sizeBytes: Number(raw.size_bytes ?? 0),
    sha256: raw.sha256 as string | undefined,
    createdAt: date(raw.created_at),
    expiresAt: date(raw.expires_at),
    failure: raw.failure as string | undefined,
    region,
    raw,
  };
}

interface SSEEvent {
  event: string;
  data: string;
}

async function* readEvents(response: Response): AsyncGenerator<SSEEvent> {
  if (response.body === null) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = 'message';
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') {
          if (data.length > 0) yield { event, data: data.join('\n') };
          event = 'message';
          data = [];
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseJSON(text: string): Raw | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : null;
  } catch {
    return null;
  }
}

function toBase64(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

/** A single-use ticket for a session's live WebSocket. */
export interface SessionTicket {
  ticket: string;
  expiresAt?: Date;
  /** The WebSocket route on the API origin. */
  path: string;
  /** What the page offers, in this order. */
  subprotocols: string[];
}

/** A test report format. */
export type TestReportFormat = 'go_test_json' | 'junit_xml' | 'pytest_json' | 'jest_json';

/** One failed test. */
export interface TestFailure {
  name: string;
  suite?: string;
  file?: string;
  line?: number;
  message: string;
  output?: string;
}

/** A test report read as data. */
export interface TestResults {
  format: TestReportFormat;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: TestFailure[];
  truncated: boolean;
}

function toTestResults(raw: Raw): TestResults {
  const opt = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  const failures = Array.isArray(raw.failures) ? raw.failures.map((x) => (x ?? {}) as Raw) : [];
  return {
    format: String(raw.format ?? '') as TestReportFormat,
    total: Number(raw.total ?? 0),
    passed: Number(raw.passed ?? 0),
    failed: Number(raw.failed ?? 0),
    skipped: Number(raw.skipped ?? 0),
    durationMs: Number(raw.duration_ms ?? 0),
    failures: failures.map((f) => ({
      name: String(f.name ?? ''),
      suite: opt(f.suite),
      file: opt(f.file),
      line: typeof f.line === 'number' ? f.line : undefined,
      message: String(f.message ?? ''),
      output: opt(f.output),
    })),
    truncated: raw.truncated === true,
  };
}

/** A repository Open in Sandscale opened: the sandbox, its grant and the clone running in it. */
export interface OpenedRepository {
  sandbox: Sandbox;
  repository: string;
  platform: 'github' | 'gitlab';
  ref?: string;
  pullRequest?: number;
  grantId: string;
  mode: 'read' | 'read_write';
  /** Where the repository is cloned (/workspace/<name>). */
  dir: string;
  /** The clone's run: wait for it before running commands in `dir`. */
  cloneRunId?: string;
  /** Why the clone did not start; the sandbox and the grant stand. */
  cloneError?: string;
}

/** A repository a sandbox reaches through the organization's SCM connection. */
export interface SandboxGitGrant {
  grantId: string;
  repository: string;
  mode: 'read' | 'read_write';
  cloneUrl: string;
  gitConfig: string[];
  branchPrefix?: string;
  branches: string[];
  endedAt?: string;
}

function toGitGrant(raw: Raw): SandboxGitGrant {
  return {
    grantId: String(raw.grant_id ?? ''),
    repository: String(raw.repository ?? ''),
    mode: raw.mode === 'read_write' ? 'read_write' : 'read',
    cloneUrl: String(raw.clone_url ?? ''),
    gitConfig: Array.isArray(raw.git_config) ? raw.git_config.map(String) : [],
    branchPrefix: typeof raw.branch_prefix === 'string' && raw.branch_prefix !== '' ? raw.branch_prefix : undefined,
    branches: Array.isArray(raw.branches) ? raw.branches.map(String) : [],
    endedAt: typeof raw.ended_at === 'string' ? raw.ended_at : undefined,
  };
}

/** One repository a source connection reaches. */
export interface AvailableRepository {
  repository: string;
  private: boolean;
  defaultBranch?: string;
  /** On the connection's list: sandboxes may be granted it. */
  listed: boolean;
}

/** What one source connection reaches. */
export interface AvailableRepositories {
  sourceId: string;
  repositories: AvailableRepository[];
  truncated: boolean;
  configureUrl?: string;
}

/** A publish: the grant (or its repository), the branch and the pull request's title. */
export interface GitPublishOptions {
  grantId?: string;
  repository?: string;
  dir?: string;
  branch: string;
  message?: string;
  title: string;
  body?: string;
  base?: string;
}

/** A published change. */
export interface GitPublishResult {
  grantId: string;
  repository: string;
  branch: string;
  commit: string;
  committed: boolean;
  runId: string;
  pullRequest: { number: number; url: string; raw: Record<string, unknown> };
}

/** A source connection of a Sandscale organization. It never carries a credential. */
export interface Source {
  id: string;
  provider: string;
  name: string;
  host: string;
  enabled: boolean;
  sandboxGit: 'off' | 'read' | 'read_write';
  repositories: number;
  branchPrefix?: string;
  serves: boolean;
}

function toSource(raw: Raw): Source {
  const mode = raw.sandbox_git === 'read' || raw.sandbox_git === 'read_write' ? raw.sandbox_git : 'off';
  return {
    id: String(raw.id ?? ''),
    provider: String(raw.provider ?? ''),
    name: String(raw.name ?? ''),
    host: String(raw.host ?? ''),
    enabled: raw.enabled === true,
    sandboxGit: mode,
    repositories: typeof raw.repositories === 'number' ? raw.repositories : 0,
    branchPrefix: typeof raw.branch_prefix === 'string' && raw.branch_prefix !== '' ? raw.branch_prefix : undefined,
    serves: raw.serves === true,
  };
}

/** Options of `startSession`. */
export interface StartSessionOptions extends CallOptions {
  command?: string[] | string;
  pty?: boolean;
  rows?: number;
  cols?: number;
  env?: Record<string, string>;
  workdir?: string;
  timeoutSeconds?: number;
}

/** An interactive session of a sandbox. */
export interface SessionInfo {
  sessionId: string;
  pid: number;
  pty: boolean;
  running: boolean;
  exitCode?: number;
  killed: boolean;
  stdinOpen: boolean;
  startedAt: string;
  outputBytes: number;
  keptFrom: number;
}

/** A read of a session: its output from `offset` to `next`. */
export interface SessionOutput {
  session: SessionInfo;
  offset: number;
  next: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  more: boolean;
}

function toSessionInfo(raw: Raw): SessionInfo {
  return {
    sessionId: String(raw.session_id ?? ''),
    pid: Number(raw.pid ?? 0),
    pty: raw.pty === true,
    running: raw.running === true,
    exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : undefined,
    killed: raw.killed === true,
    stdinOpen: raw.stdin_open === true,
    startedAt: String(raw.started_at ?? ''),
    outputBytes: Number(raw.output_bytes ?? 0),
    keptFrom: Number(raw.kept_from ?? 0),
  };
}

function toFork(raw: Raw, region: Region | undefined): Fork {
  const children = Array.isArray(raw.children) ? (raw.children as Raw[]) : [];
  return {
    id: String(raw.id),
    parentId: String(raw.parent_id ?? ''),
    status: String(raw.status ?? ''),
    requested: Number(raw.requested ?? 0),
    started: Number(raw.started ?? 0),
    children: children.map((c) => ({ id: String(c.id), status: String(c.status ?? ''), error: (c.error as string) || undefined })),
    forUser: raw.for_user && typeof raw.for_user === 'object' ? { userId: String((raw.for_user as Raw).user_id ?? ''), label: String((raw.for_user as Raw).label ?? '') } : undefined,
    parentStoppedMs: typeof raw.parent_stopped_ms === 'number' ? raw.parent_stopped_ms : undefined,
    notices: (Array.isArray(raw.notices) ? (raw.notices as Raw[]) : []).map((n) => ({ code: String(n.code ?? ''), message: String(n.message ?? '') })),
    createdAt: date(raw.created_at),
    region,
    raw,
  };
}

function toFileInfo(raw: Raw): FileInfo {
  return {
    name: String(raw.name ?? ''),
    path: String(raw.path ?? ''),
    type: String(raw.type ?? 'other'),
    size: Number(raw.size_bytes ?? 0),
    mode: (raw.mode as string) || undefined,
    modifiedAt: date(raw.modified_at),
    symlinkTarget: (raw.symlink_target as string) || undefined,
  };
}

/** A ustar archive of `files`, their paths relative to `dir` (absolute paths must be below it). */
export function tarArchive(files: WriteEntry[], dir: string): Uint8Array {
  const base = dir.endsWith('/') ? dir : `${dir}/`;
  const enc8 = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const f of files) {
    let name = f.path;
    if (name.startsWith('/')) {
      if (!name.startsWith(base)) throw new SandscaleError(400, 'invalid_request', `${f.path} is not below ${dir}; write it with files.write or pass dir`);
      name = name.slice(base.length);
    }
    if (!name || name.split('/').some((s) => s === '..' || s === '')) {
      throw new SandscaleError(400, 'invalid_request', `${f.path}: name a file below ${dir} without ".." or empty segments`);
    }
    const data = typeof f.data === 'string' ? enc8.encode(f.data) : f.data;
    const header = new Uint8Array(512);
    const put = (s: string, off: number, len: number) => header.set(enc8.encode(s).subarray(0, len), off);
    let prefix = '';
    let short = name;
    if (enc8.encode(name).length > 100) {
      const cut = name.lastIndexOf('/', 155);
      if (cut <= 0 || enc8.encode(name.slice(cut + 1)).length > 100) throw new SandscaleError(400, 'invalid_request', `${f.path}: the path is too long for one archive entry`);
      prefix = name.slice(0, cut);
      short = name.slice(cut + 1);
    }
    put(short, 0, 100);
    put(`${(f.mode ?? '0644').replace(/^0?/, '0').padStart(7, '0')}\0`, 100, 8);
    put('0000000\0', 108, 8);
    put('0000000\0', 116, 8);
    put(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
    put(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
    put('        ', 148, 8);
    header[156] = 0x30;
    put('ustar\0', 257, 6);
    put('00', 263, 2);
    put(prefix, 345, 155);
    let sum = 0;
    for (const b of header) sum += b;
    put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    parts.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(new Uint8Array(pad));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
