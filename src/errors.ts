// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

/**
 * Every error the SDK throws for an answer of the Sandscale API is a SandscaleError carrying
 * the server's own `code` and `message`. The subclasses only sort those answers so callers can
 * catch a family (limits, entitlement, region, kill switch); the server decides every refusal,
 * the SDK never refuses a call on its own.
 */
export class SandscaleError extends Error {
  /** HTTP status of the answer (0 when no answer was received). */
  readonly status: number;
  /** The server's error code, e.g. `quota_exceeded`, `kill_switch_engaged`. */
  readonly code: string;
  /** The server's request id, when it sent one; quote it when you contact support. */
  readonly requestId?: string;
  /** Structured details the server sent (`error.detail` or `error.details`). */
  readonly details?: unknown;
  /** The region the server names in the answer (`wrong_region` answers carry it). */
  readonly region?: string;
  /** The API origin of that region (`region_url` of a `wrong_region` answer), when sent. */
  readonly regionUrl?: string;

  constructor(status: number, code: string, message: string, extra: ErrorExtra = {}) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
    this.requestId = extra.requestId;
    this.details = extra.details;
    this.region = extra.region;
    this.regionUrl = extra.regionUrl;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * The next step the server names with a refusal (`detail.next`: the templates to use, the plan
   * that lifts a limit, when to retry), when it sent one.
   */
  get next(): Record<string, unknown> | undefined {
    const d = this.details;
    if (typeof d !== 'object' || d === null) return undefined;
    const next = (d as Record<string, unknown>).next;
    return typeof next === 'object' && next !== null && !Array.isArray(next) ? (next as Record<string, unknown>) : undefined;
  }
}

/**
 * The ledger's refusal as the server sent it (`limit` in the answer of a refused start): the limit
 * that refused and, for the Free fair-use codes, when to try again.
 */
export interface FairUseLimit {
  /** `daily_vcpu_hours`, `vcpu_hours`, `free_plan`, `ramp_boxes`, `ramp_daily_vcpu_hours` or `ramp_leases` (a build host lease). */
  limit?: string;
  plan?: string;
  allowed?: number;
  used?: number;
  allowedVcpuSeconds?: number;
  usedVcpuSeconds?: number;
  /** When the rolling 24-hour cap next has room. */
  retryAt?: Date;
  /** When the Free allowance renews (the organization's billing anniversary). */
  resetsAt?: Date;
  /** When the new-account ramp ends by itself. */
  rampEndsAt?: Date;
  /**
   * What is offered to lift the new-account limit now: `github_account` only, a GitHub account older
   * than `liftGithubMinAgeDays` linked by the person.
   */
  lift: string[];
  /** How old the linked GitHub account must be, in days. */
  liftGithubMinAgeDays?: number;
}

/**
 * What a plan refusal names (`feature_not_in_plan`): the feature, the lowest plan that includes it
 * and the sentences the server wrote for the customer. Every field is the server's, as sent.
 */
export interface PlanRefusal {
  /** The price book feature, e.g. `sandscale.sso`. */
  feature?: string;
  /** The feature's name, e.g. `Single sign-on`. */
  featureTitle?: string;
  /** What the feature gives, one sentence. */
  gives?: string;
  /** The lowest plan that includes it, e.g. `team`. */
  plan?: string;
  /** How the customer reads that plan, e.g. `Team`. */
  planName?: string;
}

/**
 * The limit a 402 names in its details: the plan, which limit refused and, where the server sent
 * them, the value in use and the largest the plan allows (`max_*`).
 */
export interface LimitInfo {
  plan?: string;
  limit?: string;
  used?: number;
  max?: number;
}

export interface ErrorExtra {
  requestId?: string;
  plan?: PlanRefusal;
  limitInfo?: LimitInfo;
  /** The ledger's refusal (`limit` in the answer, or `details.limit`), as sent. */
  limit?: Record<string, unknown>;
  details?: unknown;
  region?: string;
  regionUrl?: string;
  retryAfterMs?: number;
}

