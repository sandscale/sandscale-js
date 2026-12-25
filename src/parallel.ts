// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Parallel work: many boxes in one call, one command on many boxes, one
// wait for many runs and tests split across forked boxes. Every method composes the per-box
// routes, called as you: the server decides each box and each run on its own (a box or a run you
// may not use is that row's refusal, never the whole call's) and every limit is the server's.

import { SandscaleError } from './errors.js';
import { enc, type CallOptions, type Transport } from './http.js';
import { toQueuedStart, type Sandboxes } from './sandboxes.js';
import type { TestResults } from './sandboxes.js';
import type { CreateSandboxOptions, QueuedStart } from './types.js';

type Raw = Record<string, unknown>;

const ENDED_STATES = new Set(['started', 'failed', 'cancelled', 'expired']);

export interface CreateManyOptions extends Omit<CreateSandboxOptions, 'queue' | 'priority'> {
  /** How many (1 to 500; the server's bound). */
  count: number;
  /** How long to wait for the starts to end (default 0: answer at once). */
  waitSeconds?: number;
}

export interface CreateManyResult {
  batchId: string;
  starts: QueuedStart[];
  /** Starts per state. */
  states: Record<string, number>;
  /** The sandboxes started so far. */
  sandboxIds: string[];
  /** Whether a start still waits (call `batch` again to follow it). */
  waiting: boolean;
}

export interface FanOutTarget {
  sandboxId: string;
  command: string;
}

export interface FanOutOptions extends CallOptions {
  workdir?: string;
  env?: Record<string, string>;
  timeoutSeconds?: number;
  /** How long to wait for the commands (default 0: answer the run ids at once). */
  waitSeconds?: number;
  /** How much of the end of each stream to keep (default 4096). */
  tailBytes?: number;
  /** Each command's inbox notice threshold (`RunOptions.notifyAfterSeconds`). */
  notifyAfterSeconds?: number;
}

export interface WaitRunsOptions extends CallOptions {
  /** Return as soon as one ended (default: wait for all). */
  any?: boolean;
  /** Default 50. */
  waitSeconds?: number;
  tailBytes?: number;
}

export interface BoxRun {
  sandboxId?: string;
  runId?: string;
  command?: string;
  /**
   * completed, failed or killed once ended; running while it runs; refused when it never started
   * (`error` is the server's refusal: not found for a box you may not use); unreadable for a run
   * id you may not read.
   */
  status: string;
  finished: boolean;
  exitCode?: number;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
  error?: SandscaleError;
}

export interface RunsResult {
  runs: BoxRun[];
  passed: number;
  failed: number;
  refused: number;
  /** The run ids still running: `waitRuns` them. */
  running: string[];
}

export interface ShardOptions extends CallOptions {
  /** How many boxes run the tests (2 to 16): the box itself and shards-1 forks of it. */
  shards: number;
  /** The units to split (packages, files or test names), dealt round robin in sorted order. */
  tests: string[];
  /** Runs one shard: `{tests}` is its tests, each quoted for the shell, `{shard}` its number. */
  command: string;
  workdir?: string;
  timeoutSeconds?: number;
  waitSeconds?: number;
  /** Keep the forked boxes (default: stopped once every shard ended; the box itself never is). */
  keepBoxes?: boolean;
  /** Each shard's inbox notice threshold (`RunOptions.notifyAfterSeconds`). */
  notifyAfterSeconds?: number;
}

export interface Shard {
  index: number;
  sandboxId: string;
  tests: string[];
  run: BoxRun;
  /** The run's output read as a test report, when the server could read one. */
  results?: TestResults;
}

export interface ShardResult {
  /** The fork's id; empty when the box's host had no room for forks and the shards ran on separate boxes. */
  forkId: string;
  shards: Shard[];
  /** Every shard ended with exit code 0. */
  passed: boolean;
}

function invalid(message: string): SandscaleError {
  return new SandscaleError(400, 'invalid_arguments', message);
}

function passed(r: BoxRun): boolean {
  return r.finished && r.exitCode === 0 && r.status !== 'refused' && r.status !== 'unreadable';
}

