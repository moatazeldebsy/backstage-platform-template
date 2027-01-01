import express, { Express, RequestHandler } from 'express';
import { timingSafeEqual } from 'crypto';
import { register } from 'prom-client';
import { checkPolicy } from './policy.js';
import {
  createApproval, getApproval, listApprovals, decideApproval, consumeApproval, initSchema,
  grantConsent, revokeConsent, checkConsent, listConsentGrants, resetAgent,
} from './store.js';

function auditLog(event: Record<string, unknown>): void {
  console.log('[AUDIT] ' + JSON.stringify({ ts: new Date().toISOString(), server: 'approval-service', ...event }));
}

// Whether the database schema has been initialised. Kept separate from process
// liveness on purpose: Postgres lives in local/backstage/docker-compose.yml, so
// on a plain `bootstrap-local.sh` (no --start-backstage) it does not exist at
// all. Exiting in that case turned a missing optional dependency into a
// CrashLoopBackOff that ArgoCD then reported as Degraded forever.
let schemaReady = false;
let lastSchemaError: string | null = null;

export function markSchemaReady(): void {
  schemaReady = true;
  lastSchemaError = null;
}

export function markSchemaFailed(err: unknown): void {
  schemaReady = false;
  lastSchemaError = err instanceof Error ? err.message : String(err);
}

export function isSchemaReady(): boolean {
  return schemaReady;
}

function bearer(header: string | undefined): Buffer {
  const h = header ?? '';
  return Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
}

