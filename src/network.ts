// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The Network service: what a box may reach and why, the caller's
// ceiling, checks of a host, the caller's own defaults per service, hosts agents added, traffic
// and, for administrators, the organization's levels. The server decides everything: a level only
// narrows what its parent allows, and an organization's enforced rules win over hosts agents added
// and personal defaults. Answers keep the server's own fields (`raw`) next to the typed ones.

import { ConfigurationError } from './errors.js';
import { enc, type CallOptions, type Transport } from './http.js';
import { opts } from './sandboxes.js';

type Raw = Record<string, unknown>;

export type NetworkBoxKind = 'sandbox' | 'workspace' | 'workstation' | 'lease';
export type NetworkService = 'sandboxes' | 'workspaces' | 'workstations' | 'build_hosts';
export type NetworkLevel = 'org' | 'service' | 'project' | 'team' | 'person';
export type NetworkMode = 'none' | 'allowlist' | 'open_web';

const BOX_KINDS: readonly string[] = ['sandbox', 'workspace', 'workstation', 'lease'];
const SERVICES: readonly string[] = ['sandboxes', 'workspaces', 'workstations', 'build_hosts'];

/** Where a rule came from. */
export interface NetworkFrom {
  level: string;
  scope?: string;
  kind?: string;
  source?: string;
}

/** One rule a box runs with. */
export interface NetworkRule {
  rule: string;
  host?: string;
  ports: number[];
  from: NetworkFrom;
}

/** A host an agent (or its person) added to a box. */
export interface NetworkAgentHost {
  host: string;
  addedBy: { kind: string; id: string; name?: string };
  addedAt: string;
}

/** What a box can reach and why. */
export interface BoxNetwork {
  box: { kind: string; id: string; name?: string; ownerUserId?: string; projectId?: string; service?: string };
  mode: string;
  rules: NetworkRule[];
  agentHosts: NetworkAgentHost[];
  enterprise: { mode: string; matched: Raw[] };
  removed: { rule: string; limitedBy: string; detail?: string }[];
  /** The private network the box is on: status attached or not_attached when available (private networking is offered to the organization). */
  privateNetwork: {
    available: boolean;
    id: string | null;
    name: string | null;
    status?: 'attached' | 'not_attached';
    scope?: string;
    joinedAt?: string;
    members?: number;
    stopped?: boolean;
  };
  live: { revision: number; appliedRevision: number; state: string };
  manageUrl?: string;
  /** What a sandbox's network refused in the last day: the server returns it to the person who started the sandbox only. */
  refusedHosts: NetworkRefusedHost[];
  /** The refused hosts could not be read. */
  refusedHostsUnavailable: boolean;
  raw: Raw;
}

/** One host a sandbox's network refused, with the rule and the next step. */
export interface NetworkRefusedHost {
  host: string;
  port: number;
  reason: string;
  rule: string;
  count: number;
  lastAt: string;
  why: string;
  next: string;
}

/** The answer of a box check. */
export interface NetworkDecision {
  allowed: boolean;
  decision: string;
  rule?: string;
  level?: string;
  detail?: string;
}

/** Whose ceiling a read is about (default: the caller's own, for sandboxes). */
export interface NetworkQueryOptions extends CallOptions {
  service?: NetworkService;
  /** Another person (needs sandboxes:read; audited: it names people). */
  user?: string;
  project?: string;
}

/** Filters and paging of the agent hosts, traffic and people lists. */
export interface NetworkListOptions extends CallOptions {
  boxKind?: NetworkBoxKind;
  boxId?: string;
  cursor?: string;
  limit?: number;
  /** Traffic: box, host or day. */
  groupBy?: 'box' | 'host' | 'day';
  /** Traffic bounds: dates, `YYYY-MM-DD` only (the server refuses a time). */
  from?: string;
  /** See `from`. */
  to?: string;
  /** People: a search. */
  q?: string;
}

/** A settings document (format 1). */
export interface NetworkDocument {
  mode: NetworkMode;
  presets?: string[];
  hosts?: string[];
  /** Levels only: what a new box gets when it names no network. */
  newBoxDefault?: 'none' | 'personal' | 'ceiling';
  /** Levels only: a box beyond its person's own default asks them to re-verify. */
  boxOpenReverify?: boolean;
}

/** One administrator's level: restrict (narrows, the default) or grant (re-verified). */
export interface NetworkLevelWrite extends NetworkDocument {
  kind?: 'restrict' | 'grant';
}

/** One path segment of a network route: escaped, never a dot segment. */
function seg(value: string): string {
  if (value === '.' || value === '..') throw new ConfigurationError('an id or host may not be . or ..');
  return enc(value);
}

function boxKind(kind: string): string {
  if (!BOX_KINDS.includes(kind)) throw new ConfigurationError('box kind must be sandbox, workspace, workstation or lease');
  return kind;
}

function service(name: string): string {
  if (!SERVICES.includes(name)) throw new ConfigurationError('service must be sandboxes, workspaces, workstations or build_hosts');
  return name;
}

