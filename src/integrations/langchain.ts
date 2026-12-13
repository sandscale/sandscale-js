// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

/**
 * LangChain tools over one Sandscale sandbox (`@sandscale/sdk/langchain`; needs `@langchain/core`
 * and `zod`): `sandscale_run`, `sandscale_write_file` and `sandscale_read_file`.
 *
 * ```ts
 * import { Sandscale } from "@sandscale/sdk";
 * import { SandscaleToolkit } from "@sandscale/sdk/langchain";
 *
 * const toolkit = await SandscaleToolkit.create(new Sandscale(), { template: "builtin:node", timeoutSeconds: 900 });
 * const agent = createAgent({ model, tools: toolkit.getTools() });
 * // ...
 * await toolkit.close(); // stops the sandbox it started
 * ```
 */

import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";

import type { Sandscale } from "../index";
import type { Region } from "../http";
import type { CreateSandboxOptions } from "../types";

/** Commands run here unless they change directory; relative paths are under it. */
export const WORKSPACE = "/workspace";
/** The default timeout of one command, in seconds. */
export const DEFAULT_TIMEOUT_SECONDS = 300;
/** Output longer than this is cut; the server bounds it too. */
export const MAX_OUTPUT = 100_000;

function absolute(path: string): string {
  return path.startsWith("/") ? path : `${WORKSPACE}/${path.replace(/^\.\//, "")}`;
}

function cut(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[truncated]` : text;
}

/** LangChain tools over one Sandscale sandbox; a toolkit that started its sandbox stops it on close. */
export class SandscaleToolkit {
  private constructor(
    private readonly sandscale: Sandscale,
    readonly sandboxId: string,
    private readonly region: Region | undefined,
    private readonly owned: boolean,
  ) {}

  /** Tools over an existing sandbox (left running by `close`). */
  static on(sandscale: Sandscale, sandboxId: string, options: { region?: Region } = {}): SandscaleToolkit {
    return new SandscaleToolkit(sandscale, sandboxId, options.region, false);
  }

  /** Starts a sandbox (`sandboxes.create`'s options) and returns tools over it. */
  static async create(sandscale: Sandscale, options: CreateSandboxOptions = {}): Promise<SandscaleToolkit> {
    const box = await sandscale.sandboxes.create(options);
    return new SandscaleToolkit(sandscale, box.id, (box.region ?? options.region) as Region | undefined, true);
  }

  getTools(): StructuredToolInterface[] {
    const call = { region: this.region };
    const run = tool(
      async ({ command, timeout_seconds }) => {
        const r = await this.sandscale.sandboxes.run(this.sandboxId, command, {
          ...call,
          workdir: WORKSPACE,
          timeoutSeconds: timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
        });
        const output = [r.stdout, r.stderr, r.error].filter((s) => s).join("\n");
        return `exit code ${r.exitCode}${output ? `\n${cut(output)}` : ""}`;
      },
      {
        name: "sandscale_run",
        description: "Run a shell command in the sandbox (working directory /workspace) and return its exit code and output.",
        schema: z.object({ command: z.string(), timeout_seconds: z.number().int().positive().optional() }),
      },
    );
    const write = tool(
      async ({ path, content }) => {
        await this.sandscale.sandboxes.writeFile(this.sandboxId, absolute(path), content, call);
        return `wrote ${new TextEncoder().encode(content).length} bytes to ${absolute(path)}`;
      },
      {
        name: "sandscale_write_file",
        description: "Write a UTF-8 text file in the sandbox; a relative path is under /workspace.",
        schema: z.object({ path: z.string(), content: z.string() }),
      },
    );
    const read = tool(
      async ({ path }) => cut(new TextDecoder().decode(await this.sandscale.sandboxes.readFile(this.sandboxId, absolute(path), call))),
      {
        name: "sandscale_read_file",
        description: "Read a UTF-8 text file from the sandbox; a relative path is under /workspace.",
        schema: z.object({ path: z.string() }),
      },
    );
    return [run, write, read];
  }

  /** Stops the sandbox if this toolkit started it. */
  async close(): Promise<void> {
    if (this.owned) await this.sandscale.sandboxes.stop(this.sandboxId, { region: this.region });
  }
}