function matches(given: Buffer, token: string): boolean {
  if (!token) return false;
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Bearer-token check for the endpoints that record a human decision or a user's
// consent. Only the Backstage backend holds DECIDER_TOKEN (idpApprovalDecision.ts
// sends it with the verified decider), so nothing else that can reach this
// service can approve under a made-up name or grant consent for another user.
// Fails closed: with no token configured these endpoints return 503.
function requireDecider(token: string): RequestHandler {
  return (req, res, next) => {
    if (!token) {
      res.status(503).json({ error: 'decisions are disabled: DECIDER_TOKEN is not configured on approval-service' });
      return;
    }
    const given = bearer(req.get('authorization'));
    if (!matches(given, token)) {
      auditLog({ event: 'decider_auth_refused', path: req.path, has_token: given.length > 0 });
      res.status(401).json({ error: 'a valid decider token is required' });
      return;
    }
    next();
  };
}

// Bearer-token check for everything else that reads or writes approvals and
// consent: creating, listing, reading and consuming approvals, policy checks and
// consent checks. The MCP servers hold SERVICE_TOKEN; Backstage, which already
// holds DECIDER_TOKEN, may use that instead. Without this any pod that can reach
// the service could create approval requests, read every pending request with
// its parameters, or burn another agent's approval. Fails closed like the
// decider check: with neither token configured these endpoints return 503.
function requireCaller(serviceToken: string, deciderToken: string): RequestHandler {
  return (req, res, next) => {
    if (!serviceToken && !deciderToken) {
      res.status(503).json({ error: 'approval-service is not configured: SERVICE_TOKEN is not set' });
      return;
    }
    const given = bearer(req.get('authorization'));
    if (!matches(given, serviceToken) && !matches(given, deciderToken)) {
      auditLog({ event: 'caller_auth_refused', method: req.method, path: req.path, has_token: given.length > 0 });
      res.status(401).json({ error: 'a valid service token is required' });
      return;
    }
    next();
  };
}

export function createApp(opts: { deciderToken?: string; serviceToken?: string } = {}): Express {
  const app = express();
  app.use(express.json());
  const deciderToken = opts.deciderToken ?? process.env.DECIDER_TOKEN ?? '';
  const decider = requireDecider(deciderToken);
  const caller = requireCaller(opts.serviceToken ?? process.env.SERVICE_TOKEN ?? '', deciderToken);

  // Liveness: the process is up and serving. Deliberately independent of the
  // database — a dependency being down is not a reason for the kubelet to kill
  // and restart this container, which only makes recovery slower.
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', version: '0.1.0' }));

  // Readiness: only true once the schema exists, because every route below that
  // touches storage will fail until then. Reporting ready regardless is what
  // made the earlier failure mode silent.
  app.get('/ready', (_req, res) => {
    if (schemaReady) {
      res.json({ status: 'ready' });
      return;
    }
    res.status(503).json({ status: 'not-ready', reason: 'database schema not initialised', error: lastSchemaError });
  });
  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
  });

  // POST /policy/check { action, target } -> whether this action requires human approval
  app.post('/policy/check', caller, (req, res) => {
    const { action, target } = req.body as { action?: string; target?: string };
    if (!action || !target) {
      res.status(400).json({ error: 'action and target are required' });
      return;
    }
    const result = checkPolicy(action, target);
    res.json({ action, target, requires_approval: result.requiresApproval, reason: result.reason, matched_rule: result.matchedRule });
  });

  // POST /approvals { action, agent, target, context, requested_by_user? } -> create a pending approval
  // (or, if policy says this action/target doesn't require approval, auto-approve it)
  // requested_by_user is the verified Backstage userEntityRef of the human the
  // agent is acting for, when the caller is on the identity-verified path
  // (backstage/app/packages/backend/src/modules/idpAiIdentityProxy.ts). It is
  // optional so callers not yet upgraded keep working — see docs/agent-approvals.md.
  app.post('/approvals', caller, async (req, res) => {
    const { action, agent, target, context, requested_by_user } = req.body as { action?: string; agent?: string; target?: string; context?: Record<string, unknown>; requested_by_user?: string };
    if (!action || !agent || !target) {
      res.status(400).json({ error: 'action, agent, and target are required' });
      return;
    }
    const policy = checkPolicy(action, target);
    const approval = await createApproval(action, agent, target, context ?? {}, requested_by_user);
    auditLog({ event: 'approval_requested', approval_id: approval.id, action, agent, target, requires_approval: policy.requiresApproval, user_ref: requested_by_user });

    if (!policy.requiresApproval) {
      const autoApproved = await decideApproval(approval.id, 'approved', 'policy:auto-approve');
      auditLog({ event: 'approval_auto_approved', approval_id: approval.id, reason: policy.reason });
      res.status(201).json(autoApproved);
      return;
    }
    res.status(201).json(approval);
  });

  // GET /approvals?status=pending -> list approvals (for the Backstage approval UI)
  app.get('/approvals', caller, async (req, res) => {
    const status = req.query.status as string | undefined;
    const approvals = await listApprovals(status);
    res.json({ total: approvals.length, approvals });
  });

  // GET /approvals/:id -> a single approval's current status
  app.get('/approvals/:id', caller, async (req, res) => {
    const approval = await getApproval(req.params.id);
    if (!approval) {
      res.status(404).json({ error: 'approval not found' });
      return;
    }
    res.json(approval);
  });

  // POST /approvals/:id/decide { decision: "approved"|"denied", decided_by } -> human decision
  app.post('/approvals/:id/decide', decider, async (req, res) => {
    const { decision, decided_by } = req.body as { decision?: string; decided_by?: string };
    if (decision !== 'approved' && decision !== 'denied') {
      res.status(400).json({ error: 'decision must be "approved" or "denied"' });
      return;
    }
    if (!decided_by) {
      res.status(400).json({ error: 'decided_by is required' });
      return;
    }
    // No self-approval. requested_by_user is the verified identity the agent
    // acted for (idpAiIdentityProxy.ts); decided_by is the verified decider when
    // the call comes through Backstage's /api/idp-approvals route
    // (idpApprovalDecision.ts). Approving your own agent's request would make
    // the human-in-the-loop gate a rubber stamp.
    const existing = await getApproval(req.params.id);
    if (existing?.requested_by_user && existing.requested_by_user === decided_by && decision === 'approved') {
      auditLog({ event: 'approval_self_approval_refused', approval_id: existing.id, decided_by });
      res.status(403).json({ error: 'an approval cannot be approved by the user it was requested for' });
      return;
    }
    const updated = await decideApproval(req.params.id, decision, decided_by);
    if (!updated) {
      res.status(409).json({ error: 'approval not found, or already decided' });
      return;
    }
    auditLog({ event: 'approval_decided', approval_id: updated.id, decision, decided_by });
    res.json(updated);
  });

  // POST /approvals/:id/consume { action, target, consumed_by } -> use an approval once.
  // The gates in the MCP servers call this right before they act, so an approval
  // authorises one action, not every identical repeat. Unauthenticated like
  // POST /approvals: the worst a caller can do is burn an approval, which never
  // grants anything.
  app.post('/approvals/:id/consume', caller, async (req, res) => {
    const { action, target, consumed_by } = req.body as { action?: string; target?: string; consumed_by?: string };
    if (!action || !target || !consumed_by) {
      res.status(400).json({ error: 'action, target, and consumed_by are required' });
      return;
    }
    const consumed = await consumeApproval(req.params.id, action, target, consumed_by);
    if (consumed) {
      auditLog({ event: 'approval_consumed', approval_id: consumed.id, action, target, consumed_by });
      res.json(consumed);
      return;
    }
    const existing = await getApproval(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'approval not found' });
      return;
    }
    const reason = existing.consumed_at ? 'already_used'
      : existing.action !== action || existing.target !== target ? 'mismatch'
      : 'not_approved';
    auditLog({ event: 'approval_consume_refused', approval_id: existing.id, action, target, consumed_by, reason });
    res.status(409).json({ error: `approval can't be used: ${reason}`, reason });
  });

  // ── Consent grants (Phase 4b — docs/agent-approvals.md) ──────────────────
  // Distinct from agent_approvals above: these answer "did this specific user
  // authorize this specific agent to use this tool on their behalf at all",
  // not "did a human reviewer sign off on this one call". A mutating tool
  // call should pass both gates once identity-verified user_ref is available.

  // POST /consent/grant { user_ref, agent, scope, expires_at? } -> upsert a standing grant
  app.post('/consent/grant', decider, async (req, res) => {
    const { user_ref, agent, scope, expires_at } = req.body as { user_ref?: string; agent?: string; scope?: string; expires_at?: string };
    if (!user_ref || !agent || !scope) {
      res.status(400).json({ error: 'user_ref, agent, and scope are required' });
      return;
    }
    const grant = await grantConsent(user_ref, agent, scope, expires_at ?? null);
    auditLog({ event: 'consent_granted', user_ref, agent, scope, expires_at: grant.expires_at });
    res.status(201).json(grant);
  });

  // POST /consent/revoke { user_ref, agent, scope } -> revoke a standing grant
  app.post('/consent/revoke', decider, async (req, res) => {
    const { user_ref, agent, scope } = req.body as { user_ref?: string; agent?: string; scope?: string };
    if (!user_ref || !agent || !scope) {
      res.status(400).json({ error: 'user_ref, agent, and scope are required' });
      return;
    }
    const revoked = await revokeConsent(user_ref, agent, scope);
    if (!revoked) {
      res.status(404).json({ error: 'no active grant found for user_ref/agent/scope' });
      return;
    }
    auditLog({ event: 'consent_revoked', user_ref, agent, scope });
    res.json(revoked);
  });

  // POST /agents/reset { agent } -> revoke every user's consent for the agent, and
  // deny its approvals that are pending or unused. Backstage calls it before it
  // creates an agent, whose name may have been in use before.
  app.post('/agents/reset', decider, async (req, res) => {
    const { agent } = req.body as { agent?: unknown };
    if (typeof agent !== 'string' || !agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const cleared = await resetAgent(agent);
    auditLog({ event: 'agent_reset', agent, ...cleared });
    res.json(cleared);
  });

  // GET /consent/check?user_ref=&agent=&scope= -> { granted, expires_at? }
  app.get('/consent/check', caller, async (req, res) => {
    const { user_ref, agent, scope } = req.query as { user_ref?: string; agent?: string; scope?: string };
    if (!user_ref || !agent || !scope) {
      res.status(400).json({ error: 'user_ref, agent, and scope query params are required' });
      return;
    }
    const grant = await checkConsent(user_ref, agent, scope);
    if (!grant) {
      auditLog({ event: 'consent_check_denied', user_ref, agent, scope });
      res.json({ granted: false });
      return;
    }
    res.json({ granted: true, expires_at: grant.expires_at });
  });

  // GET /consent?user_ref= -> list a user's own grants (for a future "my agent grants" UI)
  app.get('/consent', caller, async (req, res) => {
    const userRef = req.query.user_ref as string | undefined;
    if (!userRef) {
      res.status(400).json({ error: 'user_ref query param is required' });
      return;
    }
    const grants = await listConsentGrants(userRef);
    res.json({ total: grants.length, grants });
  });

  return app;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    // Do not let a pending retry hold the event loop open: the process should
    // still exit promptly on SIGTERM while waiting to retry.
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  });
}

// Retries schema init until it succeeds. Runs in the background so the server can
// start listening immediately and report itself unready, rather than failing to
// boot. Backs off linearly to a ceiling so a long outage does not spin.
export async function initSchemaWithRetry(
  opts: {
    attempts?: number;
    delayMs?: number;
    maxDelayMs?: number;
    // Injectable purely so tests can assert the backoff schedule without
    // sleeping. Production always uses the real timer below.
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  const attempts = opts.attempts ?? Infinity;
  const baseDelay = opts.delayMs ?? 2_000;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  const sleep = opts.sleep ?? defaultSleep;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await initSchema();
      markSchemaReady();
      console.log('[approval-service] database schema ready');
      return true;
    } catch (err) {
      markSchemaFailed(err);
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[approval-service] schema init attempt ${attempt} failed: ${message}`);
      if (attempt >= attempts) return false;
      await sleep(Math.min(baseDelay * attempt, maxDelay));
    }
  }
  return false;
}

export async function bootstrap(): Promise<Express> {
  await initSchema();
  markSchemaReady();
  return createApp();
}
