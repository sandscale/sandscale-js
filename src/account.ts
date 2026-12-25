// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { enc, type CallOptions, type Transport } from './http.js';
import { date, opts } from './sandboxes.js';
import { hideSecret, withoutSecrets } from './secret.js';
import type {
  ApiKey,
  ApiKeyList,
  Billing,
  ChangePlanOptions,
  Checkout,
  CreateApiKeyOptions,
  CreatedApiKey,
  CreditBalance,
  GithubLinkStart,
  Identity,
  PlanOffer,
  PlanState,
  RegionInfo,
  RotateApiKeyOptions,
  Usage,
} from './models.js';

type Raw = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const rec = (v: unknown): Raw => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : {});

function toIdentity(raw: Raw): Identity {
  return {
    githubLinked: raw.github_linked === true,
    githubLinkedAt: date(raw.github_linked_at),
    githubAccountOldEnough: raw.github_account_old_enough === true,
    cardVerified: raw.card_verified === true,
    cardRefusal: optStr(raw.card_refusal),
    raw,
  };
}

function toOffer(raw: Raw): PlanOffer {
  return {
    plan: str(raw.plan),
    name: str(raw.name),
    monthlyMinor: num(raw.monthly_minor),
    annualMonthlyMinor: num(raw.annual_monthly_minor),
    currency: str(raw.currency),
    perSeat: raw.per_seat === true,
    includedVcpuHours: num(raw.included_vcpu_hours),
    maxConcurrentBoxes: num(raw.max_concurrent_boxes),
    maxVcpuPerBox: num(raw.max_vcpu_per_box),
    networkEgress: raw.network_egress === true,
    maxLeaseHours: num(raw.max_lease_hours),
    maxConcurrentLeases: num(raw.max_concurrent_leases),
    maxVcpuPerLease: num(raw.max_vcpu_per_lease),
    leaseNetwork: str(raw.lease_network),
    maxLabHosts: num(raw.max_lab_hosts),
    labHostsPerSeat: raw.lab_hosts_per_seat === true,
    maxVaultStores: num(raw.max_vault_stores),
    maxVaultSecrets: num(raw.max_vault_secrets),
    objectStorageGb: num(raw.object_storage_gb),
    overageAllowed: raw.overage_allowed === true,
    overageMinorPerVcpuHour: num(raw.overage_minor_per_vcpu_hour),
    networkMode: str(raw.network_mode),
    networkNote: str(raw.network_note),
    vcpuKind: str(raw.vcpu_kind),
    overageDefaultOn: raw.overage_default_on === true,
    defaultSpendCapUsd: num(raw.default_spend_cap_usd),
    maxSessionHours: num(raw.max_session_hours),
    burstMultiplier: num(raw.burst_multiplier),
    maxWorkspaces: num(raw.max_workspaces),
    publicPreviews: raw.public_previews === true,
    auditRetentionDays: num(raw.audit_retention_days),
    features: strs(raw.features),
    raw,
  };
}

function toState(raw: Raw): PlanState {
  return {
    plan: str(raw.plan),
    interval: optStr(raw.interval),
    paidSeats: num(raw.paid_seats),
    overageEnabled: raw.overage_enabled === true,
    subscriptionStatus: optStr(raw.subscription_status),
    currentPeriodEnd: date(raw.current_period_end),
    cancelAtPeriodEnd: raw.cancel_at_period_end === true,
    pendingPlan: optStr(raw.pending_plan),
    pendingInterval: optStr(raw.pending_interval),
    pendingEffectiveAt: date(raw.pending_effective_at),
    pendingSeats: typeof raw.pending_seats === 'number' ? raw.pending_seats : undefined,
    paymentMethodMissing: raw.payment_method_missing === true,
    raw,
  };
}

function toBalance(raw: Raw): CreditBalance {
  return {
    month: str(raw.month),
    resetsAt: date(raw.resets_at),
    periodStart: date(raw.period_start),
    periodEnd: date(raw.period_end),
    periodKind: str(raw.period_kind),
    allowanceProrated: raw.allowance_prorated === true,
    includedVcpuHours: str(raw.included_vcpu_hours),
    usedVcpuHours: str(raw.used_vcpu_hours),
    remainingVcpuHours: str(raw.remaining_vcpu_hours),
    overageVcpuHours: str(raw.overage_vcpu_hours),
    raw,
  };
}

