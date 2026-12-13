// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import type { CallOptions, Region } from './http.js';
import type { SandscaleError } from './errors.js';

/** Every resource says which region it lives in, so later calls on it go there. */
export interface Regional {
  /** The region the call went to (undefined: the client's base URL, no region named). */
  region?: Region;
}

/** One region's page of a list: lists without a region read every live region (decision 9). */
export interface RegionPage {
  region?: Region;
  nextCursor?: string;
  hasMore: boolean;
  /** Set when this region could not be read; the other regions' items are still returned. */
  error?: SandscaleError;
}

export interface ListResult<T> {
  data: T[];
  pages: RegionPage[];
}

/** One UTC day with at least one of your commands. */
export interface ActivityDay {
  /** YYYY-MM-DD, UTC. */
  date: string;
  count: number;
}

/** Your own sandbox commands per UTC day (`sandboxes.activity`). */
export interface SandboxActivity extends Regional {
  /** The first and last UTC day counted (YYYY-MM-DD); `to` is today. */
  from: string;
  to: string;
  total: number;
  /** The days with a command, oldest first. */
  days: ActivityDay[];
}

export interface SandboxActivityOptions extends CallOptions {
  /** UTC days ending today, 1 to 371; the server's default is 365. */
  days?: number;
}

export interface CreateSandboxOptions extends CallOptions {
  /**
   * Makes the start safe to retry: the same key starts one sandbox (the server stores it per
   * organization), and a connection error or a 429, 502, 503 or 504 is retried automatically.
   */
  idempotencyKey?: string;
  /** A template id of the organization, or a built-in (`BUILTIN_TEMPLATES`: builtin:base, builtin:python, builtin:node, builtin:go, builtin:go-postgres, builtin:docker, builtin:java, builtin:rust, builtin:ruby, builtin:php, builtin:dotnet, builtin:datascience, builtin:postgres, builtin:redis, builtin:mysql, builtin:minimal). */
  template?: string;
  /** Start from a snapshot instead. */
  snapshotId?: string;
  /** Size; with a template, nonzero values must match it (the server checks). */
  cpuCount?: number;
  memoryMb?: number;
  diskMb?: number;
  /** Seconds until the sandbox stops (server default 3600, at most 86400). */
  timeoutSeconds?: number;
  /** Network mode: `none` (default) or `allowlist` (the organization's egress allowlist and presets; not on every plan). */
  network?: string;
  /** An OCI image pinned by digest (`name@sha256:...`); the sandbox is placed on a worker that runs images of its own. */
  image?: string;
  /** The runtime to place the sandbox on (Sandscale organizations run on `firecracker`; the server refuses another with `runtime_not_available`). */
  runtime?: string;
  /** A cloud environment `launch-options` lists. */
  environmentId?: string;
  /** Plain environment variables. */
  env?: Record<string, string>;
  /**
   * Sandscale Vault values for the sandbox's environment (`vault_env`): the server reads each as
   * the caller (Sandscale Vault's capabilities and audit) and hands it to the sandbox only. The
   * values never pass through the SDK, the answer or an audit entry.
   */
  vaultEnv?: VaultEnvRef[];
  command?: string[];
  name?: string;
  labels?: Record<string, string>;
  /** `metadata.project_id` runs the sandbox in a project. */
  metadata?: Record<string, string>;
}

/** One Sandscale Vault value of a sandbox's environment: variable `name` gets `field` of the secret at `path`. */
export interface VaultEnvRef {
  name: string;
  path: string;
  field: string;
}

export interface Sandbox extends Regional {
  id: string;
  status: string;
  name?: string;
  templateId?: string;
  /** What it was started from: a built-in template (`builtin:go`), the organization template's id, or `builtin:base`. */
  template?: string;
  /** The image it runs, pinned by digest; undefined for the workers' default image. */
  image?: string;
  cpuCount?: number;
  memoryMb?: number;
  timeoutSeconds?: number;
  labels?: Record<string, string>;
  metadata?: Record<string, string>;
  statusReason?: string;
  /** Why an ended sandbox ended, as a code: time_to_live_reached, stopped, worker_lost, ... */
  endReason?: string;
  /** The one line for an ended sandbox, for example "Ended: time limit reached (1 hour)". */
  endSummary?: string;
  createdAt?: Date;
  startedAt?: Date;
  terminatedAt?: Date;
  /** Whether pause and resume are possible now, as the server says. */
  suspend?: { canPause: boolean; canResume: boolean; reason?: string };
  /** The server's full answer. */
  raw: Record<string, unknown>;
}

