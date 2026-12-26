// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Upload links: a local folder sent as gzip tar archives, each part
// one PUT to a single-use link that carries its own credential. The API key or sign-in token is
// never sent with the PUT.

import { ConnectionError, SandscaleError } from './errors.js';
import { enc, type CallOptions, type Transport } from './http.js';

type Raw = Record<string, unknown>;

/** The public route of an upload link with its token; a link answer naming anything else is refused. */
const UPLOAD_LINK_ROUTE = /^\/api\/v1\/sandbox\/upload-links\/[^/?#]+$/;
/** The most one archive link takes (the project upload's compressed limit). */
export const MAX_UPLOAD_PART_BYTES = 64 << 20;
/** A file above this is left out of an archive by the server (MaxProjectFileBytes): it is reported instead. */
export const MAX_UPLOAD_FILE_BYTES = 32 << 20;
/** The server's limits on one archive: files and uncompressed data. */
const MAX_PART_FILES = 100_000;
const MAX_PART_DATA = 1 << 30;
/** Files are compressed in groups of about this much data (one gzip member each). */
const GROUP_BYTES = 1 << 20;
/** Attempts of one part: a 503 or a failed connection asks for a new link and sends it again. */
const PART_ATTEMPTS = 3;

/** An upload link: fill it with one PUT of `contentType` to the API origin plus `path`, no credential. */
export interface UploadLink {
  id: string;
  /** `/api/v1/sandbox/upload-links/<token>`: the token is the credential, keep it out of logs. */
  path: string;
  method: string;
  contentType: string;
  expiresAt?: Date;
  ttlSeconds: number;
  singleUse: boolean;
  sandboxId: string;
  kind: 'archive' | 'file';
  /** Where an archive is unpacked. */
  dir?: string;
  /** Where a file is written, and its mode. */
  filePath?: string;
  mode?: string;
  maxBytes: number;
}

export interface UploadLinkOptions extends CallOptions {
  /** `archive` (default: a gzip tar archive unpacked into `dir`) or `file` (raw bytes written to `path`). */
  kind?: 'archive' | 'file';
  /** Archive: where it is unpacked (default /workspace/project, at or below /workspace). */
  dir?: string;
  /** File: the absolute path written, and its mode (default 0644). */
  path?: string;
  mode?: string;
  /** The most the body may carry (default and ceiling: the kind's limit, 64 MiB for an archive). */
  maxBytes?: number;
}

/** One filled link's answer. */
export interface UploadLinkResult {
  kind: string;
  /** The project upload's answer (archive): dir, files, bytes, skipped, skipped_paths, run_id. */
  project?: Raw;
  /** The file upload's answer (file): path, size_bytes, sha256, mode. */
  file?: Raw;
}

export interface UploadFolderOptions extends CallOptions {
  /** Where the folder is unpacked in the sandbox (default /workspace/project). */
  dir?: string;
  /** The most one part carries (default and ceiling 64 MiB). */
  maxPartBytes?: number;
  /** Called after each part is written. */
  onPart?: (index: number, result: UploadLinkResult) => void;
}

export interface UploadFolderResult {
  /** Each part's answer, in order. */
  parts: UploadLinkResult[];
  /** Files and bytes sent (the server may still leave some out: see each part's `skipped`). */
  files: number;
  bytes: number;
  /** Files above 32 MiB, left out (an archive does not carry them): send them with `writeStream`. */
  tooLarge: string[];
  /** Symbolic links and special files, left out. */
  notRegular: string[];
}

export function toUploadLink(raw: Raw): UploadLink {
  const path = String(raw.path ?? '');
  if (!UPLOAD_LINK_ROUTE.test(path)) {
    throw new SandscaleError(502, 'invalid_upload_link', 'the server answered an upload link this SDK does not recognise');
  }
  return {
    id: String(raw.id ?? ''),
    path,
    method: String(raw.method ?? 'PUT'),
    contentType: String(raw.content_type ?? (raw.kind === 'file' ? 'application/octet-stream' : 'application/gzip')),
    expiresAt: typeof raw.expires_at === 'string' ? new Date(raw.expires_at) : undefined,
    ttlSeconds: Number(raw.ttl_seconds ?? 0),
    singleUse: raw.single_use !== false,
    sandboxId: String(raw.sandbox_id ?? ''),
    kind: raw.kind === 'file' ? 'file' : 'archive',
    dir: (raw.dir as string) || undefined,
    filePath: (raw.file_path as string) || undefined,
    mode: (raw.mode as string) || undefined,
    maxBytes: Number(raw.max_bytes ?? 0),
  };
}

/** Asks for an upload link (POST .../files/upload-links). */
export async function requestUploadLink(t: Transport, id: string, options: UploadLinkOptions = {}): Promise<UploadLink> {
  const json: Raw = {};
  if (options.kind !== undefined) json.kind = options.kind;
  if (options.dir !== undefined) json.dir = options.dir;
  if (options.path !== undefined) json.path = options.path;
  if (options.mode !== undefined) json.mode = options.mode;
  if (options.maxBytes !== undefined) json.max_bytes = options.maxBytes;
  const raw = await t.request<Raw>({
    method: 'POST',
    path: `/api/v1/sandbox/instances/${enc(id)}/files/upload-links`,
    json,
    region: options.region,
    signal: options.signal,
  });
  return toUploadLink(raw ?? {});
}

/** Fills a link with one PUT and no credential. A 404 means the link is refused: ask for a new one. */
export async function fillUploadLink(
  t: Transport,
  link: UploadLink,
  data: Uint8Array,
  options: CallOptions = {},
): Promise<UploadLinkResult> {
  const raw = await t.request<Raw>({
    method: 'PUT',
    path: toUploadLink({ path: link.path }).path,
    body: data,
    contentType: link.contentType,
    noCredential: true,
    timeoutMs: 600 * 1000,
    region: options.region,
    signal: options.signal,
  });
  const out = raw ?? {};
  return { kind: String(out.kind ?? link.kind), project: out.project as Raw | undefined, file: out.file as Raw | undefined };
}

/** Whether a part may be sent again with a new link: the link was not spent (503) or no answer came. */
function retryable(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  return e instanceof ConnectionError || (e instanceof SandscaleError && e.status === 503);
}

/** Uploads a local folder through upload links (see UploadFolderOptions). Node.js only. */
export async function uploadFolder(t: Transport, id: string, localDir: string, options: UploadFolderOptions = {}): Promise<UploadFolderResult> {
  const maxPart = options.maxPartBytes ?? MAX_UPLOAD_PART_BYTES;
  if (!(maxPart > 0) || maxPart > MAX_UPLOAD_PART_BYTES) {
    throw new SandscaleError(400, 'invalid_request', `maxPartBytes must be between 1 and ${MAX_UPLOAD_PART_BYTES}`);
  }
  const plan = await planFolder(localDir);
  const result: UploadFolderResult = { parts: [], files: 0, bytes: 0, tooLarge: plan.tooLarge, notRegular: plan.notRegular };
  const send = async (part: Uint8Array): Promise<void> => {
    for (let attempt = 1; ; attempt++) {
      const link = await requestUploadLink(t, id, { kind: 'archive', dir: options.dir, maxBytes: part.length, region: options.region, signal: options.signal });
      try {
        const answer = await fillUploadLink(t, link, part, options);
        result.parts.push(answer);
        options.onPart?.(result.parts.length - 1, answer);
        return;
      } catch (e) {
        if (attempt >= PART_ATTEMPTS || !retryable(e, options.signal)) throw e;
        await t.sleep(500 * attempt);
      }
    }
  };
  for await (const part of packParts(plan, maxPart)) {
    await send(part.data);
    result.files += part.files;
    result.bytes += part.bytes;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------

interface PlannedFile {
  rel: string;
  abs: string;
  size: number;
  mode: number;
  mtime: number;
}

interface FolderPlan {
  gitignores: PlannedFile[];
  files: PlannedFile[];
  tooLarge: string[];
  notRegular: string[];
}

/** Walks localDir in path order: regular files only, `.git` directories left out. */
async function planFolder(localDir: string): Promise<FolderPlan> {
  const fs = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const root = pathMod.resolve(localDir);
  const st = await fs.stat(root);
  if (!st.isDirectory()) throw new SandscaleError(400, 'invalid_request', `${localDir} is not a folder`);
  const plan: FolderPlan = { gitignores: [], files: [], tooLarge: [], notRegular: [] };
  const walk = async (abs: string, rel: string): Promise<void> => {
    const entries = (await fs.readdir(abs, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = pathMod.join(abs, e.name);
      if (e.isDirectory()) {
        if (e.name !== '.git') await walk(childAbs, childRel);
        continue;
      }
      if (!e.isFile()) {
        plan.notRegular.push(childRel);
        continue;
      }
      const info = await fs.lstat(childAbs);
      if (info.size > MAX_UPLOAD_FILE_BYTES) {
        plan.tooLarge.push(childRel);
        continue;
      }
      const f: PlannedFile = { rel: childRel, abs: childAbs, size: info.size, mode: info.mode & 0o777, mtime: Math.floor(info.mtimeMs / 1000) };
      (e.name === '.gitignore' ? plan.gitignores : plan.files).push(f);
    }
  };
  await walk(root, '');
  return plan;
}

interface Member {
  data: Uint8Array;
  files: number;
  bytes: number;
}

/**
 * The parts of a folder: each a gzip of several members (a gzip reader reads them as one tar
 * stream), at most maxPart bytes. Every part starts with the folder's .gitignore files, which the
 * server reads from the archive itself, so each part is filtered like the whole folder.
 */
async function* packParts(plan: FolderPlan, maxPart: number): AsyncGenerator<{ data: Uint8Array; files: number; bytes: number }> {
  const fs = await import('node:fs/promises');
  const zlib = await import('node:zlib');
  const gz = (data: Uint8Array): Uint8Array => new Uint8Array(zlib.gzipSync(data, { level: 6 }));
  const entriesOf = async (files: PlannedFile[]): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    for (const f of files) chunks.push(...tarEntry(f.rel, new Uint8Array(await fs.readFile(f.abs)), f.mode, f.mtime));
    return concat(chunks);
  };
  const head: Member | undefined = plan.gitignores.length
    ? { data: gz(await entriesOf(plan.gitignores)), files: plan.gitignores.length, bytes: plan.gitignores.reduce((n, f) => n + f.size, 0) }
    : undefined;
  const end = gz(new Uint8Array(1024));
  const headLen = head?.data.length ?? 0;

  let members: Member[] = [];
  let size = headLen;
  let files = head?.files ?? 0;
  let data = head?.bytes ?? 0;
  const take = (): { data: Uint8Array; files: number; bytes: number } => {
    const out = { data: concat([...(head ? [head.data] : []), ...members.map((m) => m.data), end]), files, bytes: data };
    members = [];
    size = headLen;
    files = head?.files ?? 0;
    data = head?.bytes ?? 0;
    return out;
  };
  const add = function* (m: Member): Generator<{ data: Uint8Array; files: number; bytes: number }> {
    if (headLen + m.data.length + end.length > maxPart) {
      throw new SandscaleError(400, 'invalid_request', `a file compresses to more than one part of ${maxPart} bytes; raise maxPartBytes`);
    }
    if (members.length > 0 && (size + m.data.length + end.length > maxPart || files + m.files > MAX_PART_FILES || data + m.bytes > MAX_PART_DATA)) {
      yield take();
    }
    members.push(m);
    size += m.data.length;
    files += m.files;
    data += m.bytes;
  };

  let group: PlannedFile[] = [];
  let groupBytes = 0;
  for (const f of plan.files) {
    group.push(f);
    groupBytes += f.size;
    if (groupBytes >= GROUP_BYTES || group.length >= 1000) {
      yield* add({ data: gz(await entriesOf(group)), files: group.length, bytes: groupBytes });
      group = [];
      groupBytes = 0;
    }
  }
  if (group.length > 0) yield* add({ data: gz(await entriesOf(group)), files: group.length, bytes: groupBytes });
  if (members.length > 0 || head) yield take();
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

const te = new TextEncoder();

/** One ustar entry (a PAX header first when the name does not fit), padded to 512 bytes. */
function tarEntry(name: string, data: Uint8Array, mode: number, mtime: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  const bytes = te.encode(name);
  let short = name;
  let prefix = '';
  if (bytes.length > 100) {
    const cut = name.lastIndexOf('/', 155);
    if (cut > 0 && te.encode(name.slice(0, cut)).length <= 155 && te.encode(name.slice(cut + 1)).length <= 100) {
      prefix = name.slice(0, cut);
      short = name.slice(cut + 1);
    } else {
      // A PAX extended header carries the whole path; the ustar name is a placeholder.
      const record = paxRecord('path', name);
      out.push(tarHeader('PaxHeader', record.length, 0o644, mtime, 0x78, ''), record, pad(record.length));
      short = 'longname';
    }
  }
  out.push(tarHeader(short, data.length, mode, mtime, 0x30, prefix), data, pad(data.length));
  return out;
}

function paxRecord(key: string, value: string): Uint8Array {
  // The record starts with its own length in decimal, that number's digits included.
  const body = te.encode(` ${key}=${value}\n`).length;
  let len = body + 1;
  while (String(len).length + body !== len) len = String(len).length + body;
  return te.encode(`${len} ${key}=${value}\n`);
}

function pad(n: number): Uint8Array {
  return new Uint8Array((512 - (n % 512)) % 512);
}

function tarHeader(name: string, size: number, mode: number, mtime: number, type: number, prefix: string): Uint8Array {
  const h = new Uint8Array(512);
  const put = (s: string, off: number, len: number) => h.set(te.encode(s).subarray(0, len), off);
  const octal = (v: number, len: number) => `${v.toString(8).padStart(len - 1, '0')}\0`;
  put(name, 0, 100);
  put(octal(mode & 0o7777, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(Math.max(0, mtime), 12), 136, 12);
  put('        ', 148, 8);
  h[156] = type;
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}