/** 400 or 422: the request was refused as invalid. */
export class InvalidRequestError extends SandscaleError {}
/** 401: the API key or token is missing, expired, revoked or of another region. */
export class AuthenticationError extends SandscaleError {}
/** 403: the caller may not do this (role, policy, host access rules). */
export class PermissionDeniedError extends SandscaleError {}
/** 404: not found, or not visible to the caller. */
export class NotFoundError extends SandscaleError {}
/** 409: the resource is not in a state that allows the call (paused, ended, busy). */
export class ConflictError extends SandscaleError {}
/** A plan, quota or usage limit refused the call (402, or a quota or limit code). */
export class LimitExceededError extends SandscaleError {
  /** How long the server asked to wait (Retry-After), in milliseconds; 0 when it did not say. */
  readonly retryAfterMs: number;
  /** The plan and limit the answer names (402 limit codes), as sent; empty when it named none. */
  readonly limitInfo: LimitInfo;
  constructor(status: number, code: string, message: string, extra: ErrorExtra = {}) {
    super(status, code, message, extra);
    this.retryAfterMs = extra.retryAfterMs ?? 0;
    this.limitInfo = extra.limitInfo ?? {};
  }
}
function toDate(v: unknown): Date | undefined {
  if (typeof v !== 'string') return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
function toNum(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined;
}
function toFairUse(raw: Record<string, unknown> | undefined): FairUseLimit {
  const r = raw ?? {};
  return {
    limit: typeof r.limit === 'string' ? r.limit : undefined,
    plan: typeof r.plan === 'string' ? r.plan : undefined,
    allowed: toNum(r.allowed),
    used: toNum(r.used),
    allowedVcpuSeconds: toNum(r.allowed_vcpu_seconds),
    usedVcpuSeconds: toNum(r.used_vcpu_seconds),
    retryAt: toDate(r.retry_at),
    resetsAt: toDate(r.resets_at),
    rampEndsAt: toDate(r.ramp_ends_at),
    lift: Array.isArray(r.lift) ? r.lift.filter((x): x is string => typeof x === 'string') : [],
    liftGithubMinAgeDays: toNum(r.lift_github_min_age_days),
  };
}

/**
 * 429 `free_daily_limit`: the Free plan's vCPU-hours of the last 24 hours are used. Running boxes are
 * paused (nothing is deleted); starts and resumes work again at `fairUse.retryAt`.
 */
export class FreeDailyLimitError extends LimitExceededError {
  readonly fairUse: FairUseLimit;
  constructor(status: number, code: string, message: string, extra: ErrorExtra = {}) {
    super(status, code, message, extra);
    this.fairUse = toFairUse(extra.limit);
  }
  /** When the cap next has room. */
  get retryAt(): Date | undefined {
    return this.fairUse.retryAt;
  }
}
/** 402 `free_monthly_limit`: the Free allowance of this billing period is used; it renews at `resetsAt`. */
export class FreeMonthlyLimitError extends LimitExceededError {
  readonly fairUse: FairUseLimit;
  constructor(status: number, code: string, message: string, extra: ErrorExtra = {}) {
    super(status, code, message, extra);
    this.fairUse = toFairUse(extra.limit);
  }
  get resetsAt(): Date | undefined {
    return this.fairUse.resetsAt;
  }
}
/**
 * 429 `free_new_account_limit`: a new account's boxes, daily vCPU-hours or build host leases are
 * capped. `lift` names what lifts it now: linking a GitHub account older than
 * `fairUse.liftGithubMinAgeDays` days, the only way offered; `rampEndsAt` is when it ends by
 * itself; `retryAt` is set for the daily cap.
 */
export class FreeNewAccountLimitError extends LimitExceededError {
  readonly fairUse: FairUseLimit;
  constructor(status: number, code: string, message: string, extra: ErrorExtra = {}) {
    super(status, code, message, extra);
    this.fairUse = toFairUse(extra.limit);
  }
  get lift(): string[] {
    return this.fairUse.lift;
  }
  get rampEndsAt(): Date | undefined {
    return this.fairUse.rampEndsAt;
  }
  get retryAt(): Date | undefined {
    return this.fairUse.retryAt;
  }
}
/** 403 `free_already_claimed`: another organization of your login holds the Free plan. */
export class FreeAlreadyClaimedError extends PermissionDeniedError {}
/**
 * 409 `account_exists`: one person has one Sandscale login. Sign in to your existing account. The
 * server gives the same answer whichever of the address, a GitHub account or a card matched.
 */
export class AccountExistsError extends ConflictError {}
/** 429: too many requests; retry after `retryAfterMs`. */
export class RateLimitError extends LimitExceededError {}
/** The organization's plan does not include this, or payment is required. */
export class EntitlementError extends SandscaleError {
  /** For `feature_not_in_plan`: the feature and the plan that includes it, as the server sent them. */
  readonly planRefusal: PlanRefusal;
  constructor(status: number, code: string, message: string, extra: ErrorExtra = {}) {
    super(status, code, message, extra);
    this.planRefusal = extra.plan ?? {};
  }
}
/** The call was sent to a region that cannot serve it (wrong region, region unavailable). */
export class RegionError extends SandscaleError {}
/** A kill switch (the organization's or Sandscale's) stopped the call. */
export class KillSwitchError extends SandscaleError {}
/** 5xx: the server could not answer the call. */
export class ServerError extends SandscaleError {
  /** How long the server asked to wait (Retry-After), in milliseconds; 0 when it did not say. */
  readonly retryAfterMs: number;
  constructor(status: number, code: string, message: string, extra: ErrorExtra = {}) {
    super(status, code, message, extra);
    this.retryAfterMs = extra.retryAfterMs ?? 0;
  }
  /** True when the same call may succeed a moment later (502, 503 and 504 answers). */
  get retryable(): boolean {
    return this.status === 502 || this.status === 503 || this.status === 504;
  }
}
/** 503: the service cannot answer now and says so; retry after `retryAfterMs`. */
export class ServiceUnavailableError extends ServerError {}
/** 503 `sandbox_waking`: the sandbox is resuming from a pause; retry the call after `retryAfterMs`. */
export class SandboxWakingError extends ServiceUnavailableError {}
/**
 * 503 `image_updating`: Sandscale is updating the template's image on its sandbox hosts and the host
 * the start was placed on does not have it yet. Nothing was started; start again after `retryAfterMs`,
 * or start with `queue: true`, which waits until a host has it.
 */
export class ImageUpdatingError extends ServiceUnavailableError {}
/** No answer: the connection failed or the call timed out. */
export class ConnectionError extends SandscaleError {
  constructor(message: string, cause?: unknown) {
    super(0, 'connection_error', message);
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** Thrown before any call when the client cannot be configured safely. */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const ENTITLEMENT_CODES = new Set(['not_entitled', 'payment_required', 'service_not_entitled']);
/** 503 codes that are a moment's refusal (fail closed), never an entitlement answer. */
const UNAVAILABLE_CODES = new Set(['entitlement_unavailable']);

/** Sorts a server answer into its error class. Exported for tests and wrappers. */
export function errorFor(status: number, code: string, message: string, extra: ErrorExtra = {}): SandscaleError {
  switch (code) {
    case 'free_daily_limit':
      return new FreeDailyLimitError(status, code, message, extra);
    case 'free_monthly_limit':
      return new FreeMonthlyLimitError(status, code, message, extra);
    case 'free_new_account_limit':
      return new FreeNewAccountLimitError(status, code, message, extra);
    case 'free_already_claimed':
      return new FreeAlreadyClaimedError(status, code, message, extra);
    case 'account_exists':
      return new AccountExistsError(status, code, message, extra);
  }
  if (/(^|_)kill_switch/.test(code)) return new KillSwitchError(status, code, message, extra);
  if (code === 'wrong_region' || code.startsWith('region_')) return new RegionError(status, code, message, extra);
  if (code === 'sandbox_waking') return new SandboxWakingError(status, code, message, extra);
  if (code === 'image_updating') return new ImageUpdatingError(status, code, message, extra);
  if (UNAVAILABLE_CODES.has(code)) return new ServiceUnavailableError(status, code, message, extra);
  if (ENTITLEMENT_CODES.has(code) || code.startsWith('entitlement_') || code.startsWith('plan_') || code.endsWith('_not_in_plan')) {
    return new EntitlementError(status, code, message, extra);
  }
  if (status === 429) return new RateLimitError(status, code, message, extra);
  if (status === 402 || /(^|_)quota(_|$)|(^|_)limit(_|$)|limit_exceeded$/.test(code)) {
    return new LimitExceededError(status, code, message, extra);
  }
  switch (status) {
    case 400:
    case 413:
    case 422:
      return new InvalidRequestError(status, code, message, extra);
    case 401:
      return new AuthenticationError(status, code, message, extra);
    case 403:
      return new PermissionDeniedError(status, code, message, extra);
    case 404:
      return new NotFoundError(status, code, message, extra);
    case 409:
      return new ConflictError(status, code, message, extra);
  }
  if (status === 503) return new ServiceUnavailableError(status, code, message, extra);
  if (status >= 500) return new ServerError(status, code, message, extra);
  return new SandscaleError(status, code, message, extra);
}

/**
 * Reads the server's error envelope. Sandscale answers `{"error": {"code", "message",
 * "request_id", "detail" | "details"}}`; the bearer middleware's `wrong_region` answer also
 * carries `code` and `region` at the top level.
 */
export function parseErrorBody(status: number, statusText: string, text: string, headers: Headers): SandscaleError {
  let code = `http_${status}`;
  let message = statusText || `HTTP ${status}`;
  const extra: ErrorExtra = {};
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const err = (typeof body.error === 'object' && body.error !== null ? body.error : body) as Record<string, unknown>;
    if (typeof err.code === 'string') code = err.code;
    else if (typeof body.code === 'string') code = body.code;
    if (typeof err.message === 'string') message = err.message;
    if (typeof err.request_id === 'string') extra.requestId = err.request_id;
    if (err.detail !== undefined && err.detail !== null) extra.details = err.detail;
    if (err.details !== undefined && err.details !== null) extra.details = err.details;
    const limit = body.limit ?? (typeof extra.details === 'object' && extra.details !== null ? (extra.details as Record<string, unknown>).limit : undefined);
    if (typeof limit === 'object' && limit !== null && !Array.isArray(limit)) extra.limit = limit as Record<string, unknown>;
    // Build Hosts carries the ledger's refusal flat in details (limit is its name, beside ramp_ends_at, lift, retry_at).
    else if (typeof limit === 'string' && typeof extra.details === 'object' && extra.details !== null) extra.limit = extra.details as Record<string, unknown>;
    // The plan refusal names the feature and plan beside the code, or in details (Build Hosts).
    const det = (typeof extra.details === 'object' && extra.details !== null ? extra.details : {}) as Record<string, unknown>;
    const pick = (k: string): unknown => err[k] ?? det[k];
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
    const plan: PlanRefusal = {
      feature: str(pick('feature')),
      featureTitle: str(pick('feature_title')),
      gives: str(pick('gives')),
      plan: str(pick('plan')),
      planName: str(pick('plan_name')),
    };
    if (Object.values(plan).some((v) => v !== undefined)) extra.plan = plan;
    const maxKey = Object.keys(det).find((k) => k.startsWith('max_') && typeof det[k] === 'number');
    const info: LimitInfo = {
      plan: str(det.plan),
      limit: str(det.limit) ?? str(det.field),
      used: typeof det.used === 'number' ? det.used : undefined,
      max: maxKey ? (det[maxKey] as number) : undefined,
    };
    if (Object.values(info).some((v) => v !== undefined)) extra.limitInfo = info;
    const region = err.region ?? body.region ?? body.home_region;
    if (typeof region === 'string') extra.region = region;
    const regionUrl = err.region_url ?? body.region_url;
    if (typeof regionUrl === 'string' && regionUrl !== '') extra.regionUrl = regionUrl;
  } catch {
    // Not JSON: keep the status text.
  }
  extra.requestId ??= headers.get('X-Request-ID') ?? undefined;
  extra.retryAfterMs = retryAfterMs(headers.get('Retry-After'));
  // A refusal that says when to retry in its detail and not in a header (snapshot_batches_busy).
  const detailRetry = typeof extra.details === 'object' && extra.details !== null ? (extra.details as Record<string, unknown>).retry_after_seconds : undefined;
  if (extra.retryAfterMs === 0 && typeof detailRetry === 'number' && detailRetry > 0) extra.retryAfterMs = detailRetry * 1000;
  return errorFor(status, code, message, extra);
}

/** Retry-After in milliseconds (seconds or an HTTP date); 0 when absent or unreadable. */
export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
}

/**
 * The call waits for its person's approval (202 `approval_pending`): an AI agent's permission set
 * did not allow it, so nothing ran. The person
 * approves or denies it in the Sandscale console; once approved, repeat the same call with
 * `{ approvalId }` within 15 minutes and it runs once.
 */
export class ApprovalPendingError extends SandscaleError {
  /** The approval to repeat the call with. */
  readonly approvalId: string;
  /** The console page where the person decides it. */
  readonly consoleUrl?: string;
  /** Where to read the approval (GET). */
  readonly poll?: string;
  /** Why it waits. */
  readonly reason?: string;

  constructor(message: string, approvalId: string, extra: { consoleUrl?: string; poll?: string; reason?: string } = {}) {
    super(202, 'approval_pending', message);
    this.approvalId = approvalId;
    this.consoleUrl = extra.consoleUrl;
    this.poll = extra.poll;
    this.reason = extra.reason;
  }
}

/** The gate's held answer as an error (undefined for any other 202 body). Exported for tests. */
export function approvalPending(text: string): ApprovalPendingError | undefined {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!body || body.code !== 'approval_pending' || body.decided_by !== 'agent_permissions') return undefined;
  const e = (typeof body.error === 'object' && body.error !== null ? body.error : {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const id = s(e.approval_id);
  if (!id) return undefined;
  return new ApprovalPendingError(s(e.message) ?? 'the call waits for the person\'s approval; nothing ran', id, {
    consoleUrl: s(e.console_url),
    poll: s(e.poll),
    reason: s(e.reason),
  });
}
