// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { openWebOf } from '../src/capabilities.js';

describe('open web in capabilities', () => {
  it('reads the server\'s open web state as given', () => {
    const ow = openWebOf({
      open_web: {
        offered: false,
        reason: 'open_web_disabled',
        kill_switch: 'organization',
        plan: 'pro',
        limits: { mbps: 100, max_connections: 256, new_connections_per_second: 10, daily_cap_bytes: 10737418240 },
        usage: { reserved_bytes: 1024, reset_at: '2026-12-22T00:00:00Z' },
        ports: [80, 443],
        mail_ports_blocked: [25, 465, 587, 2525],
      },
    });
    expect(ow).toEqual({
      offered: false,
      reason: 'open_web_disabled',
      killSwitch: 'organization',
      mbps: 100,
      maxConnections: 256,
      newConnectionsPerSecond: 10,
      dailyCapBytes: 10737418240,
      usedBytesToday: 1024,
      resetsAt: '2026-12-22T00:00:00Z',
      ports: [80, 443],
      mailPortsBlocked: [25, 465, 587, 2525],
    });
  });
  it('reads the organization switch, the standing and the month', () => {
    const ow = openWebOf({
      open_web: {
        offered: false,
        reason: 'open_web_off_by_organization',
        organization_switch: 'off',
        requirements: ['a paid plan', 3],
        usage: { month_cap_bytes: 53687091200, month_used_bytes: 1073741824, month_reset_at: '2027-01-01T00:00:00Z' },
        ports: [80, 443],
        mail_ports_blocked: [25],
      },
    });
    expect(ow?.organizationSwitch).toBe('off');
    expect(ow?.requirements).toEqual(['a paid plan']);
    expect(ow?.monthlyCapBytes).toBe(53687091200);
    expect(ow?.usedBytesThisMonth).toBe(1073741824);
    expect(ow?.monthResetsAt).toBe('2027-01-01T00:00:00Z');
  });
  it('is absent when the server reports none (Keystone)', () => {
    expect(openWebOf({ options: [] })).toBeUndefined();
  });
});
