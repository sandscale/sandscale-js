// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { Account } from './account.js';
import { AgentPermissions } from './agent_permissions.js';
import { Blobs } from './blobs.js';
import { buildApi, type SandscaleApi } from './api.js';
import { call, type GenericCallOptions } from './call.js';
import { capabilities, type Capabilities } from './capabilities.js';
import { AgentCloud, BuildHosts, LabHosts, Workspaces } from './compute.js';
import { CodePolicyService, CodeTasks, execute, search, type ExecuteOptions, type SearchResult, type Task } from './code.js';
import { Transport, type CallOptions, type ClientOptions } from './http.js';
import type { RegionInfo } from './models.js';
import { Network } from './network.js';
import { Objects } from './objects.js';
import { Parallel } from './parallel.js';
import { PrivateNetworks } from './private_network.js';
import { Policy, Snapshots, Templates, Traces, Webhooks } from './sandbox_admin.js';
import { Egress } from './egress.js';
import { Sandboxes } from './sandboxes.js';
import { Caches, Volumes } from './volumes.js';
import { Workstations } from './workstations.js';

/**
 * The Sandscale client. Every call goes to Sandscale's public API (https://api.sandscale.dev by
 * default) as the API key's or the signed-in person's own identity; the server decides what is
 * allowed, the SDK only carries the answer.
 *
 *     const sandscale = new Sandscale({ apiKey: process.env.SANDSCALE_API_KEY, region: 'eu' });
 *     const box = await sandscale.sandboxes.create({ template: 'builtin:python' });
 *     const run = await sandscale.sandboxes.run(box.id, 'python -V', { region: box.region, onStdout: process.stdout.write.bind(process.stdout) });
 */
export class Sandscale {
  readonly sandboxes: Sandboxes;
  /** Many boxes in one call, one command on many boxes, one wait for many runs, test shards. */
  readonly parallel: Parallel;
  /** Persistent volumes; attach them with `sandboxes.attachVolume`. */
  readonly volumes: Volumes;
  /** Dependency caches; restore and save them with `sandboxes.restoreCache` and `saveCache`. */
  readonly caches: Caches;
  readonly workspaces: Workspaces;
  /** Workstations: Remote Desktop into one (`remoteDesktop`). */
  readonly workstations: Workstations;
  readonly buildHosts: BuildHosts;
  /** The Network service: what boxes may reach and why. */
  readonly network: Network;
  /** The organization's snapshots (take one with `sandboxes.snapshot`). */
  readonly snapshots: Snapshots;
  readonly templates: Templates;
  /** The organization's sandbox policy: limits, egress allowlist and presets. */
  readonly policy: Policy;
  /** The organization's and its projects' egress policy (Enterprise): allow and deny rules, observe or enforce. */
  readonly egress: Egress;
  readonly webhooks: Webhooks;
  /** Run traces and the OpenTelemetry export. */
  readonly traces: Traces;
  /** Private networks between sandboxes: the ones you see, kill and lift, and the setting. */
  readonly privateNetworks: PrivateNetworks;
  /** Object storage: buckets, lifecycle, policy and access keys. */
  readonly objects: Objects;
  readonly labHosts: LabHosts;
  /** Background coding-agent tasks (need the person's own sign-in token). */
  readonly agentCloud: AgentCloud;
  /** Billing, usage, regions and API keys. */
  readonly account: Account;
  /** Downloads, event streams and uploads of bytes: audit exports, invoices, logs, build artifacts. */
  readonly blobs: Blobs;
  /** AI agent connections, what each may do, and their requests waiting for the person. */
  readonly agentPermissions: AgentPermissions;
  /**
   * The typed Sandscale API: the same functions a code mode script calls
   * (`api.sandbox.create({...})`), one per operation of the catalogue.
   */
  readonly api: SandscaleApi;
  /** Code mode tasks: read one, or wait for it. */
  readonly tasks: CodeTasks;
  /** The organization's code mode policy: what a script must ask a person about first. */
  readonly codePolicy: CodePolicyService;
  /** The transport, for the region and organization in use. */
  readonly transport: Transport;