export function documentBody(d: NetworkDocument): Raw {
  const egress: Raw = { mode: d.mode };
  const allow: Raw = {};
  if (d.presets?.length) allow.presets = [...d.presets];
  if (d.hosts?.length) allow.hosts = d.hosts.map((host) => ({ host }));
  if (Object.keys(allow).length) egress.allow = allow;
  const out: Raw = { format: 1, egress };
  if (d.newBoxDefault !== undefined) out.new_box_default = d.newBoxDefault;
  if (d.boxOpenReverify !== undefined) out.box_open_reverify = d.boxOpenReverify;
  return out;
}

function levelPath(level: NetworkLevel, scope?: string): string {
  switch (level) {
    case 'org':
      if (scope) throw new ConfigurationError('the org level takes no scope');
      return '/api/v1/network/settings/org';
    case 'service':
      return `/api/v1/network/settings/services/${service(scope ?? '')}`;
    case 'project':
      return `/api/v1/network/settings/projects/${seg(scope ?? '')}`;
    case 'team':
      return `/api/v1/network/settings/teams/${seg(scope ?? '')}`;
    case 'person':
      return `/api/v1/network/settings/people/${seg(scope ?? '')}`;
  }
  throw new ConfigurationError('level must be org, service, project, team or person');
}

const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter((x): x is Raw => !!x && typeof x === 'object') : []);
const rec = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const opt = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export function toBoxNetwork(raw: Raw): BoxNetwork {
  const box = rec(raw.box);
  const ent = rec(raw.enterprise);
  const pn = rec(raw.private_network);
  const live = rec(raw.live);
  return {
    box: { kind: s(box.kind), id: s(box.id), name: opt(box.name), ownerUserId: opt(box.owner_user_id), projectId: opt(box.project_id), service: opt(box.service) },
    mode: s(raw.mode),
    rules: arr(raw.rules).map((r) => {
      const f = rec(r.from);
      return {
        rule: s(r.rule),
        host: opt(r.host),
        ports: Array.isArray(r.ports) ? r.ports.filter((p): p is number => typeof p === 'number') : [],
        from: { level: s(f.level), scope: opt(f.scope), kind: opt(f.kind), source: opt(f.source) },
      };
    }),
    agentHosts: arr(raw.agent_hosts).map((h) => {
      const by = rec(h.added_by);
      return { host: s(h.host), addedBy: { kind: s(by.kind), id: s(by.id), name: opt(by.name) }, addedAt: s(h.added_at) };
    }),
    enterprise: { mode: s(ent.mode) || 'off', matched: arr(ent.matched) },
    removed: arr(raw.removed).map((r) => ({ rule: s(r.rule), limitedBy: s(r.limited_by), detail: opt(r.detail) })),
    privateNetwork: {
      available: pn.available === true,
      id: opt(pn.id) ?? null,
      name: opt(pn.name) ?? null,
      status: pn.status === 'attached' || pn.status === 'not_attached' ? pn.status : undefined,
      scope: opt(pn.scope),
      joinedAt: opt(pn.joined_at),
      members: typeof pn.members === 'number' ? pn.members : undefined,
      stopped: pn.stopped === true ? true : undefined,
    },
    live: { revision: Number(live.revision ?? 0), appliedRevision: Number(live.applied_revision ?? 0), state: s(live.state) },
    manageUrl: opt(raw.manage_url),
    refusedHosts: arr(raw.refused_hosts).map((h) => ({
      host: s(h.host),
      port: Number(h.port ?? 0),
      reason: s(h.reason),
      rule: s(h.rule),
      count: Number(h.count ?? 0),
      lastAt: s(h.last_at),
      why: s(h.why),
      next: s(h.next),
    })),
    refusedHostsUnavailable: raw.refused_hosts_unavailable === true,
    raw,
  };
}

function queryOf(o: NetworkQueryOptions) {
  return { service: o.service, user: o.user, project: o.project };
}

function listQuery(o: NetworkListOptions) {
  return {
    box_kind: o.boxKind === undefined ? undefined : boxKind(o.boxKind),
    box_id: o.boxId,
    cursor: o.cursor,
    limit: o.limit,
    group_by: o.groupBy,
    from: o.from,
    to: o.to,
    q: o.q,
  };
}

/** The caller's own network defaults per service. */
export class NetworkDefaults {
  constructor(private readonly t: Transport) {}

  /** Each service's default with its ceiling and what the ceiling removed. */
  async get(options: CallOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/me/network-defaults', ...opts(options) });
  }

  /**
   * Stores the caller's default for a service: what their new boxes get when they name no
   * network. Never beyond their ceiling; their own sign-in only (an API key or an agent is
   * refused `person_required`).
   */
  async set(svc: NetworkService, doc: NetworkDocument, options: CallOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'PUT', path: `/api/v1/me/network-defaults/${service(svc)}`, json: documentBody(doc), ...opts(options) });
  }

  async clear(svc: NetworkService, options: CallOptions = {}): Promise<void> {
    await this.t.request<unknown>({ method: 'DELETE', path: `/api/v1/me/network-defaults/${service(svc)}`, ...opts(options) });
  }
}

