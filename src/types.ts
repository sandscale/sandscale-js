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

/** The scopes of `sandboxes.computeActivity`. */
export type ComputeActivityScope = 'me' | 'organization';

/** One kind of compute action and the filter group it belongs to. */
export interface ComputeKind {
  kind: string;
  group: string;
  label: string;
}

/** One UTC day of a compute activity group. */
export interface ComputeActivityDay {
  /** YYYY-MM-DD, UTC. */
  date: string;
  count: number;
  /** The day's actions per kind. */
  kinds: Record<string, number>;
  vcpuHours: number;
  /** The server's tooltip words without the date, for example `12 sandbox commands, 1.4 vCPU-hours`. */
  summary: string;
}

/** One filter of the Sandscale console (all, sandboxes, workspaces, workstations, build_hosts). */
export interface ComputeActivityGroup {
  id: 'all' | 'sandboxes' | 'workspaces' | 'workstations' | 'build_hosts';
  label: string;
  total: number;
  vcpuHours: number;
  /** The server's subtitle, for example `12 compute actions in the last year, by you`. */
  headline: string;
  /** The day with the most actions; undefined when there is none. */
  busiest?: { date: string; count: number; text: string };
  /** The days with an action or vCPU-hours, oldest first. */
  days: ComputeActivityDay[];
}

/**
 * What you did on Sandscale compute per UTC day (`sandboxes.computeActivity`). The server decides
 * every count and every word; a client only shows them.
 */
export interface ComputeActivity extends Regional {
  /** The first and last UTC day counted (YYYY-MM-DD); `to` is today. */
  from: string;
  to: string;
  /** Whose activity this is, and the scopes the caller may ask for. */
  scope: ComputeActivityScope;
  scopes: ComputeActivityScope[];
  kinds: ComputeKind[];
  /** The filters in display order; the first is `all`. */
  groups: ComputeActivityGroup[];
}

/** A host added to one sandbox's network allowlist (`sandboxes.network`). */
export interface SandboxNetworkAddition {
  host: string;
  /** The person it was added by or for (the sandbox's person). */
  personId: string;
  /** The agent that added it (its OAuth client or kind); undefined for a person. */
  agent?: string;
  /** The parent sandbox's addition a fork child's copy came from. */
  copiedFrom?: string;
  createdAt?: Date;
  appliedAt?: Date;
  /** Whether it is in the sandbox's egress proxy now. */
  inForce: boolean;
}

/** What one sandbox's network reaches and how hosts are added to it (`sandboxes.network`). */
export interface SandboxNetwork extends Regional {
  sandboxId: string;
  /** none, allowlist, full or environment; only an allowlist sandbox takes added hosts. */
  mode: string;
  canAdd: boolean;
  /** Why hosts cannot be added now, and what to do instead. */
  reason?: string;
  organizationHosts: string[];
  added: SandboxNetworkAddition[];
  hostsInForce: string[];
  howToAdd?: string;
  maxAddedHosts?: number;
}

/** The answer of `sandboxes.addHosts`. */
export interface AddHostsResult extends Regional {
  added: string[];
  alreadyInForce: string[];
  /** Hosts never added (an address, a port, an internal or reserved name), with the reason. */
  refused: { host: string; code: string; reason: string }[];
  /** False when the hosts are recorded but put in force at the sandbox's next resume. */
  applied: boolean;
  notices: Notice[];
  network?: SandboxNetwork;
}

export interface SandboxActivityOptions extends CallOptions {
  /** UTC days ending today, 1 to 371; the server's default is 365. */
  days?: number;
}

export interface ComputeActivityOptions extends CallOptions {
  /** UTC days ending today, 1 to 371; the server's default is 365. */
  days?: number;
  /** `me` (the default) or `organization` (Owners and Administrators; a Member gets `forbidden`). */
  scope?: ComputeActivityScope;
}