function toApiKey(raw: Raw): ApiKey {
  return {
    id: str(raw.id),
    name: str(raw.name),
    keyPrefix: str(raw.key_prefix),
    scopes: strs(raw.scopes),
    expiresAt: date(raw.expires_at),
    lastUsedAt: date(raw.last_used_at),
    revokedAt: date(raw.revoked_at),
    createdAt: date(raw.created_at),
    state: str(raw.state),
    raw: withoutSecrets(raw, 'key'),
  };
}

function toCreatedKey(raw: Raw): CreatedApiKey {
  const key = {
    ...toApiKey(raw),
    rotatedFrom: optStr(raw.rotated_from),
    previousExpiresAt: date(raw.previous_expires_at),
  };
  return hideSecret(key, 'key', raw.key) as CreatedApiKey;
}

/**
 * The account of your organization: Sandscale billing, usage across regions, the regions and your
 * API keys. The server decides every plan, price and limit; these calls only carry your request
 * and its answer. Billing needs an organization id (`orgId`); plan changes and API keys need your
 * own sign-in token, not an API key.
 */
export class Account {
  constructor(private readonly t: Transport) {}

  private org(): string {
    return enc(this.t.requireOrg());
  }

  /**
   * The open source maintainer program: the organization's applications (status, decision and
   * reason), its live or latest term, "What we look for" and whether it may apply now. The server
   * decides all of it; applying is a signed-in person's, in the console.
   */
  async openSourceProgram(options: CallOptions = {}): Promise<OpenSourceProgram> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/orgs/${this.org()}/sandscale/billing/open-source-program`, ...opts(options) });
    const p = raw.program && typeof raw.program === 'object' ? rec(raw.program) : undefined;
    return {
      canApply: raw.can_apply === true,
      applyRefusal: optStr(raw.apply_refusal),
      renewal: raw.renewal === true,
      benefitMonths: num(raw.benefit_months),
      noticeDays: num(raw.notice_days),
      guide: (Array.isArray(raw.guide) ? raw.guide : []).map((g) => ({ key: str(rec(g).key), text: str(rec(g).text) })),
      applications: (Array.isArray(raw.applications) ? raw.applications : []).map((a) => {
        const r = rec(a);
        return { id: str(r.id), repository: str(r.repository), githubUsername: str(r.github_username), status: str(r.status),
          renewal: r.renewal === true, requestedAt: date(r.requested_at), decidedAt: date(r.decided_at), decisionReason: optStr(r.decision_reason) };
      }),
      program: p && { id: str(p.id), repository: str(p.repository), termStart: date(p.term_start), termEnd: date(p.term_end),
        benefit: str(p.benefit), afterEnd: str(p.after_end), live: p.live === true, renewed: p.renewed === true },
      raw,
    };
  }

  /**
   * The holiday compute boost as the organization sees it: whether the promotion is open, what a
   * claim gives this organization, its claim (hours, used, left, when it ends) and whether the
   * signed-in caller may claim now (`canClaim`, `reason`). The server decides all of it; claiming
   * is a signed-in person's (the Owner), in the console, never an API key's.
   */
  async holidayBoost(options: CallOptions = {}): Promise<HolidayBoost> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/orgs/${this.org()}/sandscale/billing/holiday-boost`, ...opts(options) });
    const o = raw.offer && typeof raw.offer === 'object' ? rec(raw.offer) : undefined;
    const c = raw.claim && typeof raw.claim === 'object' ? rec(raw.claim) : undefined;
    const bf = o && o.before && typeof o.before === 'object' ? rec(o.before) : undefined;
    return {
      open: raw.open === true,
      claimed: raw.claimed === true,
      canClaim: raw.can_claim === true,
      reason: optStr(raw.reason),
      message: optStr(raw.message),
      offer: o && { plan: str(o.plan), extraHours: num(o.extra_hours), planHours: num(o.plan_hours), multiplier: num(o.multiplier),
        dailyHours: num(o.daily_hours), maxBoxes: num(o.max_boxes), maxVcpuPerBox: num(o.max_vcpu_per_box), maxBoxMemoryGib: num(o.max_box_memory_gib),
        maxMemoryGib: num(o.max_memory_gib), endsAt: date(o.ends_at), headline: str(o.headline), details: strs(o.details),
        before: bf && { dailyHours: num(bf.daily_hours), maxBoxes: num(bf.max_boxes), maxVcpuPerBox: num(bf.max_vcpu_per_box), maxBoxMemoryGib: num(bf.max_box_memory_gib) },
        finePrint: strs(o.fine_print) },
      claim: c && { plan: str(c.plan), extraHours: num(c.extra_hours), usedHours: num(c.used_hours), leftHours: num(c.left_hours),
        claimedAt: date(c.claimed_at), endsAt: date(c.ends_at), active: c.active === true, dailyFactor: num(c.daily_factor),
        boxFactor: num(c.box_factor), vcpuFactor: num(c.vcpu_factor), maxVcpuPerBox: num(c.max_vcpu_per_box), maxMemoryGib: num(c.max_memory_gib) },
      retryAt: date(raw.retry_at),
      raw,
    };
  }

  /** The plan state, the offer in force, the credit balance and the price book. */
  async billing(options: CallOptions = {}): Promise<Billing> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/orgs/${this.org()}/sandscale/billing`, ...opts(options) });
    return {
      state: toState(rec(raw.state)),
      offer: toOffer(rec(raw.offer)),
      balance: toBalance(rec(raw.balance)),
      plans: (Array.isArray(raw.plans) ? raw.plans : []).map((p) => toOffer(rec(p))),
      seatsInUse: num(raw.seats_in_use),
      suspendedMembers: (Array.isArray(raw.suspended_members) ? raw.suspended_members : []).map((m) => rec(m)),
      openCharge: raw.open_charge && typeof raw.open_charge === 'object' ? rec(raw.open_charge) : undefined,
      raw,
    };
  }

  /**
   * Changes the plan of a live subscription: an upgrade or more Team seats is charged to the card
   * first and applies only when the payment succeeds (prorated); a downgrade or fewer seats takes
   * effect at the period end. 409 `checkout_required` without a subscription: start one with
   * {@link checkout}. 402 `payment_declined`, `payment_authentication_required` or
   * `payment_method_required` leave the plan unchanged (the error body names `next_step` and, for
   * authentication, `hosted_invoice_url`); 409 `charge_in_progress`, `charge_not_applied` or
   * `pending_change`. Returns the plan state.
   */
  async changePlan(options: ChangePlanOptions): Promise<PlanState> {
    const json: Raw = { plan: options.plan };
    if (options.interval !== undefined) json.interval = options.interval;
    if (options.seats !== undefined) json.seats = options.seats;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/orgs/${this.org()}/sandscale/billing/plan`, json, ...opts(options) });
    return toState(rec(raw.state ?? raw));
  }

  /** Withdraws a waiting downgrade or seat decrease (409 `no_pending_change` without one). */
  async cancelPendingPlanChange(options: CallOptions = {}): Promise<PlanState> {
    const raw = await this.t.request<Raw>({ method: 'DELETE', path: `/api/v1/orgs/${this.org()}/sandscale/billing/plan/pending`, ...opts(options) });
    return toState(rec(raw?.state ?? raw ?? {}));
  }

  /** Turns pay-as-you-go overage on or off (409 `overage_not_in_plan` on Free). Needs a signed-in person. */
  async setOverage(enabled: boolean, options: CallOptions = {}): Promise<PlanState> {
    const raw = await this.t.request<Raw>({ method: 'PUT', path: `/api/v1/orgs/${this.org()}/sandscale/billing/overage`, json: { enabled }, ...opts(options) });
    return toState(rec(raw.state ?? raw));
  }

  /** Starts a Checkout session for Pro or Team; open the returned `url` to pay. */
  async checkout(options: ChangePlanOptions & { plan: 'pro' | 'max' | 'team' }): Promise<Checkout> {
    const json: Raw = { plan: options.plan };
    if (options.interval !== undefined) json.interval = options.interval;
    if (options.seats !== undefined) json.seats = options.seats;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/orgs/${this.org()}/sandscale/billing/checkout`, json, ...opts(options) });
    return { id: str(raw.id), url: str(raw.url), plan: str(raw.plan), interval: str(raw.interval), seats: num(raw.seats), expiresAt: date(raw.expires_at), raw };
  }

  /** Usage of the month across every region: vCPU seconds used and left, and the boxes running. */
  async usage(options: CallOptions = {}): Promise<Usage> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandscale/usage', ...opts(options) });
    const usage: Usage = {
      month: str(raw.month),
      vcpuSecondsUsed: num(raw.vcpu_seconds_used),
      vcpuSecondsLeft: num(raw.vcpu_seconds_left),
      runningBoxes: num(raw.running_boxes),
      runningByRegion: Object.fromEntries(Object.entries(rec(raw.running_by_region)).filter((e): e is [string, number] => typeof e[1] === 'number')),
      raw,
    };
    if (raw.limits) {
      const l = rec(raw.limits);
      usage.limits = {
        plan: str(l.plan),
        maxBoxes: num(l.max_boxes),
        vcpuSeconds: num(l.vcpu_seconds),
        gpus: l.gpus === true,
        fairUse: l.fair_use === true,
        dailyVcpuSeconds: num(l.daily_vcpu_seconds),
        rampDays: num(l.ramp_days),
        rampMaxBoxes: num(l.ramp_max_boxes),
        rampDailyVcpuSeconds: num(l.ramp_daily_vcpu_seconds),
        trustGithubMinAgeDays: num(l.trust_github_min_age_days),
      };
    }
    if (raw.daily) {
      const d = rec(raw.daily);
      usage.daily = {
        windowSeconds: num(d.window_seconds),
        usedVcpuSeconds: num(d.used_vcpu_seconds),
        limitVcpuSeconds: num(d.limit_vcpu_seconds),
        leftVcpuSeconds: num(d.left_vcpu_seconds),
        atCap: d.at_cap === true,
        retryAt: date(d.retry_at),
      };
    }
    if (raw.period) {
      const p = rec(raw.period);
      usage.period = {
        startsAt: date(p.starts_at),
        resetsAt: date(p.resets_at),
        usedVcpuSeconds: num(p.used_vcpu_seconds),
        limitVcpuSeconds: num(p.limit_vcpu_seconds),
        leftVcpuSeconds: num(p.left_vcpu_seconds),
      };
    }
    if (raw.ramp) {
      const r = rec(raw.ramp);
      usage.ramp = {
        active: r.active === true,
        endsAt: date(r.ends_at),
        maxBoxes: num(r.max_boxes),
        dailyVcpuSeconds: num(r.daily_vcpu_seconds),
        trustSignals: strs(r.trust_signals),
        liftWith: strs(r.lift_with),
        githubMinAgeDays: typeof r.github_min_age_days === 'number' ? r.github_min_age_days : undefined,
      };
    }
    if (raw.free) usage.freeClaim = optStr(rec(raw.free).claim);
    if (raw.code_mode) {
      const c = rec(raw.code_mode);
      usage.codeMode = { runs: num(c.runs), vcpuSeconds: num(c.vcpu_seconds) };
    }
    return usage;
  }

  /** What your login linked: a GitHub account old enough lifts the new-account ramp. */
  async identity(options: CallOptions = {}): Promise<Identity> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: '/api/v1/sandscale/identity', ...opts(options) });
    return toIdentity(raw);
  }

  /**
   * Starts linking a GitHub account (a person signed in, not an API key). Send the person to the
   * returned `authorizeUrl`; GitHub returns them with a code, which `githubComplete` finishes with `state`.
   * A GitHub account another Sandscale login holds is refused `account_exists`.
   */
  async githubStart(options: CallOptions = {}): Promise<GithubLinkStart> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: '/api/v1/sandscale/identity/github/start', ...opts(options) });
    return { authorizeUrl: str(raw.authorize_url), state: str(raw.state), expiresAt: date(raw.expires_at) };
  }

  /** Finishes a GitHub link with the code GitHub returned and the `state` `githubStart` gave. */
  async githubComplete(code: string, state: string, options: CallOptions = {}): Promise<Identity> {
    const raw = await this.t.request<Raw>({ method: 'POST', path: '/api/v1/sandscale/identity/github/complete', json: { code, state }, ...opts(options) });
    return toIdentity(raw);
  }

  /** The regions the server lists (public). */
  async regions(options: CallOptions = {}): Promise<RegionInfo[]> {
    const raw = await this.t.request<{ regions?: Raw[] }>({ method: 'GET', path: '/api/v1/regions', ...opts(options) });
    return (raw.regions ?? []).map((r) => ({ id: str(r.id), status: str(r.status), apiUrl: optStr(r.api_url), raw: r }));
  }

  async listApiKeys(options: CallOptions = {}): Promise<ApiKeyList> {
    const raw = await this.t.request<{ api_keys?: Raw[]; limits?: { max_days?: number; max_active?: number } }>({
      method: 'GET',
      path: '/api/v1/account/api-keys',
      ...opts(options),
    });
    return { apiKeys: (raw.api_keys ?? []).map(toApiKey), limits: { maxDays: raw.limits?.max_days, maxActive: raw.limits?.max_active } };
  }

  /**
   * Creates a personal API key. The key itself is the non-enumerable `key` property of the
   * result, shown once: it is not in `JSON.stringify`, `console.log` or `raw`.
   */
  async createApiKey(options: CreateApiKeyOptions): Promise<CreatedApiKey> {
    const expires = options.expiresAt instanceof Date ? options.expiresAt.toISOString() : options.expiresAt;
    const json: Raw = { name: options.name, expires_at: expires };
    if (options.scopes !== undefined) json.scopes = options.scopes;
    const raw = await this.t.request<Raw>({ method: 'POST', path: '/api/v1/account/api-keys', json, ...opts(options) });
    return toCreatedKey(raw);
  }

  /** Replaces a key with a new one; the old one keeps working for `overlapSeconds`. */
  async rotateApiKey(id: string, options: RotateApiKeyOptions = {}): Promise<CreatedApiKey> {
    const json: Raw | undefined = options.overlapSeconds !== undefined ? { overlap_seconds: options.overlapSeconds } : undefined;
    const raw = await this.t.request<Raw>({ method: 'POST', path: `/api/v1/account/api-keys/${enc(id)}/rotate`, json, ...opts(options) });
    return toCreatedKey(raw);
  }

  async deleteApiKey(id: string, options: CallOptions = {}): Promise<void> {
    await this.t.request({ method: 'DELETE', path: `/api/v1/account/api-keys/${enc(id)}`, ...opts(options) });
  }
}

/** The holiday compute boost as the organization sees it (`account.holidayBoost()`). Read only: claiming is a person's, in the console. */
export interface HolidayBoost {
  /** The promotion is switched on and inside its window. */
  open: boolean;
  claimed: boolean;
  /** The caller may claim now; always false for an API key. `reason` names why not (`boost_off`, `boost_window`, `boost_plan`, `boost_sold_out`, `boost_person_claimed`, `boost_owner_only`, `boost_email_unverified`, `boost_not_eligible`, `boost_needs_verification`, `boost_email_disposable`, `boost_internal`, `boost_org_too_new`, `boost_region`). */
  canClaim: boolean;
  reason?: string;
  message?: string;
  /** What a claim gives this organization (the plan's extra hours and raised limits; a limit of 0 is no cap or unchanged). */
  offer?: {
    plan: string; extraHours: number; planHours: number; multiplier: number; dailyHours: number; maxBoxes: number;
    maxVcpuPerBox: number; maxBoxMemoryGib: number; maxMemoryGib: number; endsAt?: Date; headline: string; details: string[];
    /** The plan's own values of the limits the boost raises (0: no cap). */
    before?: { dailyHours: number; maxBoxes: number; maxVcpuPerBox: number; maxBoxMemoryGib: number };
    /** The claim's terms in short lines. */
    finePrint: string[];
  };
  /** The organization's claim; `active` while its hours and raised limits apply. */
  claim?: {
    plan: string; extraHours: number; usedHours: number; leftHours: number; claimedAt?: Date; endsAt?: Date; active: boolean;
    dailyFactor: number; boxFactor: number; vcpuFactor: number; maxVcpuPerBox: number; maxMemoryGib: number;
  };
  /** When the organization may claim, with reason `boost_org_too_new`. */
  retryAt?: Date;
  raw: Record<string, unknown>;
}

/** The open source maintainer program as the organization sees it (`account.openSourceProgram()`). */
export interface OpenSourceProgram {
  /** Whether an application is accepted now; `applyRefusal` names why not (`application_pending`, `oss_program_live`, ...). */
  canApply: boolean;
  applyRefusal?: string;
  /** The next application renews the live term. */
  renewal: boolean;
  benefitMonths: number;
  noticeDays: number;
  /** "What we look for", from the server's guide. */
  guide: { key: string; text: string }[];
  applications: {
    id: string; repository: string; githubUsername: string; status: string; renewal: boolean;
    requestedAt?: Date; decidedAt?: Date; decisionReason?: string;
  }[];
  /** The live term, else the latest one. `afterEnd` is `free` or `paid_pro`; overage stays off while it is live. */
  program?: { id: string; repository: string; termStart?: Date; termEnd?: Date; benefit: string; afterEnd: string; live: boolean; renewed: boolean };
  raw: Record<string, unknown>;
}