export interface ListSandboxesOptions extends CallOptions {
  status?: string;
  projectId?: string;
  /** Only sandboxes carrying every one of these labels. */
  labels?: Record<string, string>;
  /** Only sandboxes whose metadata holds every one of these pairs. */
  metadata?: Record<string, string>;
  /** A template id or a built-in name such as `builtin:python`. */
  template?: string;
  /** Only sandboxes started after this time. */
  startedAfter?: Date;
  limit?: number;
  /** A cursor of one region's page; needs `region`. */
  cursor?: string;
}

export type OutputStream = 'stdout' | 'stderr';

export interface OutputChunk {
  stream: OutputStream;
  data: string;
  chunkIndex: number;
}

export interface RunOptions extends CallOptions {
  env?: Record<string, string>;
  /** /workspace (default) or a directory below it. */
  workdir?: string;
  /** Seconds the command may run (default 60). */
  timeoutSeconds?: number;
  /** Bytes piped to standard input. */
  stdin?: Uint8Array | string;
  /** Called with live output, in order, as the server releases it. */
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
}

export interface RunResult {
  runId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  oomKilled: boolean;
  timedOut: boolean;
  /** Why the sandbox could not run the command at all (`exitCode` is then -1); a command that ran and failed has none. */
  error?: string;
  /** True when the output callbacks received live output; false when they got the final output at the end. */
  streamed: boolean;
  /** What about the result needs attention (empty when nothing does); key on `kind`. */
  notices: Notice[];
}

/** One command of a batch. Its env is added to the batch's; workdir and timeout replace the batch's. */
export interface BatchCommand {
  command: string[] | string;
  /** A label, unique in the batch. */
  name?: string;
  env?: Record<string, string>;
  workdir?: string;
  timeoutSeconds?: number;
  stdin?: Uint8Array | string;
}

export interface RunBatchOptions extends CallOptions {
  env?: Record<string, string>;
  workdir?: string;
  /** Seconds each command may run (default 60). */
  timeoutSeconds?: number;
  /** At most this many at once (default the box's: 2 per vCPU, at most 16). */
  maxParallel?: number;
  /** Start no further command after one failed. */
  failFast?: boolean;
  /** Keep the last bytes of each stream. */
  tailBytes?: number;
  /** false: answer as soon as every command is recorded; read the batch with `batch()`. */
  wait?: boolean;
}

export interface BatchReadOptions extends CallOptions {
  /** Seconds the read waits for every command to end (at most 50). */
  waitSeconds?: number;
  tailBytes?: number;
}

/** What the server tells about how something ran (the account notices' shape). */
/**
 * A notice of a result (https://sandscale.dev/docs/reference/api/sandboxes, the account notices' shape): its `id`, a stable
 * `kind` to key on, one `message` for a person, a `severity`, and the kind's own fields beside them
 * (`action`, `host`, `seconds_left`, ...).
 */
export interface Notice {
  id: string;
  kind: string;
  severity: 'info' | 'warning' | 'critical' | string;
  message: string;
  command?: string;
  url?: string;
  /** What to do, in one sentence. */
  action?: string;
  [field: string]: unknown;
}

export interface BatchCommandResult {
  index: number;
  name?: string;
  runId: string;
  /** queued, running, completed, failed, timed_out, oom_killed, killed, refused or not_started. */
  status: string;
  finished: boolean;
  exitCode?: number;
  durationMs: number;
  oomKilled: boolean;
  timedOut: boolean;
  outputAvailable: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  error?: string;
  reason?: string;
}

export interface BatchResult {
  batchId: string;
  instanceId: string;
  finished: boolean;
  parallel: number;
  total: number;
  succeeded: number;
  failed: number;
  notStarted: number;
  running: number;
  queued: number;
  results: BatchCommandResult[];
  notices: Notice[];
}

export interface FileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
}

export interface Snapshot extends Regional {
  id: string;
  instanceId: string;
  status: 'creating' | 'ready' | 'failed' | string;
  label: string;
  sizeBytes: number;
  sha256?: string;
  createdAt?: Date;
  expiresAt?: Date;
  failure?: string;
  raw: Record<string, unknown>;
}

/** A persistent volume: versioned contents kept between sandboxes, in one region. */
export interface Volume extends Regional {
  id: string;
  name: string;
  status: 'ready' | 'deleting' | 'deleted' | string;
  /** The committed version (0 for an empty volume). */
  version: number;
  sizeBytes: number;
  maxBytes: number;
  sha256?: string;
  createdBy: string;
  createdAt?: Date;
  updatedAt?: Date;
  /** The sandbox holding the read-write attachment, when one does. */
  writerInstanceId?: string;
  /** How many read-only attachments there are. */
  readers: number;
  raw: Record<string, unknown>;
}

