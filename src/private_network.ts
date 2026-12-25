// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { enc, type CallOptions, type Region, type Transport } from './http.js';
import { opts } from './sandboxes.js';

// Private networks between sandboxes: a sandbox that joins reaches the services other members
// offer by name, inside one worker. The server decides who may join, which network and what each
// box reaches; the SDK only carries the answer.

type Raw = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? (v.filter((x) => typeof x === 'object' && x !== null) as Raw[]) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** One service a sandbox offers on its private network: a name and the port it listens on. */
export interface PrivateService {
  name: string;
  port: number;
}

/** Who reaches what: `own_boxes` (your own sandboxes) or `project` (the project's sandboxes). */
export type PrivateNetworkScope = 'own_boxes' | 'project';

/** A sandbox's membership after a join or a leave; `networkId` is empty when it is in none. */
export interface PrivateNetworkMembership {
  sandboxId: string;
  networkId?: string;
  scope?: PrivateNetworkScope;
  joinedAt?: Date;
  region?: Region;
}

/** A service another member offers that this sandbox reaches, at a loopback address and port. */
export interface PrivateServiceRef {
  names: string[];
  address: string;
  port: number;
  sandboxId: string;
}

/** What a sandbox offers and what it reaches. */
export interface PrivateServices {
  sandboxId: string;
  networkId?: string;
  services: PrivateService[];
  reaches: PrivateServiceRef[];
  region?: Region;
}

/** One member of a private network, with today's traffic (UTC) across workers. */
export interface PrivateNetworkMember {
  sandboxId: string;
  name?: string;
  userId?: string;
  status: string;
  joinedAt?: Date;
  services: PrivateService[];
  bytesInToday: number;
  bytesOutToday: number;
}

/** A private network: its members, and whether an administrator closed it. */
export interface PrivateNetwork {
  networkId: string;
  scope: PrivateNetworkScope;
  killed: boolean;
  members: PrivateNetworkMember[];
  region?: Region;
}

/** The private networks you see, and whether an administrator closed all of them. */
export interface PrivateNetworkList {
  organizationKilled: boolean;
  networks: PrivateNetwork[];
  region?: Region;
}

/** The organization's private network setting (off by default; an administrator changes it, re-verified). */
export interface PrivateNetworkPolicy {
  mode: 'off' | PrivateNetworkScope;
  /** Members reach providers whose egress is wider than their own. */
  widerPeers: boolean;
  /** Per-project modes (project ID to mode). */
  projects: Record<string, 'off' | PrivateNetworkScope>;
  /** The widest mode the plan offers. */
  planScope: string;
  /** False when the deployment has private networks turned off. */
  available: boolean;
  region?: Region;
}

/** The whole setting: it replaces the one stored (read it first to change one member). */
export interface PrivateNetworkPolicyUpdate extends CallOptions {
  mode: 'off' | PrivateNetworkScope;
  widerPeers?: boolean;
  projects?: Record<string, 'off' | PrivateNetworkScope>;
}

const date = (v: unknown): Date | undefined => (typeof v === 'string' && v ? new Date(v) : undefined);

export const toService = (r: Raw): PrivateService => ({ name: str(r.name), port: num(r.port) });

export function toMembership(raw: Raw, region: Region | undefined): PrivateNetworkMembership {
  return {
    sandboxId: str(raw.sandbox_id),
    networkId: str(raw.network_id) || undefined,
    scope: (str(raw.scope) || undefined) as PrivateNetworkScope | undefined,
    joinedAt: date(raw.joined_at),
    region,
  };
}

export function toServices(raw: Raw, region: Region | undefined): PrivateServices {
  return {
    sandboxId: str(raw.sandbox_id),
    networkId: str(raw.network_id) || undefined,
    services: arr(raw.services).map(toService),
    reaches: arr(raw.reaches).map((r) => ({ names: strs(r.names), address: str(r.address), port: num(r.port), sandboxId: str(r.sandbox_id) })),
    region,
  };
}

