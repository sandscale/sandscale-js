// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { SandscaleError } from './errors.js';
import { LiveOutput } from './live.js';
import type { CallOptions, Region } from './http.js';
import type { UploadFolderOptions, UploadFolderResult, UploadLink, UploadLinkOptions } from './upload.js';
import type { CreatePreviewLinkOptions } from './models.js';
import { noticesOf, type Sandboxes, type SandboxGitGrant, type GitPublishOptions, type GitPublishResult, type TestReportFormat, type TestResults, type StartSessionOptions, type SessionInfo, type SessionOutput, type OutputViewRequest, type RunOutput, type RunEnd } from './sandboxes.js';
import type {
  BatchCommand,
  BatchReadOptions,
  BatchResult,
  Fork,
  ForkOptions,
  RunBatchOptions,
  OutputChunk,
  RunOptions,
  RunResult,
  Sandbox,
} from './types.js';

/** One file, directory or link of a sandbox (`files.stat`). */
export interface FileInfo {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other' | (string & {});
  size: number;
  /** Permission bits in octal ("0644"); undefined where the image has no stat(1). */
  mode?: string;
  modifiedAt?: Date;
  symlinkTarget?: string;
}

/** One entry of a listing (`files.list`); depth 1 is a direct child. */
export interface ListEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other' | (string & {});
  isDir: boolean;
  size: number;
  depth: number;
}

/** A listing to a depth: `truncated` when the server stopped at its 10,000 entries. */
export interface FileListing {
  path: string;
  depth: number;
  entries: ListEntry[];
  truncated: boolean;
}

/** One file of `files.writeFiles`. */
export interface WriteEntry {
  path: string;
  data: Uint8Array | string;
  /** Octal permission bits, default 0644. */
  mode?: string;
}

/** A sandbox's lifetime after `setTimeout`. */
export interface SandboxLifetime {
  id: string;
  /** Its time to live counted from its start. */
  ttlSeconds: number;
  startedAt?: Date;
  expiresAt?: Date;
  /** The latest end any timeout may set, the cap from the start, and what sets it. */
  maxExpiresAt?: Date;
  limitSeconds: number;
  boundBy: 'plan' | 'server' | (string & {});
}

/** CPU, memory and disk samples of a sandbox (`metrics`). */
export interface SandboxMetrics {
  /** False when this deployment does not sample usage; `code` and `reason` say why. */
  available: boolean;
  code?: string;
  reason?: string;
  status: string;
  allocation: { cpuCount?: number; memoryMb?: number };
  samples: Array<{ timestamp?: Date; cpuUsedPct?: number; memUsedMb?: number; diskUsedMb?: number; diskTotalMb?: number; raw: Record<string, unknown> }>;
}

/** A command of a sandbox (`commands.list`). */
export interface CommandInfo {
  runId: string;
  status: string;
  command: string[];
  exitCode?: number;
  startedAt?: Date;
  finishedAt?: Date;
}

/** One page of a sandbox's forks (`listForks`). */
export interface ForkPage {
  data: Fork[];
  nextCursor?: string;
  hasMore: boolean;
}

/**
 * A command started without waiting (`commands.start`): its output arrives from the run's log
 * stream as it is released, `wait()` returns the result, `kill()` stops it.
 */
export class CommandHandle {
  /** Output received so far, by `output()` or `wait()`. */
  stdout = '';
  stderr = '';
  private end?: RunEnd;
  private done?: Promise<RunResult>;
  private nextChunk?: number;
  private readonly live = new LiveOutput();

  constructor(
    private readonly sandboxes: Sandboxes,
    readonly sandboxId: string,
    readonly runId: string,
    private readonly region: Region | undefined,
  ) {}

  /**
   * Yields the output from where this handle left off, until the command ends. A dropped
   * connection resumes from the next chunk; a handle opened later (`commands.connect`) starts from
   * the beginning of what the server kept.
   */
  async *output(options: { signal?: AbortSignal } = {}): AsyncGenerator<OutputChunk> {
    for await (const chunk of this.sandboxes.logs(this.sandboxId, this.runId, {
      region: this.region,
      signal: options.signal,
      fromChunk: this.nextChunk,
      onDone: (d) => {
        this.end = d;
        this.live.ended();
      },
    })) {
      this.nextChunk = chunk.chunkIndex + 1;
      if (chunk.stream === 'stderr') this.stderr += chunk.data;
      else this.stdout += chunk.data;
      this.live.arrived(chunk.data);
      yield chunk;
    }
  }

