// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Code mode: a
// script runs on the server against the caller's typed API as a task; search runs a script over
// the API's description. The server confines, journals and decides every call the script makes;
// the SDK only starts, reads and waits for tasks.

import { SandscaleError, type ErrorExtra } from './errors.js';
import { enc, type CallOptions, type Transport } from './http.js';

/** A task's state. `succeeded` and `failed` are final. */
export type TaskState = 'running' | 'awaiting_approval' | 'succeeded' | 'failed';

/** One line the script wrote with `console.log` and friends. */
export interface ConsoleLine {
  level: string;
  text: string;
}

/** The API refusal that failed a script, as the server sent it. */
export interface TaskApiError {
  code: string;
  message: string;
  status?: number;
  /** The next step the server names (the plan that lifts a limit, the template to use, when to retry). */
  next?: Record<string, unknown>;
  retry_after_seconds?: number;
}

/**
 * Why a task failed: `script_error`, `syntax_error`, `time_limit`, `cpu_limit`, `memory_limit`,
 * `journal_divergence`, `approval_rejected`, `approval_expired`, `worker_lost` or `worker_failed`.
 */
export interface TaskError {
  code: string;
  message: string;
  line?: number;
  column?: number;
  /** Set when an API call of the script was refused and the script did not catch it. */
  api_error?: TaskApiError;
}

/** The call a task waits on a person to approve. */
export interface PendingApproval {
  request_id: string;
  operation: string;
  seq: number;
}

/** A code mode task, as the server answers it. */
export interface Task {
  task_id: string;
  state: TaskState;
  run_id?: string;
  segments?: number;
  script_sha256?: string;
  /** The script's return value, when it succeeded. */
  result?: unknown;
  console?: ConsoleLine[];
  /** True when the console or the result was cut to the server's limit. */
  truncated?: boolean;
  error?: TaskError;
  pending_approval?: PendingApproval;
  created_at?: string;
  updated_at?: string;
  finished_at?: string;
}

/** The answer of a search script. */
export interface SearchResult {
  result?: unknown;
  console?: ConsoleLine[];
  truncated?: boolean;
}

/** The operations, or classes (`destructive`, `writes`), a script must ask a person about first. */
export interface CodePolicy {
  ask_first: string[];
}

export interface GetTaskOptions extends CallOptions {
  /** How long the server may hold the read for the task to change, 0 to 30 seconds. */
  waitSeconds?: number;
}

export interface WaitTaskOptions extends GetTaskOptions {
  /** Pause between reads, in milliseconds (default 500). */
  pollIntervalMs?: number;
  /** Give up after this many milliseconds (default: wait as long as it takes). */
  timeoutMs?: number;
  /**
   * Keep waiting while the task awaits a person's approval (reading the task resumes it once
   * approved). Default false: a task awaiting approval is returned as it is.
   */
  waitForApproval?: boolean;
}

export interface ExecuteOptions extends WaitTaskOptions {
  /** Sent as `Idempotency-Key`: the same key starts the task once however often it is sent. */
  idempotencyKey?: string;
}

const MAX_WAIT_SECONDS = 30;
const DEFAULT_POLL_MS = 500;

/** A task ended `failed`: `code` and `message` are the task's, `task` is the whole task. */
export class TaskFailedError extends SandscaleError {
  readonly task: Task;
  constructor(task: Task) {
    const error = task.error ?? { code: 'task_failed', message: 'the task failed' };
    const extra: ErrorExtra = { details: error };
    super(error.api_error?.status ?? 0, error.code, error.message, extra);
    this.task = task;
  }
  /** The script's position of the failure, when the server named one. */
  get line(): number | undefined {
    return this.task.error?.line;
  }
  get column(): number | undefined {
    return this.task.error?.column;
  }
  /** The API refusal that failed the script, when one did. */
  get apiError(): TaskApiError | undefined {
    return this.task.error?.api_error;
  }
  override get next(): Record<string, unknown> | undefined {
    return this.task.error?.api_error?.next;
  }
}

/** `tasks.wait` gave up before the task finished; `task` is the last read. */
export class TaskTimeoutError extends SandscaleError {
  readonly task: Task;
  constructor(task: Task) {
    super(0, 'task_wait_timeout', `task ${task.task_id} is still ${task.state}`, { details: { task_id: task.task_id, state: task.state } });
    this.task = task;
  }
}

function waitParam(waitSeconds: number | undefined): number | undefined {
  if (waitSeconds === undefined) return undefined;
  return Math.max(0, Math.min(MAX_WAIT_SECONDS, Math.floor(waitSeconds)));
}

