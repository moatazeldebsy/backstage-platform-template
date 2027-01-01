import request from 'supertest';

jest.mock('../store.js', () => ({
  createApproval: jest.fn(),
  getApproval: jest.fn(),
  listApprovals: jest.fn(),
  decideApproval: jest.fn(),
  consumeApproval: jest.fn(),
  initSchema: jest.fn(),
  grantConsent: jest.fn(),
  revokeConsent: jest.fn(),
  checkConsent: jest.fn(),
  listConsentGrants: jest.fn(),
  resetAgent: jest.fn(),
}));

import { createApp as createAppWith } from '../app.js';
import {
  createApproval, getApproval, listApprovals, decideApproval, consumeApproval,
  grantConsent, revokeConsent, checkConsent, listConsentGrants, resetAgent,
} from '../store.js';

const mockCreateApproval = createApproval as jest.Mock;
const mockGetApproval = getApproval as jest.Mock;
const mockListApprovals = listApprovals as jest.Mock;
const mockDecideApproval = decideApproval as jest.Mock;
const mockConsumeApproval = consumeApproval as jest.Mock;
const mockGrantConsent = grantConsent as jest.Mock;
const mockRevokeConsent = revokeConsent as jest.Mock;
const mockCheckConsent = checkConsent as jest.Mock;
const mockListConsentGrants = listConsentGrants as jest.Mock;
const mockResetAgent = resetAgent as jest.Mock;

const TOKEN = 'test-decider-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const SERVICE_TOKEN = 'test-service-token';
const SVC = { Authorization: `Bearer ${SERVICE_TOKEN}` };
const createApp = () => createAppWith({ deciderToken: TOKEN, serviceToken: SERVICE_TOKEN });

beforeEach(() => jest.resetAllMocks());

describe('POST /policy/check', () => {
  it('returns requires_approval for a mutating action', async () => {
    const app = createApp();
    const res = await request(app).post('/policy/check').set(SVC).send({ action: 'sync_app', target: 'my-app' });
    expect(res.status).toBe(200);
    expect(res.body.requires_approval).toBe(true);
  });

  it('400s when action or target is missing', async () => {
    const app = createApp();
    const res = await request(app).post('/policy/check').set(SVC).send({ action: 'sync_app' });
    expect(res.status).toBe(400);
  });
});

