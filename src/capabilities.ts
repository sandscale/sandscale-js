// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import type { CallOptions, Transport } from './http.js';

type Raw = Record<string, unknown>;

/** What the caller can do here now (`sandscale.capabilities()`). Every figure is the server's. */
export interface Capabilities {
  plan: { code: string; name?: string; upgradable?: boolean };
  limits: {
    maxVcpuPerBox?: number;
    maxMemMb?: number;
    maxConcurrentBoxes?: number;
    runningBoxes?: number;
    maxTtlSeconds?: number;
    defaultTtlSeconds?: number;
    defaultVcpu?: number;
    defaultMemMb?: number;
    /** What the plan allows one box, before this region's hosts (maxVcpuPerBox is the lower). */
    planMaxVcpuPerBox?: number;
    planMaxMemMb?: number;
    /** The largest box a host of this region takes now (absent when no worker reports one). */
    regionMaxVcpuPerBox?: number;
    regionMaxMemMb?: number;
    sizeRegion?: string;
    /** Set when the region, not the plan, bounds the size: both numbers and why. */
    sizeNote?: string;
    /** The network modes `create` accepts now. */
    network: string[];
    /** Modes that exist but are not available, with the reason. */
    networkUnavailable: Record<string, string>;
    /** Open web for the organization now (Sandscale): offered or why not, and each box's limits. */
    openWeb?: CapabilitiesOpenWeb;
  };
  /** Set when no sandbox can start now whatever is chosen. */
  cannotStart?: { code: string; reason: string };
  /** minMemMb: the least memory the template runs in (builtin:desktop 2048, builtin:browser 1024); a start below it is refused. */
  templates: { id: string; startable: boolean; contains?: string; reason?: string; minMemMb?: number }[];
  features: Record<string, boolean>;
  regions: { id: string; status?: string }[];
  usage: CapabilitiesUsage;
  /** The plan's workstation limits and how many the organization has (the create form's own answer). */
  workstations: CapabilitiesWorkstations;
}

/** Open web (`network: "open_web"`) as the server reports it in the launch options. */
export interface CapabilitiesOpenWeb {
  offered: boolean;
  /** Why not: open_web_not_offered, network_not_in_plan, open_web_disabled (Sandscale), open_web_off_by_organization, open_web_account_standing, egress_monthly_cap_reached or egress_daily_cap_reached. */
  reason?: string;
  /** cell or organization, when a Sandscale kill switch holds it off. */
  killSwitch?: string;
  /** Per open web box. */
  mbps?: number;
  maxConnections?: number;
  newConnectionsPerSecond?: number;
  /** The organization's open web bytes of the UTC day (both directions) and its cap. */
  dailyCapBytes?: number;
  usedBytesToday?: number;
  resetsAt?: string;
  ports: number[];
  mailPortsBlocked: number[];
  /** The organization's own switch: `"on"`, or `"off"` when an administrator turned open web off. */
  organizationSwitch?: string;
  /** suspended, trust_limited, payment_restricted or compute_paused (with open_web_account_standing). */
  standing?: string;
  /** What open web needs, in the server's words. */
  requirements?: string[];
  /** The organization's open web bytes of the calendar month (UTC) and its cap. */
  monthlyCapBytes?: number;
  usedBytesThisMonth?: number;
  monthResetsAt?: string;
}

export type CapabilitiesWorkstations =
  | {
      available: true;
      used: number;
      /** `"unlimited"` when the plan has no count. */
      max: number | 'unlimited';
      maxVcpu?: number;
      /** The disk a sleeping workstation keeps, GB. */
      diskGb?: number;
      maxAwakeHours?: number;
      maxIdleMinutes?: number;
      canCreate: boolean;
      /** Set when a create would be refused now, as the server refuses it. */
      cannotCreate?: { code: string; reason: string };
    }
  | { available: false; code: string; reason: string };