function done(task: Task, waitForApproval: boolean): boolean {
  return task.state === 'succeeded' || task.state === 'failed' || (task.state === 'awaiting_approval' && !waitForApproval);
}

/** Code mode tasks: read one, or wait for it to finish. */
export class CodeTasks {
  constructor(private readonly transport: Transport) {}

  /** Reads a task. Only the person who started it can; any other id is 404 `not_found`. */
  get(taskId: string, options: GetTaskOptions = {}): Promise<Task> {
    return this.transport.request<Task>({
      method: 'GET',
      path: `/api/v1/sandbox/code/tasks/${enc(taskId)}`,
      query: { wait_seconds: waitParam(options.waitSeconds) },
      region: options.region,
      signal: options.signal,
    });
  }

  /**
   * Reads the task until it succeeds or fails (or awaits an approval, unless `waitForApproval`),
   * and returns it as it is: a failed task is returned, not thrown.
   */
  async wait(taskId: string, options: WaitTaskOptions = {}): Promise<Task> {
    const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
    const task = await this.get(taskId, { ...options, waitSeconds: this.waitFor(options, deadline) });
    return this.follow(task, options, deadline);
  }

  /** Follows a task already read until it is done. */
  async follow(task: Task, options: WaitTaskOptions = {}, deadline?: number): Promise<Task> {
    const waitForApproval = options.waitForApproval === true;
    const interval = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_MS);
    while (!done(task, waitForApproval)) {
      if (deadline !== undefined && Date.now() >= deadline) throw new TaskTimeoutError(task);
      options.signal?.throwIfAborted();
      if (interval > 0) await this.transport.sleep(interval);
      options.signal?.throwIfAborted();
      task = await this.get(task.task_id, { ...options, waitSeconds: this.waitFor(options, deadline) });
    }
    return task;
  }

  /** The server-side hold of one read: the option (default 30 s), never past the deadline. */
  private waitFor(options: GetTaskOptions, deadline?: number): number {
    let seconds = waitParam(options.waitSeconds) ?? MAX_WAIT_SECONDS;
    if (deadline !== undefined) seconds = Math.min(seconds, Math.max(0, Math.floor((deadline - Date.now()) / 1000)));
    return seconds;
  }
}

/** The organization's code mode policy: what a script must ask a person about first. */
export class CodePolicyService {
  constructor(private readonly transport: Transport) {}

  get(options: CallOptions = {}): Promise<CodePolicy> {
    return this.transport.request<CodePolicy>({ method: 'GET', path: '/api/v1/sandbox/code/policy', region: options.region, signal: options.signal });
  }

  /** Sets the operations or classes (`destructive`, `writes`) to ask about first; needs `sandboxes:write`. */
  set(askFirst: string[], options: CallOptions = {}): Promise<CodePolicy> {
    return this.transport.request<CodePolicy>({
      method: 'PUT',
      path: '/api/v1/sandbox/code/policy',
      json: { ask_first: askFirst },
      region: options.region,
      signal: options.signal,
    });
  }
}

/**
 * Starts a script as a task and waits for it: the task when it succeeded or awaits an approval
 * (unless `waitForApproval`); a failed task is thrown as a TaskFailedError carrying it.
 */
export async function execute(transport: Transport, tasks: CodeTasks, code: string, options: ExecuteOptions = {}): Promise<Task> {
  const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
  const wait = waitParam(options.waitSeconds);
  const response = await transport.fetchResponse({
    method: 'POST',
    path: '/api/v1/sandbox/code/tasks',
    json: wait === undefined ? { code } : { code, wait_seconds: wait },
    idempotencyKey: options.idempotencyKey,
    region: options.region,
    signal: options.signal,
  });
  let task = (await response.json()) as Task;
  // 200: finished within wait_seconds; 202: still running or awaiting an approval.
  if (response.status === 202 || !done(task, options.waitForApproval === true)) {
    task = await tasks.follow(task, options, deadline);
  }
  if (task.state === 'failed') throw new TaskFailedError(task);
  return task;
}

/** Runs a search script over the caller's typed API (`api.namespaces`, `api.find`). */
export function search(transport: Transport, code: string, options: CallOptions = {}): Promise<SearchResult> {
  return transport.request<SearchResult>({
    method: 'POST',
    path: '/api/v1/sandbox/code/search',
    json: { code },
    region: options.region,
    signal: options.signal,
  });
}