  constructor(options: ClientOptions = {}) {
    this.transport = new Transport(options);
    this.sandboxes = new Sandboxes(this.transport);
    this.parallel = new Parallel(this.transport, this.sandboxes);
    this.volumes = new Volumes(this.transport);
    this.caches = new Caches(this.transport);
    this.workspaces = new Workspaces(this.transport);
    this.workstations = new Workstations(this.transport);
    this.buildHosts = new BuildHosts(this.transport, this.workspaces);
    this.network = new Network(this.transport);
    this.snapshots = new Snapshots(this.transport);
    this.templates = new Templates(this.transport);
    this.policy = new Policy(this.transport);
    this.egress = new Egress(this.transport);
    this.webhooks = new Webhooks(this.transport);
    this.traces = new Traces(this.transport);
    this.privateNetworks = new PrivateNetworks(this.transport);
    this.objects = new Objects(this.transport);
    this.labHosts = new LabHosts(this.transport);
    this.agentCloud = new AgentCloud(this.transport);
    this.account = new Account(this.transport);
    this.blobs = new Blobs(this.transport);
    this.agentPermissions = new AgentPermissions(this.transport);
    this.api = buildApi(this.transport);
    this.tasks = new CodeTasks(this.transport);
    this.codePolicy = new CodePolicyService(this.transport);
  }

  /**
   * Runs a script on the server against your typed API (code mode) and waits for it: the task
   * when it succeeded, or awaits a person's approval (unless `waitForApproval`). A failed task
   * is thrown as a `TaskFailedError` carrying the task.
   *
   *     const task = await sandscale.execute('const b = await sandscale.sandbox.list({}); return b;');
   */
  execute(code: string, options: ExecuteOptions = {}): Promise<Task> {
    return execute(this.transport, this.tasks, code, options);
  }

  /** Runs a search script over your typed API as data (`api.namespaces`, `api.find(words)`). */
  search(code: string, options: CallOptions = {}): Promise<SearchResult> {
    return search(this.transport, code, options);
  }

  /**
   * Runs any operation of the Sandscale API by its catalogue name (`operations()` lists them with
   * their arguments), for what the typed methods do not cover. The request comes from the
   * generated operation table; the server decides everything else.
   */
  call<T = unknown>(operation: string, args: Record<string, unknown> = {}, options: GenericCallOptions = {}): Promise<T> {
    return call<T>(this.transport, operation, args, options);
  }

  /**
   * The regions the server lists (public), each with its status and API URL. A call that names no
   * region goes to the organization's home region: a `421 wrong_region` answer's `region_url` is
   * followed once and remembered (on api.sandscale.dev only Sandscale's regional APIs are followed).
   */
  regions(options: CallOptions = {}): Promise<RegionInfo[]> {
    return this.account.regions(options);
  }

  /**
   * What this account can do here now: the plan, its limits (vCPU, memory, concurrent boxes, time
   * to live, network modes), the templates that start and what is in them, the regions and the
   * vCPU-hour balance with the time it resets. The server decides every figure.
   */
  capabilities(options: CallOptions = {}): Promise<Capabilities> {
    return capabilities(this.transport, options);
  }
}