  /** Waits for the command to end and returns its result; called again, it answers the same result. */
  wait(options: { onStdout?: (data: string) => void; onStderr?: (data: string) => void; signal?: AbortSignal } = {}): Promise<RunResult> {
    this.done ??= (async () => {
      for await (const chunk of this.output({ signal: options.signal })) {
        this.live.call(chunk.stream === 'stderr' ? options.onStderr : options.onStdout, chunk.data);
      }
      const final = this.end?.exitCode === undefined ? await this.sandboxes.getRun(this.runId, { region: this.region }) : this.end.raw;
      return toResult(this.runId, final, this.stdout, this.stderr, this.live.streamed);
    })();
    return this.done;
  }

  /** Stops the command. False when it had already ended (so a retry is safe). */
  kill(options: CallOptions = {}): Promise<boolean> {
    return this.sandboxes.cancelRun(this.runId, { region: this.region, ...options });
  }

  /** Part of the output with line numbers (tail, head, a range, a search, the error lines), also while it runs. */
  view(view: OutputViewRequest, options: CallOptions = {}): Promise<RunOutput> {
    return this.sandboxes.runOutput(this.runId, { region: this.region, ...options, view });
  }

  /** The finished command's output read as test results (go test -json prints its report). */
  testResults(options: CallOptions & { format?: TestReportFormat } = {}): Promise<TestResults> {
    return this.sandboxes.runTestResults(this.runId, { region: this.region, ...options });
  }
}

function toResult(runId: string, raw: Record<string, unknown>, stdout: string, stderr: string, streamed: boolean): RunResult {
  return {
    runId,
    exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : -1,
    stdout,
    stderr,
    durationMs: typeof raw.duration_ms === 'number' ? raw.duration_ms : 0,
    oomKilled: raw.oom_killed === true,
    timedOut: raw.timed_out === true,
    error: typeof raw.error === 'string' && raw.error ? raw.error : undefined,
    streamed,
    notices: noticesOf(raw.notices),
  };
}

/** The files of one sandbox (`sandbox.files`). */
export class SandboxFiles {
  constructor(private readonly s: Sandboxes, private readonly id: string, private readonly region: Region | undefined) {}
  private o<T extends object>(options?: T): T & CallOptions {
    return { region: this.region, ...(options ?? ({} as T)) };
  }
  read(path: string, options?: CallOptions): Promise<Uint8Array> {
    return this.s.readFile(this.id, path, this.o(options));
  }
  readText(path: string, options?: CallOptions): Promise<string> {
    return this.s.readText(this.id, path, this.o(options));
  }
  /** The file as a stream, up to the server's transfer bound (1 GiB by default), in constant memory. */
  readStream(path: string, options?: CallOptions): Promise<ReadableStream<Uint8Array>> {
    return this.s.readStream(this.id, path, this.o(options));
  }
  write(path: string, data: Uint8Array | string, options?: CallOptions & { mode?: string }): Promise<void> {
    return this.s.writeFile(this.id, path, data, this.o(options));
  }
  /** Streams a file in; it appears at `path` only when every byte arrived. */
  writeStream(path: string, data: ReadableStream<Uint8Array> | Blob | Uint8Array, options?: CallOptions & { mode?: string }): Promise<void> {
    return this.s.writeStream(this.id, path, data, this.o(options));
  }
  /** Writes many files in one request (one archive the server unpacks below `dir`, /workspace by default). */
  writeFiles(files: WriteEntry[], options?: CallOptions & { dir?: string }): Promise<{ files: number; bytes: number }> {
    return this.s.writeFiles(this.id, files, this.o(options));
  }
  /** A single-use upload link a local tool fills with one PUT and no credential. */
  uploadLink(options?: UploadLinkOptions): Promise<UploadLink> {
    return this.s.uploadLink(this.id, this.o(options));
  }
  /** Uploads a local folder through upload links (Node.js), unpacked into `dir` (default /workspace/project). */
  uploadFolder(localDir: string, options?: UploadFolderOptions): Promise<UploadFolderResult> {
    return this.s.uploadFolder(this.id, localDir, this.o(options));
  }
  list(path: string, options?: CallOptions & { depth?: number }): Promise<ListEntry[]> {
    return this.s.listTree(this.id, path, this.o(options)).then((l) => l.entries);
  }
  stat(path: string, options?: CallOptions): Promise<FileInfo> {
    return this.s.stat(this.id, path, this.o(options));
  }
  exists(path: string, options?: CallOptions): Promise<boolean> {
    return this.s.exists(this.id, path, this.o(options));
  }
  remove(path: string, options?: CallOptions & { recursive?: boolean }): Promise<boolean> {
    return this.s.remove(this.id, path, this.o(options));
  }
  rename(from: string, to: string, options?: CallOptions & { overwrite?: boolean }): Promise<FileInfo> {
    return this.s.rename(this.id, from, to, this.o(options));
  }
  makeDir(path: string, options?: CallOptions): Promise<boolean> {
    return this.s.makeDir(this.id, path, this.o(options));
  }
  /** A report file the sandbox wrote (JUnit XML, pytest or Jest/Vitest JSON, go test -json) read as test results. */
  testResults(path: string, options?: CallOptions & { format?: TestReportFormat }): Promise<TestResults> {
    return this.s.testResults(this.id, path, this.o(options));
  }
}