describe('POST /approvals', () => {
  it('creates a pending approval when policy requires one', async () => {
    mockCreateApproval.mockResolvedValueOnce({ id: 'abc-123', action: 'sync_app', agent: 'release-agent', target: 'my-app', context: {}, status: 'pending', requested_at: 'now', decided_at: null, decided_by: null });
    const app = createApp();
    const res = await request(app).post('/approvals').set(SVC).send({ action: 'sync_app', agent: 'release-agent', target: 'my-app' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('pending');
    expect(mockDecideApproval).not.toHaveBeenCalled();
  });

  it('auto-approves when policy does not require approval', async () => {
    mockCreateApproval.mockResolvedValueOnce({ id: 'def-456', action: 'request_changes', agent: 'qa-assistant', target: 'org/repo#42', context: {}, status: 'pending', requested_at: 'now', decided_at: null, decided_by: null });
    mockDecideApproval.mockResolvedValueOnce({ id: 'def-456', action: 'request_changes', agent: 'qa-assistant', target: 'org/repo#42', context: {}, status: 'approved', requested_at: 'now', decided_at: 'now', decided_by: 'policy:auto-approve' });
    const app = createApp();
    const res = await request(app).post('/approvals').set(SVC).send({ action: 'request_changes', agent: 'qa-assistant', target: 'org/repo#42' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('approved');
    expect(res.body.decided_by).toBe('policy:auto-approve');
  });

  it('400s when required fields are missing', async () => {
    const app = createApp();
    const res = await request(app).post('/approvals').set(SVC).send({ action: 'sync_app' });
    expect(res.status).toBe(400);
  });
});

describe('GET /approvals/:id', () => {
  it('returns the approval when found', async () => {
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'pending' });
    const app = createApp();
    const res = await request(app).get('/approvals/abc-123').set(SVC);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('pending');
  });

  it('404s when not found', async () => {
    mockGetApproval.mockResolvedValueOnce(null);
    const app = createApp();
    const res = await request(app).get('/approvals/does-not-exist').set(SVC);
    expect(res.status).toBe(404);
  });
});

describe('GET /approvals', () => {
  it('lists approvals, optionally filtered by status', async () => {
    mockListApprovals.mockResolvedValueOnce([{ id: '1', status: 'pending' }]);
    const app = createApp();
    const res = await request(app).get('/approvals?status=pending').set(SVC);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(mockListApprovals).toHaveBeenCalledWith('pending');
  });
});

describe('POST /approvals/:id/decide', () => {
  it('approves a pending approval', async () => {
    mockDecideApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'approved', decided_by: 'jane' });
    const app = createApp();
    const res = await request(app).post('/approvals/abc-123/decide').set(AUTH).send({ decision: 'approved', decided_by: 'jane' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('approved');
  });

  it('409s when the approval was already decided or does not exist', async () => {
    mockDecideApproval.mockResolvedValueOnce(null);
    const app = createApp();
    const res = await request(app).post('/approvals/abc-123/decide').set(AUTH).send({ decision: 'denied', decided_by: 'jane' });
    expect(res.status).toBe(409);
  });

  it('400s on an invalid decision value', async () => {
    const app = createApp();
    const res = await request(app).post('/approvals/abc-123/decide').set(AUTH).send({ decision: 'maybe', decided_by: 'jane' });
    expect(res.status).toBe(400);
  });

  it('400s when decided_by is missing', async () => {
    const app = createApp();
    const res = await request(app).post('/approvals/abc-123/decide').set(AUTH).send({ decision: 'approved' });
    expect(res.status).toBe(400);
  });

  it('403s when the requester tries to approve their own request', async () => {
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'pending', requested_by_user: 'user:default/jane' });
    const app = createApp();
    const res = await request(app).post('/approvals/abc-123/decide').set(AUTH).send({ decision: 'approved', decided_by: 'user:default/jane' });
    expect(res.status).toBe(403);
    expect(mockDecideApproval).not.toHaveBeenCalled();
  });

  it('lets the requester deny their own request', async () => {
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'pending', requested_by_user: 'user:default/jane' });
    mockDecideApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'denied', decided_by: 'user:default/jane' });
    const app = createApp();
    const res = await request(app).post('/approvals/abc-123/decide').set(AUTH).send({ decision: 'denied', decided_by: 'user:default/jane' });
    expect(res.status).toBe(200);
  });

  it('lets a different user approve', async () => {
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'pending', requested_by_user: 'user:default/jane' });
    mockDecideApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'approved', decided_by: 'user:default/sam' });
    const app = createApp();
    const res = await request(app).post('/approvals/abc-123/decide').set(AUTH).send({ decision: 'approved', decided_by: 'user:default/sam' });
    expect(res.status).toBe(200);
  });
});

describe('POST /approvals/:id/consume', () => {
  const body = { action: 'sync_app', target: 'my-app', consumed_by: 'argocd-mcp-server' };

  it('consumes an approved, unused approval once', async () => {
    mockConsumeApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'approved', consumed_by: 'argocd-mcp-server' });
    const res = await request(createApp()).post('/approvals/abc-123/consume').set(SVC).send(body);
    expect(res.status).toBe(200);
    expect(mockConsumeApproval).toHaveBeenCalledWith('abc-123', 'sync_app', 'my-app', 'argocd-mcp-server');
  });

  it('409s on a second use (the store refuses an already-consumed approval)', async () => {
    mockConsumeApproval.mockResolvedValueOnce(null);
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'approved', action: 'sync_app', target: 'my-app', consumed_at: '2026-11-29T10:00:00Z' });
    const res = await request(createApp()).post('/approvals/abc-123/consume').set(SVC).send(body);
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('already_used');
  });

  it('409s when the approval is for a different action or target', async () => {
    mockConsumeApproval.mockResolvedValueOnce(null);
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'approved', action: 'rollback_app', target: 'my-app', consumed_at: null });
    const res = await request(createApp()).post('/approvals/abc-123/consume').set(SVC).send(body);
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('mismatch');
  });

  it('409s when the approval is not approved', async () => {
    mockConsumeApproval.mockResolvedValueOnce(null);
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'pending', action: 'sync_app', target: 'my-app', consumed_at: null });
    const res = await request(createApp()).post('/approvals/abc-123/consume').set(SVC).send(body);
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('not_approved');
  });

  it('404s when the approval does not exist', async () => {
    mockConsumeApproval.mockResolvedValueOnce(null);
    mockGetApproval.mockResolvedValueOnce(null);
    const res = await request(createApp()).post('/approvals/abc-123/consume').set(SVC).send(body);
    expect(res.status).toBe(404);
  });

  it('400s when action, target or consumed_by is missing', async () => {
    const res = await request(createApp()).post('/approvals/abc-123/consume').set(SVC).send({ action: 'sync_app' });
    expect(res.status).toBe(400);
    expect(mockConsumeApproval).not.toHaveBeenCalled();
  });
});

