// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { enc, type CallOptions, type Transport } from './http.js';
import { opts } from './sandboxes.js';

/** One rule of an egress policy. Deny always wins, then any matching allow. */
export interface EgressRule {
  action: 'allow' | 'deny';
  /** `host`: an exact name or `*.` and a suffix; `cidr`: a public range (an allowed one at most /16 or /32 wide). */
  kind: 'host' | 'cidr';
  value: string;
  /** Empty: 80 and 443 for allow, every port for deny. Port 25 is never allowed. */
  ports?: number[];
  comment?: string;
}

export interface EgressApplyTo {
  sandboxes: boolean;
  workspaces: boolean;
}

/** What a change did to running sandboxes. */
export interface EgressPush {
  updated: number;
  paused?: number;
  stopped?: number;
  restartNeeded?: number;
}

/** The organization's egress policy. */
export interface EgressPolicy {
  mode: 'off' | 'observe' | 'enforce';
  presets: string[];
  rules: EgressRule[];
  applyTo: EgressApplyTo;
  revision: number;
  updatedAt?: string;
  /** Set on the answer to a change. */
  runningSandboxes?: EgressPush;
}

/** A project's egress policy: deny rules of its own, allow rules only inside the organization's. */
export interface ProjectEgressPolicy {
  projectId: string;
  presets: string[];
  rules: EgressRule[];
  /** The project's allow rules the organization's policy no longer covers. */
  inertRules: EgressRule[];
  revision: number;
  updatedAt?: string;
  runningSandboxes?: EgressPush;
}

/** The rules a box of a project runs with. */
export interface EffectiveEgress {
  mode: 'off' | 'observe' | 'enforce';
  applyTo: EgressApplyTo;
  projectId?: string;
  rules: EgressRule[];
  revision: number;
}

export interface EgressPutOptions extends CallOptions {
  /** When set, must be the stored revision (409 egress_policy_changed otherwise). */
  revision?: number;
  /**
   * The person's re-verification of this exact request, needed when the change lets boxes reach
   * more. An API key may only tighten the policy.
   */
  elevation?: string;
}

type Raw = Record<string, unknown>;
const BASE = '/api/v1/sandbox/policy/egress';

function rules(v: unknown): EgressRule[] {
  return Array.isArray(v) ? (v as EgressRule[]) : [];
}

function push(v: unknown): EgressPush | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Raw;
  return { updated: Number(r.updated ?? 0), paused: r.paused as number | undefined, stopped: r.stopped as number | undefined, restartNeeded: r.restart_needed as number | undefined };
}

function applyTo(v: unknown): EgressApplyTo {
  const r = (v ?? {}) as Raw;
  return { sandboxes: Boolean(r.sandboxes), workspaces: Boolean(r.workspaces) };
}

function toPolicy(r: Raw): EgressPolicy {
  return {
    mode: (r.mode as EgressPolicy['mode']) ?? 'off',
    presets: (r.presets as string[]) ?? [],
    rules: rules(r.rules),
    applyTo: applyTo(r.apply_to),
    revision: Number(r.revision ?? 0),
    updatedAt: r.updated_at as string | undefined,
    runningSandboxes: push(r.running_sandboxes),
  };
}

function toProject(r: Raw): ProjectEgressPolicy {
  return {
    projectId: String(r.project_id ?? ''),
    presets: (r.presets as string[]) ?? [],
    rules: rules(r.rules),
    inertRules: rules(r.inert_rules),
    revision: Number(r.revision ?? 0),
    updatedAt: r.updated_at as string | undefined,
    runningSandboxes: push(r.running_sandboxes),
  };
}

/**
 * The organization's and its projects' egress policy (Sandscale Enterprise): allow and deny rules on
 * host names, public address ranges and ports, the registry presets and the mode. The server decides
 * every rule, the ceiling a project cannot widen and whether a change needs a re-verification.
 */
export class Egress {
  constructor(private readonly t: Transport) {}

  async get(options: CallOptions = {}): Promise<EgressPolicy> {
    return toPolicy(await this.t.request<Raw>({ method: 'GET', path: BASE, ...opts(options) }));
  }

  /** Replaces the organization's policy. */
  async set(policy: Pick<EgressPolicy, 'mode'> & Partial<Pick<EgressPolicy, 'presets' | 'rules' | 'applyTo'>>, options: EgressPutOptions = {}): Promise<EgressPolicy> {
    const json: Raw = { mode: policy.mode, presets: policy.presets ?? [], rules: policy.rules ?? [] };
    if (policy.applyTo) json.apply_to = policy.applyTo;
    if (options.revision !== undefined) json.revision = options.revision;
    const raw = await this.t.request<Raw>({ method: 'PUT', path: BASE, json, elevation: options.elevation, ...opts(options) });
    return toPolicy(raw);
  }

  async project(projectId: string, options: CallOptions = {}): Promise<ProjectEgressPolicy> {
    return toProject(await this.t.request<Raw>({ method: 'GET', path: `${BASE}/projects/${enc(projectId)}`, ...opts(options) }));
  }

  /** Replaces a project's policy (inside the organization's). */
  async setProject(projectId: string, policy: { presets?: string[]; rules?: EgressRule[] }, options: EgressPutOptions = {}): Promise<ProjectEgressPolicy> {
    const json: Raw = { presets: policy.presets ?? [], rules: policy.rules ?? [] };
    if (options.revision !== undefined) json.revision = options.revision;
    const raw = await this.t.request<Raw>({ method: 'PUT', path: `${BASE}/projects/${enc(projectId)}`, json, elevation: options.elevation, ...opts(options) });
    return toProject(raw);
  }

  /** The rules a box of `projectId` (none: no project) runs with. */
  async effective(projectId?: string, options: CallOptions = {}): Promise<EffectiveEgress> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `${BASE}/effective`, query: { project_id: projectId }, ...opts(options) });
    return {
      mode: (raw.mode as EffectiveEgress['mode']) ?? 'off',
      applyTo: applyTo(raw.apply_to),
      projectId: raw.project_id as string | undefined,
      rules: rules(raw.rules),
      revision: Number(raw.revision ?? 0),
    };
  }
}