/** The commands of one sandbox (`sandbox.commands`). */
export class SandboxCommands {
  constructor(private readonly s: Sandboxes, private readonly id: string, private readonly region: Region | undefined) {}
  /** Runs a command and waits for its result. */
  run(command: string[] | string, options: RunOptions = {}): Promise<RunResult> {
    return this.s.run(this.id, command, { region: this.region, ...options });
  }
  /** Starts a command without waiting; read it, wait for it or stop it through the handle. */
  start(command: string[] | string, options: Omit<RunOptions, 'onStdout' | 'onStderr'> = {}): Promise<CommandHandle> {
    return this.s.startCommand(this.id, command, { region: this.region, ...options });
  }
  /** Runs several commands at once in this sandbox and, unless `wait: false`, waits for all of them. */
  runBatch(commands: Array<BatchCommand | string[] | string>, options: RunBatchOptions = {}): Promise<BatchResult> {
    return this.s.runBatch(this.id, commands, { region: this.region, ...options });
  }
  /** Reads a batch `runBatch` started. */
  batch(batchId: string, options: BatchReadOptions = {}): Promise<BatchResult> {
    return this.s.batch(this.id, batchId, { region: this.region, ...options });
  }
  /** A handle on a command started earlier, by its run id. */
  connect(runId: string): CommandHandle {
    return new CommandHandle(this.s, this.id, runId, this.region);
  }
  list(options?: CallOptions): Promise<CommandInfo[]> {
    return this.s.listCommands(this.id, { region: this.region, ...options });
  }
  /** Stops a command by its run id. False when it had already ended. */
  kill(runId: string, options?: CallOptions): Promise<boolean> {
    return this.s.cancelRun(runId, { region: this.region, ...options });
  }
}

/** The interactive sessions (terminals) of one sandbox (`sandbox.sessions`). */
export class SandboxSessions {
  constructor(private readonly s: Sandboxes, private readonly id: string, private readonly region: Region | undefined) {}
  start(options: StartSessionOptions = {}): Promise<SessionInfo> {
    return this.s.startSession(this.id, { region: this.region, ...options });
  }
  sendStdin(sessionId: string, data: string | Uint8Array, options: CallOptions & { eof?: boolean } = {}): Promise<SessionInfo> {
    return this.s.sendSessionInput(this.id, sessionId, data, { region: this.region, ...options });
  }
  closeStdin(sessionId: string, options: CallOptions = {}): Promise<SessionInfo> {
    return this.s.sendSessionInput(this.id, sessionId, '', { region: this.region, ...options, eof: true });
  }
  read(sessionId: string, options: CallOptions & { offset?: number; waitSeconds?: number; maxBytes?: number } = {}): Promise<SessionOutput> {
    return this.s.readSession(this.id, sessionId, { region: this.region, ...options });
  }
  resize(sessionId: string, rows: number, cols: number, options: CallOptions = {}): Promise<SessionInfo> {
    return this.s.resizeSession(this.id, sessionId, rows, cols, { region: this.region, ...options });
  }
  kill(sessionId: string, options: CallOptions = {}): Promise<void> {
    return this.s.closeSession(this.id, sessionId, { region: this.region, ...options });
  }
  list(options: CallOptions = {}): Promise<SessionInfo[]> {
    return this.s.listSessions(this.id, { region: this.region, ...options });
  }
}

/** One sandbox's repository access through the organization's SCM connection (`sandbox.git`). */
export class SandboxGit {
  constructor(private readonly s: Sandboxes, private readonly id: string, private readonly region: Region | undefined) {}
  /** Lets the sandbox reach a repository: the answer's `cloneUrl` works inside it with no token in it. */
  grant(repository: string, options: CallOptions & { connectionId?: string } = {}): Promise<SandboxGitGrant> {
    return this.s.gitGrant(this.id, repository, { region: this.region, ...options });
  }
  grants(options: CallOptions = {}): Promise<SandboxGitGrant[]> {
    return this.s.gitGrants(this.id, { region: this.region, ...options });
  }
  end(grantId: string, options: CallOptions = {}): Promise<void> {
    return this.s.gitEndGrant(this.id, grantId, { region: this.region, ...options });
  }
  /** Opens a pull request from a branch the sandbox pushed, through write mode. */
  pullRequest(grantId: string, branch: string, title: string, options: CallOptions & { body?: string; base?: string } = {}): Promise<Record<string, unknown>> {
    return this.s.gitPullRequest(this.id, grantId, branch, title, { region: this.region, ...options });
  }
  /** Commits, pushes and opens a pull request from this sandbox in one call. */
  publish(publish: GitPublishOptions, options: CallOptions = {}): Promise<GitPublishResult> {
    return this.s.gitPublish(this.id, publish, { region: this.region, ...options });
  }
}