describe('POST /consent/grant', () => {
  it('creates a standing consent grant', async () => {
    mockGrantConsent.mockResolvedValueOnce({ id: 'g-1', user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service', granted_at: 'now', expires_at: null, revoked_at: null });
    const app = createApp();
    const res = await request(app).post('/consent/grant').set(AUTH).send({ user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service' });
    expect(res.status).toBe(201);
    expect(res.body.scope).toBe('scaffold_service');
    expect(mockGrantConsent).toHaveBeenCalledWith('user:default/jane', 'idp-assistant', 'scaffold_service', null);
  });

  it('400s when a required field is missing', async () => {
    const app = createApp();
    const res = await request(app).post('/consent/grant').set(AUTH).send({ user_ref: 'user:default/jane', agent: 'idp-assistant' });
    expect(res.status).toBe(400);
  });
});

describe('POST /consent/revoke', () => {
  it('revokes an active grant', async () => {
    mockRevokeConsent.mockResolvedValueOnce({ id: 'g-1', user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service', granted_at: 'now', expires_at: null, revoked_at: 'now' });
    const app = createApp();
    const res = await request(app).post('/consent/revoke').set(AUTH).send({ user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service' });
    expect(res.status).toBe(200);
    expect(res.body.revoked_at).toBe('now');
  });

  it('404s when there is no active grant to revoke', async () => {
    mockRevokeConsent.mockResolvedValueOnce(null);
    const app = createApp();
    const res = await request(app).post('/consent/revoke').set(AUTH).send({ user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service' });
    expect(res.status).toBe(404);
  });
});

describe('POST /agents/reset', () => {
  it('clears what the agent was allowed', async () => {
    mockResetAgent.mockResolvedValueOnce({ consents: 2, approvals: 1 });
    const res = await request(createApp()).post('/agents/reset').set(AUTH).send({ agent: 'my-agent' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ consents: 2, approvals: 1 });
    expect(mockResetAgent).toHaveBeenCalledWith('my-agent');
  });

  it.each([{}, { agent: '' }, { agent: ['my-agent'] }])('400s on %j', async body => {
    const res = await request(createApp()).post('/agents/reset').set(AUTH).send(body);
    expect(res.status).toBe(400);
    expect(mockResetAgent).not.toHaveBeenCalled();
  });

  it('needs the decider token, not the service token', async () => {
    const res = await request(createApp()).post('/agents/reset').set(SVC).send({ agent: 'my-agent' });
    expect(res.status).toBe(401);
    expect(mockResetAgent).not.toHaveBeenCalled();
  });
});

describe('GET /consent/check', () => {
  it('returns granted: true with expiry when an active grant exists', async () => {
    mockCheckConsent.mockResolvedValueOnce({ id: 'g-1', user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service', granted_at: 'now', expires_at: 'later', revoked_at: null });
    const app = createApp();
    const res = await request(app).get('/consent/check?user_ref=user:default/jane&agent=idp-assistant&scope=scaffold_service').set(SVC);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ granted: true, expires_at: 'later' });
  });

  it('returns granted: false when no grant exists', async () => {
    mockCheckConsent.mockResolvedValueOnce(null);
    const app = createApp();
    const res = await request(app).get('/consent/check?user_ref=user:default/jane&agent=idp-assistant&scope=scaffold_service').set(SVC);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ granted: false });
  });

  it('400s when a query param is missing', async () => {
    const app = createApp();
    const res = await request(app).get('/consent/check?user_ref=user:default/jane&agent=idp-assistant').set(SVC);
    expect(res.status).toBe(400);
  });
});

describe('GET /consent', () => {
  it('lists a user\'s grants', async () => {
    mockListConsentGrants.mockResolvedValueOnce([{ id: 'g-1', user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service' }]);
    const app = createApp();
    const res = await request(app).get('/consent?user_ref=user:default/jane').set(SVC);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
  });

  it('400s when user_ref is missing', async () => {
    const app = createApp();
    const res = await request(app).get('/consent').set(SVC);
    expect(res.status).toBe(400);
  });
});

describe('decider token', () => {
  it.each([
    ['/approvals/abc-123/decide', { decision: 'approved', decided_by: 'user:default/sam' }],
    ['/consent/grant', { user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service' }],
    ['/consent/revoke', { user_ref: 'user:default/jane', agent: 'idp-assistant', scope: 'scaffold_service' }],
  ])('401s %s without the token, and never touches the store', async (path, body) => {
    const res = await request(createApp()).post(path).send(body);
    expect(res.status).toBe(401);
    expect(mockDecideApproval).not.toHaveBeenCalled();
    expect(mockGrantConsent).not.toHaveBeenCalled();
    expect(mockRevokeConsent).not.toHaveBeenCalled();
  });

  it('401s with a wrong token', async () => {
    const res = await request(createApp()).post('/approvals/abc-123/decide')
      .set({ Authorization: 'Bearer nope' }).send({ decision: 'approved', decided_by: 'user:default/sam' });
    expect(res.status).toBe(401);
    expect(mockDecideApproval).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when no token is configured', async () => {
    const res = await request(createAppWith({ deciderToken: '' })).post('/approvals/abc-123/decide')
      .set({ Authorization: 'Bearer ' }).send({ decision: 'approved', decided_by: 'user:default/sam' });
    expect(res.status).toBe(503);
    expect(mockDecideApproval).not.toHaveBeenCalled();
  });
});

describe('service token on agent-facing endpoints', () => {
  const calls: Array<[string, 'get' | 'post', string, object | null]> = [
    ['policy check', 'post', '/policy/check', { action: 'sync_app', target: 'x' }],
    ['create approval', 'post', '/approvals', { action: 'sync_app', agent: 'release-agent', target: 'my-app' }],
    ['list approvals', 'get', '/approvals', null],
    ['get approval', 'get', '/approvals/abc-123', null],
    ['consume approval', 'post', '/approvals/abc-123/consume', { action: 'sync_app', target: 'my-app', consumed_by: 'argocd-mcp-server' }],
    ['consent check', 'get', '/consent/check?user_ref=user:default/jane&agent=a&scope=s', null],
    ['consent list', 'get', '/consent?user_ref=user:default/jane', null],
  ];

  it.each(calls)('401s %s without a token, and never touches the store', async (_name, method, path, body) => {
    const req = request(createApp())[method](path);
    const res = await (body ? req.send(body) : req);
    expect(res.status).toBe(401);
    for (const m of [mockCreateApproval, mockGetApproval, mockListApprovals, mockConsumeApproval, mockCheckConsent, mockListConsentGrants]) {
      expect(m).not.toHaveBeenCalled();
    }
  });

  it.each(calls)('401s %s with a wrong token', async (_name, method, path, body) => {
    const req = request(createApp())[method](path).set({ Authorization: 'Bearer nope' });
    const res = await (body ? req.send(body) : req);
    expect(res.status).toBe(401);
  });

  it('accepts the decider token too, so Backstage needs only one secret', async () => {
    mockListApprovals.mockResolvedValueOnce([]);
    const res = await request(createApp()).get('/approvals').set(AUTH);
    expect(res.status).toBe(200);
  });

  it('fails closed with 503 when neither token is configured', async () => {
    const res = await request(createAppWith({ deciderToken: '', serviceToken: '' })).get('/approvals')
      .set({ Authorization: 'Bearer ' });
    expect(res.status).toBe(503);
    expect(mockListApprovals).not.toHaveBeenCalled();
  });

  it('works with only a service token configured', async () => {
    mockGetApproval.mockResolvedValueOnce({ id: 'abc-123', status: 'pending' });
    const res = await request(createAppWith({ deciderToken: '', serviceToken: SERVICE_TOKEN })).get('/approvals/abc-123').set(SVC);
    expect(res.status).toBe(200);
  });

  it('keeps health, readiness and metrics open', async () => {
    const app = createApp();
    expect((await request(app).get('/healthz')).status).toBe(200);
    expect((await request(app).get('/metrics')).status).toBe(200);
  });
});