function summarize(runs: BoxRun[]): RunsResult {
  const out: RunsResult = { runs, passed: 0, failed: 0, refused: 0, running: [] };
  for (const r of runs) {
    if (!r.finished) {
      if (r.runId) out.running.push(r.runId);
    } else if (r.status === 'refused' || r.status === 'unreadable') out.refused++;
    else if (passed(r)) out.passed++;
    else out.failed++;
  }
  return out;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

function asError(e: unknown): SandscaleError {
  return e instanceof SandscaleError ? e : new SandscaleError(0, 'error', String(e));
}

/** Parallel work over many sandboxes (`sandscale.parallel`). */
/** How often shard tests' fallback reads its snapshot and batch, and how long it may take in all. */
const SHARD_PREP_POLL_MS = 2_000;
const SHARD_PREP_LIMIT_MS = 15 * 60_000;

export class Parallel {
  constructor(
    private readonly t: Transport,
    private readonly sandboxes: Sandboxes,
  ) {}

  /** Reads one queued start (to follow `sandboxes.create({ queue: true })`). */
  async queuedStart(entryId: string, options: CallOptions = {}): Promise<QueuedStart> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/queue/${enc(entryId)}`, region: options.region, signal: options.signal });
    return toQueuedStart(raw);
  }

  /**
   * Starts `count` sandboxes of one request through the start queue (a batch: what fits starts at
   * once, the rest waits for a box to end; decided like one start) and waits up to `waitSeconds`.
   */
  async createMany(options: CreateManyOptions): Promise<CreateManyResult> {
    if (!(options.count >= 1)) throw invalid('count must be at least 1');
    const body: Raw = { count: options.count };
    const fields: [string, unknown][] = [
      ['template_id', options.template],
      ['snapshot_id', options.snapshotId],
      ['cpu_count', options.cpuCount],
      ['mem_mb', options.memoryMb],
      ['disk_mb', options.diskMb],
      ['ttl_seconds', options.timeoutSeconds],
      ['network', options.network],
      ['image', options.image],
      ['runtime', options.runtime],
      ['environment_id', options.environmentId],
      ['env', options.env],
      ['vault_env', options.vaultEnv],
      ['command', options.command],
      ['name', options.name],
      ['labels', options.labels],
      ['metadata', options.metadata],
    ];
    for (const [k, v] of fields) if (v !== undefined) body[k] = v;
    const raw = await this.t.request<Raw>({
      method: 'POST',
      path: '/api/v1/sandbox/batches',
      json: body,
      idempotencyKey: options.idempotencyKey,
      region: options.region,
      signal: options.signal,
    });
    const batchId = String(raw.batch_id ?? '');
    let res = toBatch(batchId, raw);
    let budget = (options.waitSeconds ?? 0) * 1000;
    let pause = 500;
    while (res.waiting && budget >= pause) {
      await this.t.sleep(pause);
      budget -= pause;
      pause = Math.min(pause * 2, 3000);
      res = await this.batch(batchId, options);
    }
    return res;
  }

  /** Reads a batch's starts (to follow `createMany`). */
  async batch(batchId: string, options: CallOptions = {}): Promise<CreateManyResult> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/batches/${enc(batchId)}`, region: options.region, signal: options.signal });
    return toBatch(batchId, raw);
  }

  /**
   * Starts one command on each box without waiting, then waits once for all of them up to
   * `waitSeconds`. Each start is the box's own exec as you: a box you may not use, or that a
   * limit refuses, is that row's refusal and the others run.
   */
  async fanOut(targets: FanOutTarget[], options: FanOutOptions = {}): Promise<RunsResult> {
    if (targets.length < 1 || targets.length > 64) throw invalid('fanOut takes 1 to 64 boxes');
    const runs: BoxRun[] = [];
    for (const t of targets) {
      try {
        const h = await this.sandboxes.startCommand(t.sandboxId, t.command, {
          workdir: options.workdir,
          env: options.env,
          timeoutSeconds: options.timeoutSeconds,
          notifyAfterSeconds: options.notifyAfterSeconds,
          region: options.region,
          signal: options.signal,
        });
        runs.push({ sandboxId: t.sandboxId, command: t.command, runId: h.runId, status: 'running', finished: false });
      } catch (e) {
        if (options.signal?.aborted) throw e;
        runs.push({ sandboxId: t.sandboxId, command: t.command, status: 'refused', finished: true, error: asError(e) });
      }
    }
    if ((options.waitSeconds ?? 0) > 0) await this.waitRows(runs, false, options.waitSeconds! * 1000, options);
    return summarize(runs);
  }

  /** Runs one command on every box (`fanOut` with the same command). */
  fanOutCommand(sandboxIds: string[], command: string, options: FanOutOptions = {}): Promise<RunsResult> {
    return this.fanOut(
      sandboxIds.map((sandboxId) => ({ sandboxId, command })),
      options,
    );
  }

  /** Waits for many runs at once (all, or the first to end) and reads the end of each one's output. */
  async waitRuns(runIds: string[], options: WaitRunsOptions = {}): Promise<RunsResult> {
    if (runIds.length < 1 || runIds.length > 64) throw invalid('waitRuns takes 1 to 64 run ids');
    const runs: BoxRun[] = runIds.map((runId) => ({ runId, status: 'running', finished: false }));
    await this.waitRows(runs, options.any === true, (options.waitSeconds ?? 50) * 1000, options);
    return summarize(runs);
  }

  /**
   * Forks the prepared box into shards-1 copies (your own box only: the server refuses a fork of
   * anyone else's), runs each shard's tests on its box and waits for all of them.
   */
  async shardTests(sandboxId: string, options: ShardOptions): Promise<ShardResult> {
    const n = options.shards;
    if (!(n >= 2 && n <= 16)) throw invalid('shards is 2 to 16');
    if (options.tests.length < n || !options.command.includes('{tests}')) throw invalid('give at least one test per shard and a command with {tests}');
    const call = { region: options.region, signal: options.signal };
    const boxes = [sandboxId];
    let forkId = '';
    try {
      const fork = await this.sandboxes.fork(sandboxId, { count: n - 1, ...call });
      forkId = fork.id;
      boxes.push(...fork.children.filter((c) => c.id && !c.error).map((c) => c.id));
    } catch (e) {
      // The box's host has no room for forks: separate boxes from a snapshot of it.
      if (!(e instanceof SandscaleError) || (e.code !== 'provisioner_unavailable' && e.code !== 'fork_host_memory_busy')) throw e;
      boxes.push(...(await this.separateBoxes(sandboxId, n - 1, call)));
    }
    if (boxes.length < n) {
      await this.stopAll(boxes.slice(1), call);
      throw new SandscaleError(502, 'fork_incomplete', `${boxes.length - 1} of ${n - 1} extra boxes started`);
    }
    const shards: Shard[] = boxes.map((id, index) => ({ index, sandboxId: id, tests: [], run: { status: 'running', finished: false } }));
    [...options.tests].sort().forEach((t, i) => shards[i % n].tests.push(t));
    const targets = shards.map((s) => ({
      sandboxId: s.sandboxId,
      command: options.command.split('{tests}').join(s.tests.map(shellQuote).join(' ')).split('{shard}').join(String(s.index)),
    }));
    const runs = await this.fanOut(targets, { workdir: options.workdir, timeoutSeconds: options.timeoutSeconds, notifyAfterSeconds: options.notifyAfterSeconds, waitSeconds: Math.max(options.waitSeconds ?? 0, 1), ...call });
    for (const s of shards) {
      s.run = runs.runs[s.index];
      if (s.run.finished && s.run.runId) {
        s.results = await this.sandboxes.runTestResults(s.run.runId, call).catch(() => undefined);
      }
    }
    if (!options.keepBoxes && runs.running.length === 0) await this.stopAll(boxes.slice(1), call);
    return { forkId, shards, passed: shards.every((s) => passed(s.run)) };
  }

  /**
   * Starts `count` boxes from a snapshot of box `id`, with its size and network, for shards its
   * host has no room to fork (sandscale/technical-issue #26). The snapshot is deleted once the
   * boxes started.
   */
  private async separateBoxes(id: string, count: number, call: CallOptions): Promise<string[]> {
    const req = { region: call.region, signal: call.signal };
    let snap = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/sandbox/instances/${enc(id)}/snapshot`, json: { label: 'shard tests' }, timeoutMs: SHARD_PREP_LIMIT_MS, ...req });
    const snapId = String(snap.id ?? '');
    if (!snapId) throw new SandscaleError(502, 'snapshot_unreadable', 'the snapshot of the prepared box answered no id');
    const deadline = Date.now() + SHARD_PREP_LIMIT_MS;
    try {
      while (snap.status !== 'ready') {
        if (snap.status && snap.status !== 'creating') {
          throw new SandscaleError(409, 'snapshot_failed', `the snapshot of the prepared box ${String(snap.status)}, so no separate boxes were started`);
        }
        if (Date.now() > deadline) throw new SandscaleError(504, 'snapshot_timeout', 'the snapshot of the prepared box did not finish in time');
        await this.t.sleep(SHARD_PREP_POLL_MS);
        snap = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/snapshots/${enc(snapId)}`, ...req });
      }
      const box = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/instances/${enc(id)}`, ...req });
      const body: Raw = { snapshot_id: snapId, count };
      if (typeof box.cpu_count === 'number' && box.cpu_count > 0) body.cpu_count = box.cpu_count;
      if (typeof box.mem_mb === 'number' && box.mem_mb > 0) body.mem_mb = box.mem_mb;
      if (typeof box.network === 'string' && box.network && box.network !== 'none') body.network = box.network;
      let batch = await this.t.request<Raw>({ method: 'POST', path: '/api/v1/sandbox/batches', json: body, timeoutMs: SHARD_PREP_LIMIT_MS, ...req });
      const batchId = String(batch.batch_id ?? '');
      for (;;) {
        const starts = Array.isArray(batch.starts) ? (batch.starts as Raw[]) : [];
        const pending = starts.some((e) => e.state === 'queued' || e.state === 'dispatching');
        if (!pending || !batchId) {
          return starts.filter((e) => e.state === 'started').map((e) => String(e.instance_id ?? e.sandbox_id ?? '')).filter((v) => v);
        }
        if (Date.now() > deadline) throw new SandscaleError(504, 'batch_timeout', 'the separate boxes did not start in time');
        await this.t.sleep(SHARD_PREP_POLL_MS);
        batch = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/batches/${enc(batchId)}`, ...req });
      }
    } finally {
      await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/snapshots/${enc(snapId)}`, ...req }).catch(() => undefined);
    }
  }

  private async stopAll(ids: string[], options: CallOptions): Promise<void> {
    for (const id of ids) await this.sandboxes.stop(id, options).catch(() => undefined);
  }

  private async waitRows(rows: BoxRun[], any: boolean, budgetMs: number, options: CallOptions & { tailBytes?: number }): Promise<void> {
    const tail = options.tailBytes ?? 4096;
    let pause = 500;
    for (;;) {
      let ended = 0;
      let pending = 0;
      for (const r of rows) {
        if (r.finished || !r.runId) continue;
        let st: Raw;
        try {
          st = await this.sandboxes.getRun(r.runId, options);
        } catch (e) {
          if (options.signal?.aborted) throw e;
          Object.assign(r, { status: 'unreadable', finished: true, error: asError(e) });
          ended++;
          continue;
        }
        r.sandboxId ??= (st.instance_id as string) || undefined;
        if (!st.finished_at && !st.ended_at) {
          pending++;
          continue;
        }
        await this.readEnded(r, tail, options);
        ended++;
      }
      if (pending === 0 || (any && ended > 0) || budgetMs < pause) return;
      await this.t.sleep(pause);
      budgetMs -= pause;
      pause = Math.min(pause * 2, 3000);
    }
  }

  private async readEnded(r: BoxRun, tail: number, options: CallOptions): Promise<void> {
    r.finished = true;
    try {
      const o = await this.t.request<Raw>({
        method: 'GET',
        path: `/api/v1/sandbox/runs/${enc(r.runId!)}/output`,
        query: { tail_bytes: tail },
        region: options.region,
        signal: options.signal,
      });
      r.status = String(o.status ?? '') || 'completed';
      if (typeof o.exit_code === 'number') r.exitCode = o.exit_code;
      r.timedOut = o.timed_out === true;
      r.stdout = (o.stdout as string) ?? '';
      r.stderr = (o.stderr as string) ?? '';
    } catch (e) {
      r.status = 'ended';
      r.error = asError(e);
    }
  }
}

function toBatch(batchId: string, raw: Raw): CreateManyResult {
  const starts = Array.isArray(raw.starts) ? (raw.starts as Raw[]).map(toQueuedStart) : [];
  const states: Record<string, number> = {};
  const sandboxIds: string[] = [];
  for (const s of starts) {
    states[s.state] = (states[s.state] ?? 0) + 1;
    if (s.sandboxId) sandboxIds.push(s.sandboxId);
  }
  return { batchId, starts, states, sandboxIds, waiting: starts.some((s) => !ENDED_STATES.has(s.state)) };
}
