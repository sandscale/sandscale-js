// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { enc, type CallOptions, type Transport } from './http.js';
import { date, opts } from './sandboxes.js';

type Raw = Record<string, unknown>;

/** Options of `workstations.remoteDesktop`. */
export interface RemoteDesktopOptions extends CallOptions {
  /** The turn and the connection's port exposure in seconds (60 to 28800; default one hour). */
  ttlSeconds?: number;
  /** Redirect files and drives; the organization's Remote Desktop policy must allow it. */
  driveRedirection?: boolean;
}

/**
 * A Remote Desktop connection to a workstation: open `connectPath` as a WebSocket on the API
 * origin, offering `subprotocol` and `ticketProtocolPrefix + ticket` with the person's own
 * credential, within a minute; its binary messages are one TCP connection to the workstation's
 * Remote Desktop server. Sign the client in with `username` and `password` (made for this
 * connection, accepted once). The Sandscale CLI does all of this: `sandscale workstation rdp <id>`.
 */
export interface RemoteDesktopConnection {
  workstationId: string;
  ticket: string;
  ticketExpiresAt: Date | undefined;
  ticketProtocolPrefix: string;
  connectPath: string;
  subprotocol: string;
  username: string;
  password: string;
  /** SHA-256 of the workstation's Remote Desktop certificate, `sha256:<hex>`. */
  tlsSha256: string;
  expiresAt: Date | undefined;
  clipboard: boolean;
  driveRedirection: boolean;
}

/** Workstations: persistent computers with a desktop. */
export class Workstations {
  constructor(private readonly t: Transport) {}

  /**
   * Takes the workstation's turn and opens a Remote Desktop connection to its desktop. Only a
   * person in their own sign-in session (never an API key or an agent: 403 person_required); the
   * connection ends when the turn ends (hand back or expiry).
   */
  async remoteDesktop(id: string, options: RemoteDesktopOptions = {}): Promise<RemoteDesktopConnection> {
    const json: Raw = {};
    if (options.ttlSeconds !== undefined) json.ttl_seconds = options.ttlSeconds;
    if (options.driveRedirection) json.drive_redirection = true;
    const raw = await this.t.request<{ rdp?: Raw }>({ method: 'POST', path: `/api/v1/workstations/${enc(id)}/rdp`, json, ...opts(options) });
    const r = raw.rdp ?? {};
    return {
      workstationId: id,
      ticket: String(r.ticket ?? ''),
      ticketExpiresAt: date(r.ticket_expires_at),
      ticketProtocolPrefix: String(r.ticket_protocol_prefix ?? ''),
      connectPath: String(r.connect_path ?? ''),
      subprotocol: String(r.subprotocol ?? ''),
      username: String(r.username ?? ''),
      password: String(r.password ?? ''),
      tlsSha256: String(r.tls_sha256 ?? ''),
      expiresAt: date(r.expires_at),
      clipboard: r.clipboard === true,
      driveRedirection: r.drive_redirection === true,
    };
  }
}