export { Sandboxes, SANDBOX_RESTORING, END_RESTORE_FAILED } from './sandboxes.js';
export { Parallel } from './parallel.js';
export type { BoxRun, CreateManyOptions, CreateManyResult, FanOutOptions, FanOutTarget, RunsResult, Shard, ShardOptions, ShardResult, WaitRunsOptions } from './parallel.js';
export { Volumes, Caches } from './volumes.js';
export { Workstations } from './workstations.js';
export type { RemoteDesktopConnection, RemoteDesktopOptions } from './workstations.js';
// The typed code mode API's table keeps its own names; `operations` and `Operation` are the generic
// call's (`sandscale.call`).
export { buildApi, callOperation, requestFor, findOperation, operations as apiOperations } from './api.js';
export type { SandscaleApi, Operation as ApiOperation, OperationParam as ApiOperationParam, VaultRef } from './api.js';
export { CodeTasks, CodePolicyService, TaskFailedError, TaskTimeoutError } from './code.js';
export type {
  Task,
  TaskState,
  TaskError,
  TaskApiError,
  ConsoleLine,
  PendingApproval,
  SearchResult,
  CodePolicy,
  ExecuteOptions,
  GetTaskOptions,
  WaitTaskOptions,
} from './code.js';
export type { RunEnd, RunOutput, ProcessInfo, ProcessLogs } from './sandboxes.js';
export type { TestFailure, TestReportFormat, TestResults } from './sandboxes.js';
export type { OpenedRepository, SandboxGitGrant, Source, AvailableRepository, AvailableRepositories, GitPublishOptions, GitPublishResult } from './sandboxes.js';
export type { SessionInfo, SessionOutput, StartSessionOptions } from './sandboxes.js';
export type { SessionTicket } from './sandboxes.js';
export type { UploadFolderOptions, UploadFolderResult, UploadLink, UploadLinkOptions, UploadLinkResult } from './upload.js';
export type { Capabilities, CapabilitiesUsage } from './capabilities.js';
export { Workspaces, BuildHosts, LabHosts, AgentCloud } from './compute.js';
export { Snapshots, Templates, Policy, Webhooks, Traces, verifyWebhookSignature } from './sandbox_admin.js';
export { Egress } from './egress.js';
export type { EgressRule, EgressApplyTo, EgressPush, EgressPolicy, ProjectEgressPolicy, EffectiveEgress, EgressPutOptions } from './egress.js';
export { Objects } from './objects.js';
export { Network, NetworkDefaults, NetworkSettings } from './network.js';
export type { BoxNetwork, NetworkAgentHost, NetworkBoxKind, NetworkDecision, NetworkDocument, NetworkFrom, NetworkLevel, NetworkLevelWrite, NetworkListOptions, NetworkMode, NetworkQueryOptions, NetworkRefusedHost, NetworkRule, NetworkService } from './network.js';
export { PrivateNetworks } from './private_network.js';
export type {
  PrivateService,
  PrivateServiceRef,
  PrivateServices,
  PrivateNetwork,
  PrivateNetworkList,
  PrivateNetworkMember,
  PrivateNetworkMembership,
  PrivateNetworkPolicy,
  PrivateNetworkPolicyUpdate,
  PrivateNetworkScope,
} from './private_network.js';
export { Account } from './account.js';
export type { OpenSourceProgram, HolidayBoost } from './account.js';
export { Blobs, parseEvents } from './blobs.js';
export type { StreamEvent, InvoiceDownload, StreamOptions, AuditStreamFilter, ArtifactUploadOptions } from './blobs.js';
export { AgentPermissions } from './agent_permissions.js';
export type { AgentApproval, AgentConnector, AgentConnectorChange, PermissionSet } from './agent_permissions.js';
export { operations } from './call.js';
export type { GenericCallOptions } from './call.js';
export type { Operation, OperationParam } from './operations.gen.js';
export { hideSecret } from './secret.js';
export { BUILTIN_TEMPLATES } from './templates.js';
export type { BuiltinTemplate } from './templates.js';
export type * from './models.js';
export type { Workspace, WorkspaceBuild, ConnectInfo, ListWorkspacesOptions, Lease, Pool, StartLeaseOptions, LeaseConnectInfo, SSHCertificate } from './compute.js';
export type { WorkspaceExecOptions, WorkspaceExecResult, WorkspaceRunStart, WorkspaceRun, WorkspaceRunOutput, WorkspaceRunOutputOptions } from './workspace_runs.js';
export { Transport, DEFAULT_BASE_URL, SANDSCALE_REGION_URLS } from './http.js';
export type { ClientOptions, CallOptions, Region, TokenSource, QueryValue } from './http.js';
export * from './errors.js';
export type * from './types.js';
export { VERSION } from './version.js';
export * from './handle.js';