function toNetwork(raw: Raw, region: Region | undefined): PrivateNetwork {
  return {
    networkId: str(raw.network_id),
    scope: str(raw.scope) as PrivateNetworkScope,
    killed: raw.killed === true,
    members: arr(raw.members).map((m) => ({
      sandboxId: str(m.sandbox_id),
      name: str(m.name) || undefined,
      userId: str(m.user_id) || undefined,
      status: str(m.status),
      joinedAt: date(m.joined_at),
      services: arr(m.services).map(toService),
      bytesInToday: num(m.bytes_in_today),
      bytesOutToday: num(m.bytes_out_today),
    })),
    region,
  };
}

function toPolicy(raw: Raw, region: Region | undefined): PrivateNetworkPolicy {
  const projects: Record<string, 'off' | PrivateNetworkScope> = {};
  const p = typeof raw.projects === 'object' && raw.projects !== null ? (raw.projects as Raw) : {};
  for (const [k, v] of Object.entries(p)) if (typeof v === 'string') projects[k] = v as 'off' | PrivateNetworkScope;
  return {
    mode: (str(raw.mode) || 'off') as 'off' | PrivateNetworkScope,
    widerPeers: raw.wider_peers === true,
    projects,
    planScope: str(raw.plan_scope),
    available: raw.available === true,
    region,
  };
}

/**
 * The private networks you see, an administrator's kill and lift, and the organization's setting.
 * Join, leave and services are per sandbox: `sandboxes.joinPrivateNetwork`, `leavePrivateNetwork`,
 * `services` and `setServices`. Kill, lift and turning the setting on or widening it ask the person
 * to confirm it is them (a re-verification); an agent gets `agent_admin_refused` and an API key
 * `person_required`.
 */
export class PrivateNetworks {
  constructor(private readonly t: Transport) {}

  async list(options: CallOptions = {}): Promise<PrivateNetworkList> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandbox/private-networks', ...opts(options) });
    const region = this.t.regionOf(options.region);
    return { organizationKilled: raw.organization_killed === true, networks: arr(raw.networks).map((n) => toNetwork(n, region)), region };
  }

  async get(networkId: string, options: CallOptions = {}): Promise<PrivateNetwork> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/private-networks/${enc(networkId)}`, ...opts(options) });
    return toNetwork(raw, this.t.regionOf(options.region));
  }

  /** Closes one network: its sandboxes leave it and none joins until it is lifted. */
  async kill(networkId: string, options: CallOptions & { reason?: string } = {}): Promise<void> {
    await this.t.request<Raw>({
      method: 'POST',
      path: `/api/v1/sandbox/private-networks/${enc(networkId)}/kill`,
      json: options.reason ? { reason: options.reason } : {},
      ...opts(options),
    });
  }

  async lift(networkId: string, options: CallOptions = {}): Promise<void> {
    await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/sandbox/private-networks/${enc(networkId)}/kill`, ...opts(options) });
  }

  /** Closes every private network of the organization. */
  async killAll(options: CallOptions & { reason?: string } = {}): Promise<void> {
    await this.t.request<Raw>({
      method: 'POST',
      path: '/api/v1/sandbox/private-networks:kill-all',
      json: options.reason ? { reason: options.reason } : {},
      ...opts(options),
    });
  }

  async liftAll(options: CallOptions = {}): Promise<void> {
    await this.t.request<Raw>({ method: 'DELETE', path: '/api/v1/sandbox/private-networks:kill-all', ...opts(options) });
  }

  async getPolicy(options: CallOptions = {}): Promise<PrivateNetworkPolicy> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandbox/policy/private-network', ...opts(options) });
    return toPolicy(raw, this.t.regionOf(options.region));
  }

  async setPolicy(update: PrivateNetworkPolicyUpdate): Promise<PrivateNetworkPolicy> {
    const json: Raw = { mode: update.mode, wider_peers: update.widerPeers ?? false, projects: update.projects ?? {} };
    const raw = await this.t.request<Raw>({ method: 'PUT', path: '/api/v1/sandbox/policy/private-network', json, ...opts(update) });
    return toPolicy(raw, this.t.regionOf(update.region));
  }
}
