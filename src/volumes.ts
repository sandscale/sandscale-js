// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { enc, type CallOptions, type Region, type Transport } from './http.js';
import { date, listAcrossRegions, opts } from './sandboxes.js';
import type { DependencyCache, CacheResult, CreateVolumeOptions, ListResult, Volume, VolumeAttachment } from './types.js';

type Raw = Record<string, unknown>;

/**
 * Persistent volumes of the organization. Attach one to a sandbox with
 * `sandboxes.attachVolume`; its contents are written back as a new version by a commit.
 */
export class Volumes {
  constructor(private readonly t: Transport) {}

  /** Creates an empty volume. Quota and size limits are decided by the server. */
  async create(name: string, options: CreateVolumeOptions = {}): Promise<Volume> {
    const json: Raw = { name };
    if (options.maxBytes !== undefined) json.max_bytes = options.maxBytes;
    const raw = await this.t.request<Raw>({ method: 'POST', path: '/api/v1/sandbox/volumes', json, ...opts(options) });
    return toVolume(raw, this.t.regionOf(options.region));
  }

  async get(id: string, options: CallOptions = {}): Promise<Volume> {
    const raw = await this.t.request<Raw>({ method: 'GET', path: `/api/v1/sandbox/volumes/${enc(id)}`, ...opts(options) });
    return toVolume(raw, this.t.regionOf(options.region));
  }

  /** Lists volumes: of one region when one is named, else of every live region. */
  async list(options: CallOptions = {}): Promise<ListResult<Volume>> {
    return listAcrossRegions(this.t, options.region, async (region) => {
      // The route answers {volumes: [...]}; data is read for an older server.
      const raw = await this.t.request<{ volumes?: Raw[]; data?: Raw[] }>({ method: 'GET', path: '/api/v1/sandbox/volumes', region, signal: options.signal });
      return { data: (raw.volumes ?? raw.data ?? []).map((v) => toVolume(v, region)), page: { region, hasMore: false } };
    });
  }

  /** Deletes a volume (409 volume_in_use while it is attached). */
  async delete(id: string, options: CallOptions = {}): Promise<void> {
    await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/volumes/${enc(id)}`, ...opts(options) });
  }
}

/**
 * Dependency caches of the organization. Restore and save them in a sandbox with
 * `sandboxes.restoreCache` and `sandboxes.saveCache`; the key is computed by the server from the
 * lockfile and caches are shared within the organization only.
 */
export class Caches {
  constructor(private readonly t: Transport) {}

  /** Lists cache entries: of one region when one is named, else of every live region. */
  async list(options: CallOptions = {}): Promise<ListResult<DependencyCache>> {
    return listAcrossRegions(this.t, options.region, async (region) => {
      // The route answers {caches: [...]}; data is read for an older server.
      const raw = await this.t.request<{ caches?: Raw[]; data?: Raw[] }>({ method: 'GET', path: '/api/v1/sandbox/caches', region, signal: options.signal });
      return { data: (raw.caches ?? raw.data ?? []).map((c) => toDependencyCache(c, region)), page: { region, hasMore: false } };
    });
  }

  async delete(id: string, options: CallOptions = {}): Promise<void> {
    await this.t.request({ method: 'DELETE', path: `/api/v1/sandbox/caches/${enc(id)}`, ...opts(options) });
  }
}

export function toVolume(raw: Raw, region: Region | undefined): Volume {
  return {
    id: String(raw.id),
    name: String(raw.name ?? ''),
    status: String(raw.status ?? ''),
    version: Number(raw.version ?? 0),
    sizeBytes: Number(raw.size_bytes ?? 0),
    maxBytes: Number(raw.max_bytes ?? 0),
    sha256: (raw.sha256 as string) || undefined,
    createdBy: String(raw.created_by ?? ''),
    createdAt: date(raw.created_at),
    updatedAt: date(raw.updated_at),
    writerInstanceId: (raw.writer_instance_id as string) || undefined,
    readers: Number(raw.readers ?? 0),
    region,
    raw,
  };
}

export function toAttachment(raw: Raw): VolumeAttachment {
  return {
    id: String(raw.id ?? ''),
    volumeId: String(raw.volume_id ?? ''),
    volumeName: String(raw.volume_name ?? ''),
    instanceId: String(raw.instance_id ?? ''),
    mode: String(raw.mode ?? ''),
    mountPath: String(raw.mount_path ?? ''),
    baseVersion: Number(raw.base_version ?? 0),
    attachedBy: String(raw.attached_by ?? ''),
    attachedAt: date(raw.attached_at),
    raw,
  };
}

export function toCacheResult(raw: Raw): CacheResult {
  return {
    cacheId: (raw.cache_id as string) || undefined,
    key: String(raw.key ?? ''),
    ecosystem: String(raw.ecosystem ?? ''),
    path: String(raw.path ?? ''),
    hit: raw.hit === true,
    saved: raw.saved === true,
    exists: raw.exists === true,
    sizeBytes: Number(raw.size_bytes ?? 0),
    savedBy: (raw.saved_by as string) || undefined,
    raw,
  };
}

function toDependencyCache(raw: Raw, region: Region | undefined): DependencyCache {
  return {
    id: String(raw.id),
    ecosystem: String(raw.ecosystem ?? ''),
    key: String(raw.key ?? ''),
    lockfileName: String(raw.lockfile_name ?? ''),
    path: String(raw.path ?? ''),
    status: String(raw.status ?? ''),
    sizeBytes: Number(raw.size_bytes ?? 0),
    createdBy: String(raw.created_by ?? ''),
    createdAt: date(raw.created_at),
    lastUsedAt: date(raw.last_used_at),
    expiresAt: date(raw.expires_at),
    region,
    raw,
  };
}
