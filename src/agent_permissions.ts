// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Agent permission sets: the AI agents connected to
// the person's account, what each may do without asking (run_code, read_only, full), and the
// requests they made that wait for the person. The server decides everything; deciding a request
// and widening a connection need the person in their own session (and a re-verification where the
// server asks for one, 403 `elevation_required`). An agent reads only its own requests.

import { enc, type CallOptions, type Transport } from './http.js';
import { opts } from './sandboxes.js';

type Raw = Record<string, unknown>;

export type PermissionSet = 'run_code' | 'read_only' | 'full';

/** A request an agent made that waits for, or was decided by, its person. */
export interface AgentApproval {
  id: string;
  grantKind: 'connector' | 'session' | 'api_key';
  grantId: string;
  method: string;
  route: string;
  path: string;
  query?: string;
  /** The request in words from Keystone's action catalogue ("Terminate a sandbox (sbx_4b1d9e)"); undefined when it names none. */
  title?: string;
  /** A redacted preview of the body (the body itself is never stored). */
  preview: Raw;
  category: string;
  reason: string;
  state: 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  consumedAt?: string;
  raw: Raw;
}

/** An AI agent connection and what it may do. */
export interface AgentConnector {
  id: string;
  clientId: string;
  clientName: string;
  authorizedAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  permissionSet: PermissionSet;
  projectIds: string[];
  /** Undefined: never expires. */
  expiresAt?: string;
  maxVcpu?: number;
  maxMemMb?: number;
  settingsVersion: number;
  raw: Raw;
}

/** A change of a connection; a missing field keeps its value, null removes a limit. */
export interface AgentConnectorChange {
  permissionSet?: PermissionSet;
  projectIds?: string[];
  expiry?: '30d' | '90d' | 'never';
  maxVcpu?: number | null;
  maxMemMb?: number | null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const rec = (v: unknown): Raw => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : {});

function toApproval(raw: Raw): AgentApproval {
  return {
    id: str(raw.id),
    grantKind: str(raw.grant_kind) as AgentApproval['grantKind'],
    grantId: str(raw.grant_id),
    method: str(raw.method),
    route: str(raw.route),
    path: str(raw.path),
    query: optStr(raw.query),
    title: optStr(raw.title),
    preview: rec(raw.preview),
    category: str(raw.category),
    reason: str(raw.reason),
    state: str(raw.state) as AgentApproval['state'],
    createdAt: str(raw.created_at),
    expiresAt: str(raw.expires_at),
    decidedAt: optStr(raw.decided_at),
    consumedAt: optStr(raw.consumed_at),
    raw,
  };
}

/** A connection's monthly dollar cap; `ownerSet` false: the organization set it (it may only be lowered). */
export interface ConnectorSpendCap {
  id: string;
  limit: number;
  ownerSet: boolean;
}

/** A connection's cap, the highest limit the organization allows and what the person may do. */
export interface ConnectorSpendCapView {
  cap: ConnectorSpendCap | null;
  ceiling: number | null;
  ceilingSource?: string;
  canRaise: boolean;
  canRemove: boolean;
}

function toSpendCap(raw: Raw): ConnectorSpendCap {
  return { id: String(raw.id ?? ''), limit: typeof raw.limit === 'number' ? raw.limit : 0, ownerSet: raw.owner_set === true };
}

function toConnector(raw: Raw): AgentConnector {
  return {
    id: str(raw.id),
    clientId: str(raw.client_id),
    clientName: str(raw.client_name),
    authorizedAt: str(raw.authorized_at),
    lastUsedAt: optStr(raw.last_used_at),
    revokedAt: optStr(raw.revoked_at),
    permissionSet: str(raw.permission_set) as PermissionSet,
    projectIds: Array.isArray(raw.project_ids) ? raw.project_ids.filter((x): x is string => typeof x === 'string') : [],
    expiresAt: optStr(raw.expires_at),
    maxVcpu: optNum(raw.max_vcpu),
    maxMemMb: optNum(raw.max_mem_mb),
    settingsVersion: typeof raw.settings_version === 'number' ? raw.settings_version : 0,
    raw,
  };
}

export class AgentPermissions {
  constructor(private readonly t: Transport) {}