export interface CreateSandboxOptions extends CallOptions {
  /**
   * Makes the start safe to retry: the same key starts one sandbox (the server stores it per
   * organization), and a connection error or a 429, 502, 503 or 504 is retried automatically.
   * Left out, a key of this call's own is sent, the same on every retry of it.
   */
  idempotencyKey?: string;
  /**
   * A start from a snapshot whose `/workspace` is still being restored answers `restoring`;
   * `create` then waits until the box is `running` (default true). With `false` it returns the
   * `restoring` box at once: commands sent to it wait for the restore.
   */
  wait?: boolean;
  /** How long `create` waits for a restore, in seconds (default 1800). */
  waitTimeoutSeconds?: number;
  /** A template id of the organization, or a built-in (`BUILTIN_TEMPLATES`: builtin:base, builtin:python, builtin:node, builtin:go, builtin:go-postgres, builtin:docker, builtin:java, builtin:rust, builtin:ruby, builtin:php, builtin:dotnet, builtin:datascience, builtin:postgres, builtin:redis, builtin:mysql, builtin:minimal, builtin:browser (at least 1024 MB), builtin:desktop (at least 2048 MB)). */
  template?: string;
  /** Start from a snapshot instead. */
  snapshotId?: string;
  /**
   * Start with a repository checked out: a repository of one of the organization's source
   * connections, `owner/name` for GitHub or a GitLab project path such as `group/sub/app`. The
   * server clones it in the sandbox and no provider token reaches the sandbox or this SDK; the
   * answer's `repo` says where it is. A repository no connection covers is refused with 404
   * `repository_not_covered` and nothing is started.
   */
  repo?: string;
  /** The branch, tag or commit to check out with `repo`; left out is the default branch. */
  ref?: string;
  /**
   * With `repo`, restore the organization's dependency caches for the lockfiles in the checkout
   * (`repo.caches`, each restored entry with `savedBy`). Off unless asked: an entry is whatever a
   * member of the organization saved first under the lockfile's key, so restoring it trusts
   * that member's files. Without `repo` the server refuses the start (400 `invalid_request`).
   */
  caches?: boolean;
  /** Size; with a template, nonzero values must match it (the server checks). */
  cpuCount?: number;
  memoryMb?: number;
  diskMb?: number;
  /** Seconds until the sandbox stops (server default 3600, at most 86400). */
  timeoutSeconds?: number;
  /** Network mode: `none` (default), `allowlist` (the organization's egress allowlist and presets) or `open_web` (any public host on ports 80 and 443 within the plan's limits; Pro and up where offered: `capabilities().limits.openWeb` says if it is now). */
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
  /**
   * Asks that a start the plan's concurrent boxes, the region's capacity or the fair share holds
   * back waits in the start queue instead of being refused (the server decides which limits
   * queue). The answer is then a sandbox with status `queued`, no id and `queued` set: follow it
   * with `parallel.queuedStart`.
   */
  queue?: boolean;
  /** Orders the organization's own queue: 0 to 9, higher first. */
  priority?: number;
  /**
   * Joins the sandbox to its private network when it starts (placed on the worker of the network's
   * running boxes; it waits in the start queue when that worker is full).
   */
  privateNetwork?: boolean;
  /** What the sandbox offers on its private network (at most 16, each a name and a port). */
  services?: { name: string; port: number }[];
}

/**
 * Many sandboxes from one snapshot (`sandboxes.createMany`): the snapshot, or a template made from
 * one, how many (1 to 64) and the start fields every box shares. The request starts the boxes
 * itself and nothing waits in the queue; a box the server refuses is listed `failed` with its
 * code. Environment variables, Vault values, a cloud environment and a repository cannot be
 * batched (the server refuses them with `start_not_queueable`).
 */
export interface CreateManyOptions extends CallOptions {
  /** The snapshot every box starts from. */
  snapshotId?: string;
  /** A template made from a snapshot, instead of `snapshotId`. */
  template?: string;
  /** How many sandboxes to start, 1 to 64. */
  count: number;
  /** The same key starts the batch once; left out, a key of this call's own is sent (the same on every retry). */
  idempotencyKey?: string;
  /**
   * A batch answers within about 20 seconds; when its boxes are still starting (`complete`
   * false), `createMany` reads the batch until every box started or failed (default true).
   */
  wait?: boolean;
  /** How long `createMany` waits for the batch, in seconds (default 1800). */
  waitTimeoutSeconds?: number;
  cpuCount?: number;
  memoryMb?: number;
  diskMb?: number;
  /** Seconds until each sandbox stops. */
  timeoutSeconds?: number;
  /** `none` (default) or `allowlist`. */
  network?: string;
  image?: string;
  command?: string[];
  /** Given to each box with its number: `name-1`, `name-2` and so on. */
  name?: string;
  labels?: Record<string, string>;
  metadata?: Record<string, string>;
}