/** The organization's levels (administrators). */
export class NetworkSettings {
  constructor(private readonly t: Transport) {}

  /** Every level row of the organization, with presets and the plan and region ceilings. */
  async get(options: CallOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/network/settings', ...opts(options) });
  }

  /**
   * Writes a level (scope: the service, project, team or user ID; none for org). Widening needs
   * a person in their own session who re-verifies (403 `elevation_required`); API keys and
   * agents are refused `person_required`. Team and project administrators only narrow.
   */
  async set(level: NetworkLevel, scope: string | undefined, write: NetworkLevelWrite, options: CallOptions = {}): Promise<Raw> {
    const path = levelPath(level, scope);
    const doc = documentBody(write);
    const json = level === 'project' || level === 'team' ? { kind: write.kind ?? 'restrict', document: doc } : doc;
    return this.t.request<Raw>({ method: 'PUT', path, json, ...opts(options) });
  }

  async clear(level: NetworkLevel, scope?: string, options: CallOptions = {}): Promise<void> {
    await this.t.request<unknown>({ method: 'DELETE', path: levelPath(level, scope), ...opts(options) });
  }
}

/** The Network service. */
export class Network {
  readonly defaults: NetworkDefaults;
  readonly settings: NetworkSettings;

  constructor(private readonly t: Transport) {
    this.defaults = new NetworkDefaults(t);
    this.settings = new NetworkSettings(t);
  }

  /** The organization's network at a glance: plan and region, levels, enterprise rules, private networks, agent hosts, traffic. */
  async overview(options: CallOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/network/overview', ...opts(options) });
  }

  /** The ceiling and default of the caller (or `user`) for a service, with where each part came from. */
  async effective(options: NetworkQueryOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/network/effective', query: queryOf(options), ...opts(options) });
  }

  /** Could a box of the caller (or `user`) for a service reach host:port (443 when left out)? */
  async check(host: string, port?: number, options: NetworkQueryOptions = {}): Promise<Raw> {
    const json: Raw = { host };
    if (port !== undefined) json.port = port;
    return this.t.request<Raw>({ method: 'POST', path: '/api/v1/network/check', query: queryOf(options), json, ...opts(options) });
  }

  /** Presets (named host groups) with their hosts and version. */
  async presets(options: CallOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/network/presets', ...opts(options) });
  }

  /** What a box can reach and why. */
  async box(kind: NetworkBoxKind, id: string, options: CallOptions = {}): Promise<BoxNetwork> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/network/boxes/${boxKind(kind)}/${seg(id)}`, ...opts(options) });
    return toBoxNetwork(raw ?? {});
  }

  /** Whether a box may reach host:port (443 when left out), with the deciding rule. */
  async boxCheck(kind: NetworkBoxKind, id: string, host: string, port?: number, options: CallOptions = {}): Promise<NetworkDecision> {
    const json: Raw = { host };
    if (port !== undefined) json.port = port;
    const raw = (await this.t.request<Raw>({ method: 'POST', path: `/api/v1/network/boxes/${boxKind(kind)}/${seg(id)}/check`, json, ...opts(options) })) ?? {};
    return { allowed: raw.decision === 'allow', decision: s(raw.decision), rule: opt(raw.rule), level: opt(raw.level), detail: opt(raw.detail) };
  }

  /** Hosts agents added to boxes: the caller's own boxes; every box for sandboxes:read administrators. */
  async agentHosts(options: NetworkListOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/network/agent-hosts', query: listQuery(options), ...opts(options) });
  }

  /** Bytes out and in per box, host or day (`available: false` until egress metering). */
  async traffic(options: NetworkListOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/network/traffic', query: listQuery(options), ...opts(options) });
  }

  /** People a person or team level narrows (sandboxes:read; audited: it names people). */
  async people(options: NetworkListOptions = {}): Promise<Raw> {
    return this.t.request<Raw>({ method: 'GET', path: '/api/v1/network/people', query: listQuery(options), ...opts(options) });
  }

  /**
   * Sets a workspace's network: `default` (the person's own default), `none`, `allowlist` with
   * hosts or presets, or `open_web`. Beyond the person's own default the person re-verifies in
   * their own session (403 `elevation_required` otherwise).
   */
  async setWorkspace(id: string, network: 'default' | NetworkMode, options: CallOptions & { hosts?: string[]; presets?: string[] } = {}): Promise<Raw> {
    const json: Raw = { network };
    if (options.hosts?.length) json.hosts = [...options.hosts];
    if (options.presets?.length) json.presets = [...options.presets];
    return this.t.request<Raw>({ method: 'PUT', path: `/api/v1/orgs/${enc(this.t.requireOrg())}/workspaces/${seg(id)}/network`, json, ...opts(options) });
  }

  /** Sets a workspace to its person's own default network. */
  async openWorkspace(id: string, options: CallOptions = {}): Promise<Raw> {
    return this.setWorkspace(id, 'default', options);
  }

  /** Takes a workspace's network away. */
  async closeWorkspace(id: string, options: CallOptions = {}): Promise<Raw> {
    return this.setWorkspace(id, 'none', options);
  }
}