export type CapabilitiesUsage =
  | {
      available: true;
      vcpuHoursUsed: number;
      /** `"unlimited"` when the plan has no cap. */
      vcpuHoursIncluded: number | 'unlimited';
      vcpuHoursRemaining?: number;
      /** When the window the numbers count in ends, as the server states it (never computed here). */
      resetsAt?: string;
      windowStart?: string;
      month?: string;
      dailyCapReached?: boolean;
      retryAt?: string;
    }
  | { available: false; code: string; reason: string };

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const obj = (v: unknown): Raw => (v && typeof v === 'object' ? (v as Raw) : {});
const list = (v: unknown): Raw[] => (Array.isArray(v) ? (v.filter((e) => e && typeof e === 'object') as Raw[]) : []);

/**
 * Reads launch options, quota, usage, regions and the workstation options and returns one answer.
 * Usage needs billing:read and the region list or workstations may be unavailable: each is reported
 * as missing instead of failing the call.
 */
export async function capabilities(t: Transport, options: CallOptions = {}): Promise<Capabilities> {
  const call = (path: string) => t.request<Raw>({ method: 'GET', path, region: options.region, signal: options.signal });
  const [opts, quota, usageRaw, regionsRaw, workstationsRaw] = await Promise.all([
    call('/api/v1/sandbox/launch-options'),
    call('/api/v1/sandbox/quota'),
    call('/api/v1/sandscale/usage').then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    ),
    call('/api/v1/regions').catch(() => ({}) as Raw),
    call('/api/v1/workstations/launch-options').then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    ),
  ]);

  const size = obj(opts.size);
  const ttl = obj(opts.ttl);
  const network: string[] = [];
  const networkUnavailable: Record<string, string> = {};
  for (const o of list(obj(opts.network).options)) {
    const value = str(o.value);
    if (!value) continue;
    if (o.available === true) network.push(value);
    else networkUnavailable[value] = str(o.reason) ?? 'not available';
  }
  const out: Capabilities = {
    plan: { code: str(quota.plan) ?? '' },
    limits: {
      maxVcpuPerBox: num(size.max_cpu),
      maxMemMb: num(size.max_mem_mb),
      maxConcurrentBoxes: num(quota.max_instances),
      runningBoxes: num(quota.active_instances),
      maxTtlSeconds: num(ttl.max_seconds),
      defaultTtlSeconds: num(ttl.default_seconds),
      defaultVcpu: num(size.default_cpu),
      defaultMemMb: num(size.default_mem_mb),
      planMaxVcpuPerBox: num(size.plan_max_cpu),
      planMaxMemMb: num(size.plan_max_mem_mb),
      regionMaxVcpuPerBox: num(size.region_max_cpu),
      regionMaxMemMb: num(size.region_max_mem_mb),
      sizeRegion: str(size.region),
      sizeNote: str(size.region_note),
      network,
      networkUnavailable,
      openWeb: openWebOf(obj(opts.network)),
    },
    templates: list(opts.templates).map((tpl) => ({
      id: String(tpl.id ?? ''),
      startable: tpl.startable === true,
      contains: str(tpl.description),
      reason: str(tpl.reason),
      minMemMb: num(tpl.min_mem_mb),
    })),
    features: Object.fromEntries(Object.entries(obj(opts.features)).map(([k, v]) => [k, obj(v).available === true])),
    regions: list(regionsRaw.regions)
      .map((r) => ({ id: str(r.id) ?? str(r.region) ?? str(r.name) ?? '', status: str(r.status) }))
      .filter((r) => r.id !== ''),
    usage: usageOf(usageRaw),
    workstations: workstationsOf(workstationsRaw),
  };
  if (str(quota.plan_name)) out.plan.name = str(quota.plan_name);
  if (typeof quota.plan_upgradable === 'boolean') out.plan.upgradable = quota.plan_upgradable;
  if (opts.can_start === false) {
    const r = obj(opts.refusal);
    out.cannotStart = { code: str(r.code) ?? '', reason: str(r.message) ?? '' };
  }
  return out;
}