/**
 * One sandbox, with its files, commands and sessions (`sandscale.sandboxes.start` or `connect`).
 *
 *     const box = await sandscale.sandboxes.start({ template: 'builtin:python' });
 *     await box.files.write('/workspace/a.py', 'print(1)');
 *     const cmd = await box.commands.start('python /workspace/a.py');
 *     const result = await cmd.wait();
 *     await box.kill();
 */
export class SandboxHandle {
  readonly files: SandboxFiles;
  readonly commands: SandboxCommands;
  readonly sessions: SandboxSessions;
  readonly git: SandboxGit;

  constructor(private readonly s: Sandboxes, public info: Sandbox) {
    this.files = new SandboxFiles(s, info.id, info.region);
    this.commands = new SandboxCommands(s, info.id, info.region);
    this.sessions = new SandboxSessions(s, info.id, info.region);
    this.git = new SandboxGit(s, info.id, info.region);
  }

  get id(): string {
    return this.info.id;
  }
  get region(): Region | undefined {
    return this.info.region;
  }

  /** Reads the sandbox again from the server. */
  async refresh(options: CallOptions = {}): Promise<Sandbox> {
    this.info = await this.s.get(this.id, { region: this.region, ...options });
    return this.info;
  }

  /** True while the sandbox runs (not paused, not ended), as the server says now. */
  async isRunning(options: CallOptions = {}): Promise<boolean> {
    return (await this.refresh(options)).status === 'running';
  }

  /** Uploads a local folder through upload links (Node.js); as `files.uploadFolder`. */
  uploadFolder(localDir: string, options: UploadFolderOptions = {}): Promise<UploadFolderResult> {
    return this.files.uploadFolder(localDir, options);
  }

  /** A single-use upload link; as `files.uploadLink`. */
  uploadLink(options: UploadLinkOptions = {}): Promise<UploadLink> {
    return this.files.uploadLink(options);
  }

  /** Stops the sandbox. Stopping one that already ended is not an error. */
  async kill(options: CallOptions = {}): Promise<void> {
    try {
      await this.s.stop(this.id, { region: this.region, ...options });
    } catch (e) {
      if (!(e instanceof SandscaleError && (e.status === 404 || e.status === 409))) throw e;
    }
  }

  /** Makes the sandbox end `seconds` from now, within its plan's session length from its start. */
  setTimeout(seconds: number, options: CallOptions = {}): Promise<SandboxLifetime> {
    return this.s.setTimeout(this.id, seconds, { region: this.region, ...options });
  }

  /** A URL on the preview domain for a port the sandbox listens on (exposes the port first). */
  previewUrl(port: number, options: Partial<CreatePreviewLinkOptions> = {}): Promise<string> {
    return this.s.previewUrl(this.id, port, { region: this.region, ...options });
  }

  metrics(options: CallOptions = {}): Promise<SandboxMetrics> {
    return this.s.metrics(this.id, { region: this.region, ...options });
  }

  pause(options: CallOptions = {}): Promise<{ id: string; status: string }> {
    return this.s.pause(this.id, { region: this.region, ...options });
  }
  resume(options: CallOptions = {}): Promise<{ id: string; status: string }> {
    return this.s.resume(this.id, { region: this.region, ...options });
  }

  /** Forks the running sandbox into `count` sandboxes; the children that started, as handles. */
  async fork(options: ForkOptions & CallOptions): Promise<{ fork: Fork; children: SandboxHandle[] }> {
    const fork = await this.s.fork(this.id, { region: this.region, ...options });
    const children = fork.children
      .filter((c) => c.status === 'running')
      .map((c) => new SandboxHandle(this.s, { id: c.id, status: c.status, region: this.region, raw: {} }));
    return { fork, children };
  }

  /** The forks made from this sandbox, newest first. */
  listForks(options: CallOptions & { limit?: number; cursor?: string } = {}): Promise<ForkPage> {
    return this.s.listForks(this.id, { region: this.region, ...options });
  }
}