/** One box of a batch from a snapshot. */
export interface BatchStart {
  /** The start's id (a queue entry), never a sandbox's. */
  startId: string;
  /** The sandbox it started; undefined when it failed. */
  sandboxId?: string;
  /** `started`, `failed`, or `dispatching` while the batch is still starting it (no box yet). */
  state: 'started' | 'failed' | 'dispatching' | string;
  /** Why a failed box was refused: `plan_limit`, `cell_capacity`, `snapshot_not_ready`, ... */
  errorCode?: string;
  errorMessage?: string;
  /** `warm` or `cold` when the server reports how the box started. */
  start?: 'warm' | 'cold' | string;
}

/** The answer of a batch from a snapshot. */
export interface SnapshotBatch extends Regional {
  batchId: string;
  count: number;
  /** Starts of the organization waiting in the queue (none of this batch's). */
  depth: number;
  snapshotId: string;
  started: number;
  failed: number;
  /** Starts still dispatching when the answer was given (0 once complete). */
  starting: number;
  /** False when the batch was still starting boxes when it answered (`wait: false`). */
  complete: boolean;
  /** Every box in the batch's order. */
  starts: BatchStart[];
  /** The sandboxes started, in the batch's order. */
  sandboxIds: string[];
}

/** One Sandscale Vault value of a sandbox's environment: variable `name` gets `field` of the secret at `path`. */
export interface VaultEnvRef {
  name: string;
  path: string;
  field: string;
}

export interface Sandbox extends Regional {
  id: string;
  /**
   * pending, running, `restoring` (started from a snapshot, `/workspace` not restored yet: commands
   * wait for it), paused, terminated, failed, ...
   */
  status: 'running' | 'restoring' | (string & {});
  /** The snapshot restore of a box that is `restoring`. */
  restore?: { snapshotId: string; startedAt?: Date };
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
  /** The start in the start queue when `create` asked to queue and the server held it back. */
  queued?: QueuedStart;
  /**
   * In a start's answer, how the sandbox came to be: `warm` when one started ahead for this
   * organization was handed over, `cold` when it was booted for this call.
   */
  start?: 'warm' | 'cold';
  /** In a start's answer, the checkout of a start that named `repo`. */
  repo?: RepoCheckout;
  /** The server's full answer. */
  raw: Record<string, unknown>;
}

/** One start in the start queue. */
export interface QueuedStart {
  id: string;
  batchId?: string;
  priority: number;
  /** queued, dispatching, started, failed, cancelled or expired. */
  state: string;
  /** plan_limit, cell_capacity or fair_share while it waits. */
  waitReason?: string;
  waitDetail?: string;
  /** How many of the organization's waiting starts go first (0: next). */
  position?: number;
  waitedSeconds: number;
  /** The sandbox once started. */
  sandboxId?: string;
  errorCode?: string;
  errorMessage?: string;
}

/** What a start that named a repository checked out, and where. */
export interface RepoCheckout {
  repository: string;
  /** The ref the start named; undefined for the default branch. */
  ref?: string;
  /** The commit checked out. */
  commit?: string;
  /** The checkout's directory in the sandbox. */
  dir: string;
  /** The sandbox's git grant of the repository: later fetches and pushes go through it. */
  grantId?: string;
  /** What the grant allows: `read` or `read_write`. */
  mode?: string;
  /** How long the clone took on the server's clock, in milliseconds. */
  cloneMs: number;
  /**
   * The organization's dependency caches looked up for the checkout, one per lockfile found;
   * empty unless the start asked for them (`caches: true`).
   */
  caches: RepoCacheResult[];
}

/** One dependency cache looked up for a checkout. */
export interface RepoCacheResult {
  ecosystem: string;
  lockfile: string;
  status: 'restored' | 'miss' | 'skipped' | (string & {});
  /** Why a cache was skipped. */
  reason?: string;
  /** On a restored entry, the user ID of the member of the organization who saved it. */
  savedBy?: string;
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
  /**
   * Tell your inbox (console and the MCP `sandscale_inbox`) when the command ends if it ran at
   * least this long: left out, the server's default (600); 0 never; otherwise 60 to 86400 (the
   * server refuses other values).
   */
  notifyAfterSeconds?: number;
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
  /**
   * True when output reached the callbacks while the command still ran (at least 250 ms before its
   * end); false when it all arrived with the end (a server or proxy that held the stream, a command
   * that printed only as it ended or printed nothing) or the server answered with the finished result.
   */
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
 * A notice of a result: its `id`, a stable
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
  /** Restore: on a hit, the user ID of the member of the organization who saved the entry. */
  savedBy?: string;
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
  /** Children join the parent's private network unless this is false. */
  privateNetwork?: boolean;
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
