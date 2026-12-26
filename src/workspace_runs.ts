// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import type { CallOptions } from './http.js';
import { noticesOf, toOutputView, type OutputView, type OutputViewRequest } from './sandboxes.js';
import type { Notice } from './types.js';

type Raw = Record<string, unknown>;

/** One command run in a workspace (`Workspaces.exec`, `Workspaces.execBackground`). */
export interface WorkspaceExecOptions extends CallOptions {
  /** The argv; the program is found on your PATH in the workspace. */
  command: string[];
  env?: Record<string, string>;
  /** Absolute working directory (default your home). */
  workdir?: string;
  /** Run time: 1 to 600 s (default 60) waited, 1 to 3600 s (default 600) in the background. */
  timeoutSec?: number;
  /** Standard input as base64 (at most 1 MiB). */
  stdin?: string;
}

/** A waited command's result. */
export interface WorkspaceExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
  error?: string;
  notices: Notice[];
}

/** A background run just started. */
export interface WorkspaceRunStart {
  runId: string;
  workspaceId: string;
  state: string;
  timeoutSec: number;
}

/** A background run: running, exited, timed_out, stopped or lost. */
export interface WorkspaceRun {
  runId: string;
  workspaceId: string;
  state: string;
  exitCode?: number;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  timedOut: boolean;
  stdoutBytes: number;
  stderrBytes: number;
}

/** A background run's state and a view of its output. */
export interface WorkspaceRunOutput {
  run: WorkspaceRun;
  running: boolean;
  view?: OutputView;
}

/** Reading a background run's output. */
export interface WorkspaceRunOutputOptions extends CallOptions {
  /** Default the last 50 lines of each stream. */
  view?: OutputViewRequest;
  /** Hold the answer until the run ends, 0 to 50 seconds. */
  waitSec?: number;
}

export function execBody(o: WorkspaceExecOptions, background: boolean): Raw {
  if (!Array.isArray(o.command) || o.command.length === 0) throw new TypeError('command is an argv of at least one word');
  const json: Raw = { command: o.command };
  if (o.env !== undefined) json.env = o.env;
  if (o.workdir !== undefined) json.workdir = o.workdir;
  if (o.timeoutSec !== undefined) json.timeout_sec = o.timeoutSec;
  if (o.stdin !== undefined) json.stdin = o.stdin;
  if (background) json.wait = false;
  return json;
}

export function toExecResult(raw: Raw): WorkspaceExecResult {
  return {
    exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : -1,
    stdout: String(raw.stdout ?? ''),
    stderr: String(raw.stderr ?? ''),
    stdoutTruncated: raw.stdout_truncated === true,
    stderrTruncated: raw.stderr_truncated === true,
    timedOut: raw.timed_out === true,
    durationMs: typeof raw.duration_ms === 'number' ? raw.duration_ms : 0,
    error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : undefined,
    notices: noticesOf(raw.notices),
  };
}

export function toRunStart(raw: Raw): WorkspaceRunStart {
  return {
    runId: String(raw.run_id ?? ''),
    workspaceId: String(raw.workspace_id ?? ''),
    state: String(raw.state ?? ''),
    timeoutSec: typeof raw.timeout_sec === 'number' ? raw.timeout_sec : 0,
  };
}

export function toRunOutput(raw: Raw): WorkspaceRunOutput {
  const r = (raw.run ?? {}) as Raw;
  const opt = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
  const s = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  return {
    run: {
      runId: String(r.run_id ?? ''),
      workspaceId: String(r.workspace_id ?? ''),
      state: String(r.state ?? ''),
      exitCode: opt(r.exit_code),
      startedAt: s(r.started_at),
      endedAt: s(r.ended_at),
      durationMs: opt(r.duration_ms),
      timedOut: r.timed_out === true,
      stdoutBytes: opt(r.stdout_bytes) ?? 0,
      stderrBytes: opt(r.stderr_bytes) ?? 0,
    },
    running: raw.running === true,
    view: toOutputView(raw.view),
  };
}