function workstationsOf(r: { ok: true; v: Raw } | { ok: false; e: unknown }): CapabilitiesWorkstations {
  if (!r.ok) {
    const e = r.e as { code?: string; message?: string };
    return { available: false, code: e.code ?? 'unavailable', reason: e.message ?? 'the workstation limits could not be read' };
  }
  const l = obj(r.v.limits);
  const max = num(l.max_workstations) ?? 0;
  const out: CapabilitiesWorkstations = {
    available: true,
    used: num(l.used) ?? 0,
    max: max < 0 ? 'unlimited' : max,
    maxVcpu: num(l.max_vcpu),
    diskGb: num(l.disk_gb),
    maxAwakeHours: num(l.max_awake_hours),
    maxIdleMinutes: num(l.max_idle_minutes),
    canCreate: r.v.can_create === true,
  };
  if (r.v.can_create !== true) {
    const f = obj(r.v.refusal);
    if (str(f.code)) out.cannotCreate = { code: str(f.code) ?? '', reason: str(f.message) ?? '' };
  }
  return out;
}

function usageOf(r: { ok: true; v: Raw } | { ok: false; e: unknown }): CapabilitiesUsage {
  if (!r.ok) {
    const e = r.e as { code?: string; message?: string };
    return { available: false, code: e.code ?? 'unavailable', reason: e.message ?? 'the usage could not be read' };
  }
  const u = r.v;
  const included = num(obj(u.limits).vcpu_seconds);
  const used = num(u.vcpu_seconds_used) ?? 0;
  const left = num(u.vcpu_seconds_left);
  const period = obj(u.period);
  const daily = obj(u.daily);
  const out: CapabilitiesUsage = {
    available: true,
    vcpuHoursUsed: used / 3600,
    vcpuHoursIncluded: included !== undefined && included >= 0 ? included / 3600 : 'unlimited',
  };
  if (included !== undefined && included >= 0 && left !== undefined && left >= 0) out.vcpuHoursRemaining = left / 3600;
  if (str(period.resets_at)) out.resetsAt = str(period.resets_at);
  if (str(period.starts_at)) out.windowStart = str(period.starts_at);
  if (str(u.month)) out.month = str(u.month);
  if (daily.at_cap === true) {
    out.dailyCapReached = true;
    if (str(daily.retry_at)) out.retryAt = str(daily.retry_at);
  }
  return out;
}

/** The launch options' network.open_web, or undefined when the server reports none (Keystone). */
export function openWebOf(network: Raw): CapabilitiesOpenWeb | undefined {
  const ow = network.open_web;
  if (!ow || typeof ow !== 'object') return undefined;
  const o = ow as Raw;
  const limits = obj(o.limits);
  const usage = obj(o.usage);
  const ints = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []);
  return {
    offered: o.offered === true,
    reason: str(o.reason),
    killSwitch: str(o.kill_switch),
    mbps: num(limits.mbps),
    maxConnections: num(limits.max_connections),
    newConnectionsPerSecond: num(limits.new_connections_per_second),
    dailyCapBytes: num(limits.daily_cap_bytes) ?? num(usage.cap_bytes),
    usedBytesToday: num(usage.reserved_bytes),
    resetsAt: str(usage.reset_at),
    ports: ints(o.ports),
    mailPortsBlocked: ints(o.mail_ports_blocked),
    organizationSwitch: str(o.organization_switch),
    standing: str(o.standing),
    requirements: Array.isArray(o.requirements) ? o.requirements.filter((x): x is string => typeof x === 'string') : undefined,
    monthlyCapBytes: num(usage.month_cap_bytes),
    usedBytesThisMonth: num(usage.month_used_bytes),
    monthResetsAt: str(usage.month_reset_at),
  };
}
