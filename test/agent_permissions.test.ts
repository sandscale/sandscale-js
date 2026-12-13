// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalPendingError, Sandscale } from '../src/index.js';
import { MockServer } from './mock.js';

let api: MockServer;
beforeEach(async () => {
  api = await new MockServer().start();
});
afterEach(async () => api.stop());

const client = () => new Sandscale({ apiKey: 'ssk_test', baseUrl: api.url, orgId: 'org-1' });

const held = {
  code: 'approval_pending',
  decided_by: 'agent_permissions',
  error: { code: 'approval_pending', message: 'Waiting for the person', approval_id: 'a-9', console_url: 'https://cloud.sandscale.dev/approvals/agents/a-9', poll: '/api/v1/me/agent-approvals/a-9', reason: 'a delete waits for the person' },
};

describe('agent permissions', () => {
  it('reads and decides agent requests and changes connections', async () => {
    api.json('GET', '/api/v1/me/agent-approvals', 200, { approvals: [{ id: 'a-1', state: 'pending', grant_kind: 'connector', method: 'DELETE', path: '/x' }] });
    api.json('GET', '/api/v1/me/agent-approvals/{}', 200, { id: 'a-1', state: 'pending' });
    api.json('POST', '/api/v1/me/agent-approvals/{}/approve', 200, { id: 'a-1', state: 'approved' });
    api.json('POST', '/api/v1/me/agent-approvals/{}/deny', 200, { id: 'a-1', state: 'denied' });
    api.json('GET', '/api/v1/me/mcp-connectors', 200, { connectors: [{ id: 'c-1', permission_set: 'run_code', project_ids: [], expires_at: null }] });
    api.json('PATCH', '/api/v1/me/mcp-connectors/{}', 200, { id: 'c-1', permission_set: 'read_only' });
    api.json('DELETE', '/api/v1/me/mcp-connectors/{}', 200, { revoked: true, sessions_ended: 2 });
    const c = client();
    const list = await c.agentPermissions.approvals({ pending: true });
    expect(list[0]).toMatchObject({ id: 'a-1', state: 'pending', grantKind: 'connector' });
    expect((await c.agentPermissions.approval('a-1')).state).toBe('pending');
    expect((await c.agentPermissions.approve('a-1')).state).toBe('approved');
    expect((await c.agentPermissions.deny('a-1')).state).toBe('denied');
    const conns = await c.agentPermissions.connectors();
    expect(conns[0]).toMatchObject({ id: 'c-1', permissionSet: 'run_code', expiresAt: undefined });
    await c.agentPermissions.updateConnector('c-1', { permissionSet: 'read_only', expiry: '30d', maxVcpu: null });
    expect(await c.agentPermissions.revokeConnector('c-1')).toBe(2);
    expect(api.requests.map((r) => `${r.method} ${r.path}${r.query.toString() ? `?${r.query}` : ''}`)).toEqual([
      'GET /api/v1/me/agent-approvals?state=pending',
      'GET /api/v1/me/agent-approvals/a-1',
      'POST /api/v1/me/agent-approvals/a-1/approve',
      'POST /api/v1/me/agent-approvals/a-1/deny',
      'GET /api/v1/me/mcp-connectors',
      'PATCH /api/v1/me/mcp-connectors/c-1',
      'DELETE /api/v1/me/mcp-connectors/c-1',
    ]);
    expect(JSON.parse(api.requests[5].body)).toEqual({ permission_set: 'read_only', expiry: '30d', max_vcpu: null });
  });

  it('throws a held call as ApprovalPendingError and repeats it with the approval', async () => {
    api.on('DELETE', '/api/v1/me/mcp-connectors/{}', (req, res) => {
      const approved = req.headers['x-keystone-approval'] === 'a-9';
      res.writeHead(approved ? 200 : 202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(approved ? { revoked: true, sessions_ended: 0 } : held));
    });
    const c = client();
    const err = await c.agentPermissions.revokeConnector('c-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApprovalPendingError);
    expect(err).toMatchObject({ approvalId: 'a-9', status: 202, code: 'approval_pending', consoleUrl: 'https://cloud.sandscale.dev/approvals/agents/a-9' });
    expect(await c.agentPermissions.revokeConnector('c-1', { approvalId: 'a-9' })).toBe(0);
    expect(api.requests[0].headers['x-keystone-approval']).toBeUndefined();
    expect(api.requests[1].headers['x-keystone-approval']).toBe('a-9');
  });

  it('keeps an ordinary 202 a success', async () => {
    api.json('DELETE', '/api/v1/me/mcp-connectors/{}', 202, { revoked: true, sessions_ended: 1 });
    expect(await client().agentPermissions.revokeConnector('c-1')).toBe(1);
  });

  it('reads, sets and removes a connection\'s own spend cap', async () => {
    api.json('GET', '/api/v1/me/mcp-connectors/{}/spend-cap', 200, {
      cap: { id: 'cap-1', limit: 50, owner_set: false }, ceiling: 100, ceiling_source: 'org', can_raise: false, can_remove: false,
    });
    api.json('PUT', '/api/v1/me/mcp-connectors/{}/spend-cap', 200, { id: 'cap-1', limit: 25, owner_set: false });
    api.json('DELETE', '/api/v1/me/mcp-connectors/{}/spend-cap', 200, {});
    const c = client();
    expect(await c.agentPermissions.connectorSpendCap('c-1')).toEqual({
      cap: { id: 'cap-1', limit: 50, ownerSet: false }, ceiling: 100, ceilingSource: 'org', canRaise: false, canRemove: false,
    });
    expect(await c.agentPermissions.setConnectorSpendCap('c-1', 25)).toEqual({ id: 'cap-1', limit: 25, ownerSet: false });
    await c.agentPermissions.removeConnectorSpendCap('c-1');
    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/v1/me/mcp-connectors/c-1/spend-cap',
      'PUT /api/v1/me/mcp-connectors/c-1/spend-cap',
      'DELETE /api/v1/me/mcp-connectors/c-1/spend-cap',
    ]);
    expect(JSON.parse(api.requests[1].body)).toEqual({ limit: 25 });
  });
});