  /** The person's agent requests, newest first; only the waiting ones with `pending`. */
  async approvals(options: CallOptions & { pending?: boolean } = {}): Promise<AgentApproval[]> {
    const raw = await this.t.request<Raw>({
      method: 'GET',
      path: '/api/v1/me/agent-approvals',
      query: options.pending ? { state: 'pending' } : undefined,
      ...opts(options),
    });
    return (Array.isArray(raw?.approvals) ? raw.approvals : []).map((a) => toApproval(rec(a)));
  }

  /** One agent request. */
  async approval(id: string, options: CallOptions = {}): Promise<AgentApproval> {
    return toApproval(rec(await this.t.request<Raw>({ method: 'GET', path: `/api/v1/me/agent-approvals/${enc(id)}`, ...opts(options) })));
  }

  /** Approves a waiting request: its agent may repeat it once within 15 minutes. */
  async approve(id: string, options: CallOptions = {}): Promise<AgentApproval> {
    return toApproval(rec(await this.t.request<Raw>({ method: 'POST', path: `/api/v1/me/agent-approvals/${enc(id)}/approve`, ...opts(options) })));
  }

  /** Denies a waiting request: nothing runs. */
  async deny(id: string, options: CallOptions = {}): Promise<AgentApproval> {
    return toApproval(rec(await this.t.request<Raw>({ method: 'POST', path: `/api/v1/me/agent-approvals/${enc(id)}/deny`, ...opts(options) })));
  }

  /** The person's agent connections, live and disconnected. */
  async connectors(options: CallOptions = {}): Promise<AgentConnector[]> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/me/mcp-connectors', ...opts(options) });
    return (Array.isArray(raw?.connectors) ? raw.connectors : []).map((c) => toConnector(rec(c)));
  }

  /** Changes what a connection may do; giving it more is re-verified by the server. */
  async updateConnector(id: string, change: AgentConnectorChange, options: CallOptions = {}): Promise<AgentConnector> {
    const json: Raw = {};
    if (change.permissionSet !== undefined) json.permission_set = change.permissionSet;
    if (change.projectIds !== undefined) json.project_ids = change.projectIds;
    if (change.expiry !== undefined) json.expiry = change.expiry;
    if (change.maxVcpu !== undefined) json.max_vcpu = change.maxVcpu;
    if (change.maxMemMb !== undefined) json.max_mem_mb = change.maxMemMb;
    return toConnector(rec(await this.t.request<Raw>({ method: 'PATCH', path: `/api/v1/me/mcp-connectors/${enc(id)}`, json, ...opts(options) })));
  }

  /**
   * A connection's monthly spend cap and what bounds it. No billing access is needed for the
   * person's own connection.
   */
  async connectorSpendCap(id: string, options: CallOptions = {}): Promise<ConnectorSpendCapView> {
    const raw = rec(await this.t.request<Raw>({ method: 'GET', path: `/api/v1/me/mcp-connectors/${enc(id)}/spend-cap`, ...opts(options) }));
    const cap = raw.cap && typeof raw.cap === 'object' ? toSpendCap(raw.cap as Raw) : null;
    return {
      cap,
      ceiling: typeof raw.ceiling === 'number' ? raw.ceiling : null,
      ceilingSource: typeof raw.ceiling_source === 'string' ? raw.ceiling_source : undefined,
      canRaise: raw.can_raise === true,
      canRemove: raw.can_remove === true,
    };
  }

  /**
   * Sets a connection's monthly cap in US dollars: never above the organization's or a project's
   * cap (403 `above_org_cap`); a cap the organization set may only be lowered (403 `org_cap`).
   */
  async setConnectorSpendCap(id: string, limit: number, options: CallOptions = {}): Promise<ConnectorSpendCap> {
    return toSpendCap(rec(await this.t.request<Raw>({ method: 'PUT', path: `/api/v1/me/mcp-connectors/${enc(id)}/spend-cap`, json: { limit }, ...opts(options) })));
  }

  /** Removes a cap the person set (one the organization set: 403 `org_cap`). */
  async removeConnectorSpendCap(id: string, options: CallOptions = {}): Promise<void> {
    await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/me/mcp-connectors/${enc(id)}/spend-cap`, ...opts(options) });
  }

  /** Disconnects a connection: its sessions end at once. Returns how many ended. */
  async revokeConnector(id: string, options: CallOptions = {}): Promise<number> {
    const raw = await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/me/mcp-connectors/${enc(id)}`, ...opts(options) });
    return typeof raw?.sessions_ended === 'number' ? raw.sessions_ended : 0;
  }
}