export interface CreateVolumeOptions extends CallOptions {
  /** The largest the volume may grow to; the server's default when left out. */
  maxBytes?: number;
}

export type VolumeMode = 'rw' | 'ro';

/** A volume attached to a sandbox. */
export interface VolumeAttachment {
  id: string;
  volumeId: string;
  volumeName: string;
  instanceId: string;
  mode: VolumeMode | string;
  mountPath: string;
  /** The volume version the attachment started from. */
  baseVersion: number;
  attachedBy: string;
  attachedAt?: Date;
  raw: Record<string, unknown>;
}

export interface AttachVolumeOptions extends CallOptions {
  volumeId: string;
  /** Absolute directory in the sandbox, e.g. /data/deps. */
  mountPath: string;
  /** 'rw' (default; one sandbox at a time) or 'ro' (never written back). */
  mode?: VolumeMode;
}

export interface DetachVolumeOptions extends CallOptions {
  /** A read-write attachment is committed first unless this is false. */
  commit?: boolean;
}

export type CacheEcosystem = 'npm' | 'pip' | 'cargo' | 'gomod';

export interface CacheOptions extends CallOptions {
  ecosystem: CacheEcosystem | string;
  /** Absolute lockfile path in the sandbox; the server reads it and computes the key itself. */
  lockfile: string;
  /** The cache directory in the sandbox (default: the ecosystem's). */
  path?: string;
}

/** The answer of a cache restore or save. */
export interface CacheResult {
  cacheId?: string;
  key: string;
  ecosystem: string;
  path: string;
  /** Restore: a cache entry was found and unpacked. */
  hit: boolean;
  /** Save: a new entry was written. */
  saved: boolean;
  /** An entry for the key exists (a save never overwrites it). */
  exists: boolean;
  sizeBytes: number;
  raw: Record<string, unknown>;
}

/** A dependency cache entry of the organization. */
export interface DependencyCache extends Regional {
  id: string;
  ecosystem: string;
  key: string;
  lockfileName: string;
  path: string;
  status: string;
  sizeBytes: number;
  createdBy: string;
  createdAt?: Date;
  lastUsedAt?: Date;
  expiresAt?: Date;
  raw: Record<string, unknown>;
}

/** A Keystone Vault value re-granted to every child of a fork: variable `name` gets `field` of the secret at `path`. */
export interface VaultEnvRef {
  name: string;
  path: string;
  field: string;
}

/** Options of `sandboxes.fork`. */
export interface ForkOptions {
  /** How many sandboxes to fork (the plan and the deployment bound it; the server decides). */
  count: number;
  /** Each child's lifetime in seconds (default: the parent's). */
  timeoutSeconds?: number;
  /**
   * Re-grants the parent's Keystone Vault variables, exactly those: a fork copies the parent's
   * memory, so a parent that was given Vault values forks only with them re-granted (409
   * fork_secrets_not_regranted otherwise).
   */
  vaultEnv?: VaultEnvRef[];
  /**
   * Forks it for a teammate (their user ID or email): the children are theirs. Requires
   * `copyAcknowledged`; refused with `vaultEnv` and for a parent holding Vault values.
   */
  forUser?: string;
  /** Must be true with `forUser`: the sandbox's files and environment variables are copied as they are. */
  copyAcknowledged?: boolean;
}

/** The teammate a fork was for. */
export interface ForkPerson {
  userId: string;
  /** Display name, else email. */
  label: string;
}

/** One child of a fork. */
export interface ForkChild {
  id: string;
  status: 'running' | 'failed' | string;
  error?: string;
}

/** A fork of a running sandbox into N sandboxes. */
export interface Fork extends Regional {
  id: string;
  parentId: string;
  status: 'forking' | 'done' | 'partial' | 'failed' | string;
  requested: number;
  started: number;
  children: ForkChild[];
  /** The teammate the children belong to; absent when they are the caller's own. */
  forUser?: ForkPerson;
  /** How long the fork stopped the parent (answer of the fork only). */
  parentStoppedMs?: number;
  /** What the caller should know, such as that each child holds a copy of the parent's environment. */
  notices: ForkNotice[];
  createdAt?: Date;
  raw: Record<string, unknown>;
}

/** One notice of a fork answer. */
export interface ForkNotice {
  code: string;
  message: string;
}
