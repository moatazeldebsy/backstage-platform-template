import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import fetch, { RequestInit } from 'node-fetch';
import { Counter, Histogram } from 'prom-client';
import fs from 'fs';
import { createHash } from 'crypto';
import { TtlCache, sanitizeUserId, normalizeRepoUrl, parseTemplateRef, parseMemoryValue } from './utils.js';
import { instrumentTools } from './telemetry.js';

// ── Config ────────────────────────────────────────────────────────────────

export const BACKSTAGE_URL          = process.env.BACKSTAGE_URL          ?? 'http://backstage:7007';
export const BACKSTAGE_EXTERNAL_URL = process.env.BACKSTAGE_EXTERNAL_URL ?? 'http://backstage.idp.local';
export const BACKSTAGE_TOKEN        = process.env.BACKSTAGE_TOKEN        ?? '';
export const PROMETHEUS_URL         = process.env.PROMETHEUS_URL         ?? 'http://prometheus-kube-prometheus-prometheus.monitoring:9090';
export const K8S_API                = process.env.K8S_API                ?? 'https://kubernetes.default.svc';
export const K8S_TOKEN              = process.env.K8S_TOKEN              ?? '';
export const HTTP_TIMEOUT_MS        = parseInt(process.env.HTTP_TIMEOUT_MS ?? '8000', 10);
// ADP Phase 4 — HiTL approval gate (docs/agentic-platform.md). Unset by default;
// check_policy/request_approval/get_approval_status degrade to no-ops until deployed.
export const APPROVAL_SERVICE_URL   = process.env.APPROVAL_SERVICE_URL   ?? '';
// Bearer token approval-service requires on approval, policy and consent calls
// (SERVICE_TOKEN in the approval-service-auth Secret, made by bootstrap-ai.sh --adp).
const APPROVAL_SERVICE_TOKEN = process.env.APPROVAL_SERVICE_TOKEN ?? '';
function approvalHeaders(): Record<string, string> {
  return APPROVAL_SERVICE_TOKEN ? { Authorization: `Bearer ${APPROVAL_SERVICE_TOKEN}` } : {};
}

// ── Module-scoped caches (survive across per-request McpServer instances) ─

export const templateListCache   = new TtlCache<unknown[]>();
export const templateParamsCache = new TtlCache<unknown>();
export const catalogSearchCache  = new TtlCache<unknown[]>();

export function clearAllCaches(): void {
  templateListCache.clear();
  templateParamsCache.clear();
  catalogSearchCache.clear();
}

// ── Service-account token ─────────────────────────────────────────────────

const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
export let cachedSaToken = '';
try {
  if (fs.existsSync(SA_TOKEN_PATH)) {
    cachedSaToken = fs.readFileSync(SA_TOKEN_PATH, 'utf8').trim();
    fs.watch(SA_TOKEN_PATH, { persistent: false }, () => {
      try { cachedSaToken = fs.readFileSync(SA_TOKEN_PATH, 'utf8').trim(); }
      catch { /* keep last good token */ }
    });
  }
} catch { /* not in-cluster; K8S_TOKEN env var used instead */ }

// ── Metrics ───────────────────────────────────────────────────────────────

export const SERVER_NAME = 'idp-mcp-server';
export const toolCalls     = new Counter({ name: 'mcp_tool_calls_total',       help: 'Total MCP tool calls',                    labelNames: ['server', 'tool', 'outcome'] });
export const toolDuration  = new Histogram({ name: 'mcp_tool_duration_seconds', help: 'MCP tool call duration',                 labelNames: ['server', 'tool'] });
export const agentToolCalls = new Counter({ name: 'mcp_agent_tool_calls_total', help: 'Tool calls attributed per calling agent', labelNames: ['server', 'tool', 'agent'] });

export function auditLog(event: Record<string, unknown>): void {
  console.log('[AUDIT] ' + JSON.stringify({ ts: new Date().toISOString(), server: SERVER_NAME, ...event }));
}

// ── HTTP helpers ──────────────────────────────────────────────────────────

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchCatalog(path: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (BACKSTAGE_TOKEN) headers['Authorization'] = `Bearer ${BACKSTAGE_TOKEN}`;
  const res = await fetchWithTimeout(`${BACKSTAGE_URL}${path}`, { headers });
  if (!res.ok) throw new Error(`Backstage API error ${res.status}: ${await res.text()}`);
  return res.json();
}

export async function fetchPrometheus(query: string) {
  const url = `${PROMETHEUS_URL}/api/v1/query?query=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`Prometheus error ${res.status}`);
  return res.json() as Promise<{ data: { result: Array<{ metric: Record<string, string>; value: [number, string] }> } }>;
}

// ADP Phase 4b — consent gate (docs/agent-approvals.md). Distinct from the
// Phase 4 approval gate below: this checks whether the specific user the
// agent is acting for (userRef, bound at the HTTP boundary from
// X-Backstage-User) has standing-authorized this agent for this tool at all.
// Degrades to "always allowed" when either the approval service isn't
// deployed or no verified userRef is present — the same fail-open shape as
// check_policy/request_approval, so a base install without Phase 4/4b
// behaves exactly as before.
export async function checkConsent(userRef: string, agent: string, scope: string): Promise<{ granted: boolean }> {
  if (!APPROVAL_SERVICE_URL || !userRef) return { granted: true };
  const qs = new URLSearchParams({ user_ref: userRef, agent, scope });
  const res = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/consent/check?${qs.toString()}`, { headers: approvalHeaders() });
  if (!res.ok) throw new Error(`approval-service error ${res.status}: ${await res.text()}`);
  return res.json() as Promise<{ granted: boolean }>;
}

// ── Scaffold approval gate (docs/agent-approvals.md) ──────────────────────
// An approval is bound to the action, the template and a hash of the exact
// values, so an approved request can't be replayed with different parameters.

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function valuesSha256(values: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(values)).digest('hex');
}

async function templateCostEstimate(templateRef: string): Promise<string> {
  try {
    const { namespace, name } = parseTemplateRef(templateRef);
    const entity = await fetchCatalog(`/api/catalog/entities/by-name/Template/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`) as {
      metadata?: { annotations?: Record<string, string> };
    };
    return entity.metadata?.annotations?.['idp.io/estimated-monthly-usd'] ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

// Backstage applies a template's JSON-schema `default`s only in the browser form;
// its scaffolder API renders an omitted parameter as blank. Fill the gaps from the
// template itself so an agent-run template matches a portal run (an S3 claim with
// an empty region fails validation). Runs before the dry run and the approval, so
// the approver sees the values that will really be used. Leaves the values as they
// are if the template can't be read.
export async function applyTemplateDefaults(templateRef: string, values: Record<string, unknown>): Promise<Record<string, unknown>> {
  let params: Array<{ properties?: Record<string, { default?: unknown }> }>;
  try {
    const { namespace, name } = parseTemplateRef(templateRef);
    const entity = await fetchCatalog(`/api/catalog/entities/by-name/Template/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`) as {
      spec?: { parameters?: typeof params | typeof params[number] };
    };
    const raw = entity.spec?.parameters ?? [];
    params = Array.isArray(raw) ? raw : [raw];
  } catch {
    return values;
  }
  const filled: Record<string, unknown> = { ...values };
  for (const step of params) {
    for (const [key, prop] of Object.entries(step.properties ?? {})) {
      if (filled[key] === undefined && prop && prop.default !== undefined) filled[key] = prop.default;
    }
  }
  return filled;
}

export type ScaffoldGateResult = { proceed: true } | { proceed: false; response: Record<string, unknown> };

export async function gateScaffold(opts: {
  action: string; templateRef: string; values: Record<string, unknown>;
  agentId: string; userRef: string; approvalId?: string; reason?: string;
}): Promise<ScaffoldGateResult> {
  const { action, templateRef, values, agentId, userRef, approvalId, reason } = opts;
  // Namespace-qualified and lower-cased (catalog refs are case-insensitive), so a
  // same-named template registered in another namespace can't match an auto rule.
  const { namespace, name } = parseTemplateRef(templateRef);
  const target = `${namespace}/${name}`.toLowerCase();
  if (!APPROVAL_SERVICE_URL) {
    auditLog({ action: 'approval_gate_disabled', tool: action, target, agent: agentId,
      warning: 'APPROVAL_SERVICE_URL is unset — this call ran without a policy check' });
    return { proceed: true };
  }
  const hash = valuesSha256(values);

  if (approvalId) {
    const res = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/approvals/${encodeURIComponent(approvalId)}`, { headers: approvalHeaders() });
    if (!res.ok) throw new Error(`Could not verify approval ${approvalId}: HTTP ${res.status}`);
    const approval = await res.json() as { status: string; action: string; target: string; context?: { values?: Record<string, unknown> }; consumed_at?: string | null };
    const used = `it has already been used (approvals are single-use: call ${action} again without approval_id to request a new one)`;
    let problem = '';
    if (approval.action !== action || approval.target !== target) problem = 'it was requested for a different action or template';
    // Hash the values the approver was shown, not a stored hash, so what was displayed is what runs.
    else if (!approval.context?.values || valuesSha256(approval.context.values) !== hash) problem = 'the values differ from the ones that were approved';
    else if (approval.status !== 'approved') problem = `its status is ${approval.status}`;
    else if (approval.consumed_at) problem = used;
    if (!problem) {
      // Single-use: consume it before acting, so one human decision authorises
      // one scaffold. approval-service does this in one conditional UPDATE, so
      // a concurrent replay gets 409 here.
      const consumeRes = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/approvals/${encodeURIComponent(approvalId)}/consume`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...approvalHeaders() },
        body: JSON.stringify({ action, target, consumed_by: agentId }),
      });
      if (consumeRes.status === 409) problem = used;
      else if (!consumeRes.ok) throw new Error(`Could not consume approval ${approvalId}: HTTP ${consumeRes.status}`);
    }
    if (problem) {
      auditLog({ action: `${action}_approval_rejected`, agent: agentId, user_ref: userRef || undefined, approval_id: approvalId, target, problem });
      return { proceed: false, response: { error: 'approval_not_valid', approval_id: approvalId,
        message: `Approval ${approvalId} can't be used: ${problem}. Do not change the values; if they must change, call ${action} again without approval_id to request a new approval.` } };
    }
    auditLog({ action: `${action}_approval_verified`, agent: agentId, user_ref: userRef || undefined, approval_id: approvalId, target });
    return { proceed: true };
  }

  const policyRes = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/policy/check`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...approvalHeaders() }, body: JSON.stringify({ action, target }),
  });
  if (!policyRes.ok) throw new Error(`approval-service error ${policyRes.status}: ${await policyRes.text()}`);
  const policy = await policyRes.json() as { requires_approval: boolean; reason: string };
  if (!policy.requires_approval) return { proceed: true };

  const estimate = await templateCostEstimate(templateRef);
  const context = {
    summary: `${agentId} wants to run template ${name}${values['name'] ? ` for "${String(values['name'])}"` : ''}`,
    template: templateRef, values, values_sha256: hash, estimated_monthly_usd: estimate,
    reason: reason ?? '', policy_reason: policy.reason,
  };
  const createRes = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/approvals`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...approvalHeaders() },
    body: JSON.stringify({ action, agent: agentId, target, context, requested_by_user: userRef || undefined }),
  });
  if (!createRes.ok) throw new Error(`approval-service error ${createRes.status}: ${await createRes.text()}`);
  const approval = await createRes.json() as { id: string; status: string };
  auditLog({ action: `${action}_approval_requested`, agent: agentId, user_ref: userRef || undefined, approval_id: approval.id, target, estimated_monthly_usd: estimate });
  return { proceed: false, response: {
    status: 'pending_approval', approval_id: approval.id, template: templateRef, estimated_monthly_usd: estimate,
    approvals_url: `${BACKSTAGE_EXTERNAL_URL}/approvals`,
    message: `This template needs human approval (${policy.reason}). Nothing was created. Tell the user to approve it at the approvals page, then call ${action} again with the same values and approval_id.`,
  } };
}

export async function fetchK8s(path: string) {
  const token = K8S_TOKEN || cachedSaToken;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetchWithTimeout(`${K8S_API}${path}`, { headers });
  if (!res.ok) throw new Error(`K8s API error ${res.status}`);
  return res.json() as Promise<{ items: Array<Record<string, unknown>> }>;
}

// ── MCP Server factory ────────────────────────────────────────────────────
// Stateless Streamable HTTP requires a fresh McpServer per request.
// agentId comes from X-Agent-ID; userRef from X-Backstage-User.
// userRef is bound here at the HTTP boundary — LLM tool arguments cannot
// override it, preventing cross-user IDOR on memory operations.

export function createServer(agentId = 'unknown', userRef = '') {
  const server = new McpServer({ name: 'idp-mcp-server', version: '1.0.0' });

  // Wraps every server.tool() registered below in a Langfuse span. Must come
  // before the registrations. No-op (and does not patch anything) unless
  // tracing is enabled — see telemetry.ts.
  instrumentTools(server, { serverName: SERVER_NAME, agentId, userRef });

  // ── catalog_search ────────────────────────────────────────────────────

  server.tool(
    'catalog_search',
    'Search the Backstage service catalog for components, APIs, and resources',
    {
      query: z.string().describe('Search term — service name, team name, or keyword'),
      kind: z.enum(['Component', 'Resource', 'API', 'System']).optional().describe('Limit results to this entity kind'),
    },
    async ({ query, kind }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'catalog_search' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'catalog_search', agent: agentId });
      let outcome = 'success';
      try {
        const kindParam = kind ? `filter=kind=${kind}&` : '';
        const cacheKey = `${kind ?? ''}:${query}`;
        const cached = catalogSearchCache.get(cacheKey);
        if (cached) return { content: [{ type: 'text' as const, text: JSON.stringify(cached, null, 2) }] };

        const data = await fetchCatalog(`/api/catalog/entities?${kindParam}filter=metadata.name=${encodeURIComponent(query)}`) as unknown[];
        type CatalogEntity = { metadata: { name: string; description?: string }; kind: string; spec?: { owner?: string; type?: string } };
        let results: Array<{ name: string; kind: string; type?: string; owner?: string; description?: string }>;

        if (!Array.isArray(data) || data.length === 0) {
          const all = await fetchCatalog(`/api/catalog/entities?${kindParam}limit=200`) as CatalogEntity[];
          results = all
            .filter(e =>
              e.metadata.name.toLowerCase().includes(query.toLowerCase()) ||
              (e.metadata.description ?? '').toLowerCase().includes(query.toLowerCase())
            )
            .slice(0, 10)
            .map(e => ({ name: e.metadata.name, kind: e.kind, type: e.spec?.type, owner: e.spec?.owner, description: e.metadata.description }));
        } else {
          results = (data as CatalogEntity[]).map(e => ({
            name: e.metadata.name, kind: e.kind, type: e.spec?.type, owner: e.spec?.owner, description: e.metadata.description,
          }));
        }
        catalogSearchCache.set(cacheKey, results, 30_000);
        return { content: [{ type: 'text' as const, text: JSON.stringify(results, null, 2) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'catalog_search', outcome }); }
    },
  );

  // ── get_service_metrics ───────────────────────────────────────────────

  server.tool(
    'get_service_metrics',
    'Query Prometheus metrics for a service by name',
    {
      service_name: z.string().describe('The Kubernetes service name (e.g. hello-service)'),
      metric: z.string().optional().describe('Specific metric name (default: http_requests_total)'),
    },
    async ({ service_name, metric = 'http_requests_total' }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'get_service_metrics' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'get_service_metrics', agent: agentId });
      let outcome = 'success';
      try {
        const data = await fetchPrometheus(`${metric}{job="${service_name}"}`);
        const results = data.data.result.map(r => ({
          labels: r.metric,
          value: r.value[1],
          timestamp: new Date(r.value[0] * 1000).toISOString(),
        }));
        return {
          content: [{
            type: 'text' as const,
            text: results.length > 0
              ? JSON.stringify(results, null, 2)
              : `No metrics found for ${metric} on service "${service_name}". The service may not be scraping yet.`,
          }],
        };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'get_service_metrics', outcome }); }
    },
  );

  // ── scaffold_service ──────────────────────────────────────────────────

  server.tool(
    'scaffold_service',
    'Trigger a Backstage scaffolder template to create a new service.',
    {
      template_ref: z.string().describe('Template entity ref, e.g. template:default/nodejs-service'),
      values: z.record(z.string(), z.unknown()).describe('Template parameter values.'),
      dry_run: z.boolean().optional().describe('If true, validate and preview without calling the Backstage API.'),
      approval_id: z.string().optional().describe('The approval_id from an earlier pending_approval response. Retry with exactly the same values.'),
      reason: z.string().optional().describe('Why this is needed, shown to the human approver.'),
    },
    async ({ template_ref, values, dry_run, approval_id, reason }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'scaffold_service' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'scaffold_service', agent: agentId });
      let outcome = 'success';
      try {
        const enrichedValues: Record<string, unknown> = await applyTemplateDefaults(template_ref, { ...values });
        enrichedValues['repoUrl'] = normalizeRepoUrl(enrichedValues);

        auditLog({ action: 'scaffold_service_requested', agent: agentId, user_ref: userRef || undefined, template: template_ref, service: enrichedValues['name'], dry_run: !!dry_run });

        if (dry_run) {
          return {
            content: [{
              type: 'text' as const,
              text: JSON.stringify({ dry_run: true, message: 'Dry run — no service created. Review the parameters below, then call scaffold_service again without dry_run to proceed.', template: template_ref, values: enrichedValues }, null, 2),
            }],
          };
        }

        const consent = await checkConsent(userRef, agentId, 'scaffold_service');
        if (!consent.granted) {
          outcome = 'denied';
          auditLog({ action: 'scaffold_service_consent_denied', agent: agentId, user_ref: userRef || undefined });
          return {
            content: [{
              type: 'text' as const,
              text: JSON.stringify({
                error: 'consent_required',
                message: `${agentId} is not authorized to run scaffold_service on your behalf yet. Ask a platform admin to grant it via POST /consent/grant on approval-service, or grant it yourself from the Backstage approvals page once consent self-service ships.`,
                user_ref: userRef || null,
                agent: agentId,
                scope: 'scaffold_service',
              }, null, 2),
            }],
          };
        }

        const gate = await gateScaffold({ action: 'scaffold_service', templateRef: template_ref, values: enrichedValues, agentId, userRef, approvalId: approval_id, reason });
        if (!gate.proceed) {
          outcome = 'gated';
          return { content: [{ type: 'text' as const, text: JSON.stringify(gate.response, null, 2) }] };
        }

        const authHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
        if (BACKSTAGE_TOKEN) authHeaders['Authorization'] = `Bearer ${BACKSTAGE_TOKEN}`;
        const res = await fetchWithTimeout(`${BACKSTAGE_URL}/api/scaffolder/v2/tasks`, {
          method: 'POST', headers: authHeaders,
          body: JSON.stringify({ templateRef: template_ref, values: enrichedValues }),
        });
        if (!res.ok) throw new Error(`Scaffolder error ${res.status}: ${await res.text()}`);
        const task = await res.json() as { id: string };

        // Poll for completion with exponential backoff + jitter.
        const pollHeaders: Record<string, string> = {};
        if (BACKSTAGE_TOKEN) pollHeaders['Authorization'] = `Bearer ${BACKSTAGE_TOKEN}`;
        const deadline = Date.now() + 180_000;
        let taskStatus = 'processing';
        let taskOutput: unknown;
        let attempt = 0;
        while (Date.now() < deadline) {
          const base = Math.min(4000, 500 * Math.pow(2, attempt));
          await new Promise(r => setTimeout(r, base * (0.8 + Math.random() * 0.4)));
          attempt++;
          const statusRes = await fetchWithTimeout(`${BACKSTAGE_URL}/api/scaffolder/v2/tasks/${task.id}`, { headers: pollHeaders });
          if (statusRes.ok) {
            const body = await statusRes.json() as { status: string; output?: unknown };
            taskStatus = body.status;
            taskOutput = body.output;
            if (taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'cancelled') break;
          }
        }

        auditLog({ action: 'scaffold_service_completed', agent: agentId, user_ref: userRef || undefined, template: template_ref, task_id: task.id, status: taskStatus });
        if (taskStatus === 'failed') outcome = 'error';

        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify({ task_id: task.id, status: taskStatus, output: taskOutput, ui_url: `${BACKSTAGE_EXTERNAL_URL}/create/tasks/${task.id}` }, null, 2),
          }],
        };
      } catch (err) {
        outcome = 'error';
        auditLog({ action: 'scaffold_service_error', agent: agentId, user_ref: userRef || undefined, error: String(err) });
        throw err;
      } finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'scaffold_service', outcome }); }
    },
  );

  // ── list_deployments ──────────────────────────────────────────────────

  server.tool(
    'list_deployments',
    'List Kubernetes Deployments and their readiness status.',
    // Goes into the K8s API path, so only a real namespace name is allowed.
    { namespace: z.string().max(63).regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'must be a Kubernetes namespace name').optional().describe('K8s namespace. Omit to query services-dev and services.') },
    async ({ namespace }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'list_deployments' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'list_deployments', agent: agentId });
      let outcome = 'success';
      try {
        const namespacesToQuery = namespace ? [namespace] : ['services-dev', 'services'];
        const allDeployments: unknown[] = [];
        for (const ns of namespacesToQuery) {
          const data = await fetchK8s(`/apis/apps/v1/namespaces/${ns}/deployments`);
          allDeployments.push(...data.items.map((d: Record<string, unknown>) => {
            const meta     = d['metadata'] as Record<string, unknown>;
            const spec     = d['spec']     as Record<string, unknown>;
            const status   = d['status']   as Record<string, unknown>;
            const containers = ((spec['template'] as Record<string, unknown>)?.['spec'] as Record<string, unknown>);
            const first    = (containers?.['containers'] as Array<Record<string, unknown>>)?.[0];
            return { name: meta['name'], namespace: meta['namespace'], replicas: spec['replicas'], ready_replicas: status['readyReplicas'] ?? 0, image: first?.['image'] ?? 'unknown' };
          }));
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(allDeployments, null, 2) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'list_deployments', outcome }); }
    },
  );

  // ── list_templates ────────────────────────────────────────────────────

  server.tool(
    'list_templates',
    'List all available Backstage scaffolder templates.',
    {},
    async () => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'list_templates' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'list_templates', agent: agentId });
      let outcome = 'success';
      try {
        const hit = templateListCache.get('all');
        if (hit) return { content: [{ type: 'text' as const, text: JSON.stringify(hit, null, 2) }] };
        const data = await fetchCatalog('/api/catalog/entities?filter=kind=Template&limit=100') as Array<{
          metadata: { name: string; description?: string; title?: string };
          spec?: { type?: string };
        }>;
        const templates = data.map(e => ({
          name: e.metadata.name,
          title: e.metadata.title ?? e.metadata.name,
          description: e.metadata.description,
          templateRef: `template:default/${e.metadata.name}`,
          type: e.spec?.type,
        }));
        templateListCache.set('all', templates, 60_000);
        return { content: [{ type: 'text' as const, text: JSON.stringify(templates, null, 2) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'list_templates', outcome }); }
    },
  );

  // ── get_template_params ───────────────────────────────────────────────

  server.tool(
    'get_template_params',
    'Fetch the exact parameter schema for a Backstage scaffolder template.',
    { template_ref: z.string().describe('Template entity ref, e.g. template:default/nodejs-service') },
    async ({ template_ref }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'get_template_params' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'get_template_params', agent: agentId });
      let outcome = 'success';
      try {
        const cached = templateParamsCache.get(template_ref);
        if (cached) return { content: [{ type: 'text' as const, text: JSON.stringify(cached, null, 2) }] };
        const { namespace, name } = parseTemplateRef(template_ref);
        const entity = await fetchCatalog(`/api/catalog/entities/by-name/Template/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`) as {
          metadata: { name: string; title?: string; description?: string };
          spec?: { parameters?: Array<{ title?: string; required?: string[]; properties?: Record<string, unknown> }> };
        };
        const result = { name: entity.metadata.name, title: entity.metadata.title, description: entity.metadata.description, parameters: entity.spec?.parameters ?? [] };
        templateParamsCache.set(template_ref, result, 120_000);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'get_template_params', outcome }); }
    },
  );

  // ── User memory ───────────────────────────────────────────────────────
  // Stored in ConfigMap user-memory-<sanitized-userId> in the kagent namespace.
  // memoryKey is derived at factory time from X-Backstage-User, not from tool
  // arguments, to prevent cross-user IDOR.

  const MEMORY_NS = 'kagent';
  const memoryKey = userRef ? sanitizeUserId(userRef) : `agent-${sanitizeUserId(agentId)}`;
  // sanitizeUserId already strips everything but [a-z0-9-]; this re-check is
  // the hard gate against path-injection into the K8s API URL below.
  if (!/^[a-z0-9-]{1,70}$/.test(memoryKey)) {
    throw new Error('Invalid memoryKey derived from user/agent identifiers');
  }

  server.tool(
    'get_user_memory',
    'Retrieve persistent preferences for the current user.',
    {},
    async () => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'get_user_memory' });
      let outcome = 'success';
      try {
        const cmName = `user-memory-${memoryKey}`;
        const token = K8S_TOKEN || cachedSaToken;
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetchWithTimeout(`${K8S_API}/api/v1/namespaces/${MEMORY_NS}/configmaps/${encodeURIComponent(cmName)}`, { headers });
        if (res.status === 404) return { content: [{ type: 'text' as const, text: JSON.stringify({ preferences: {} }) }] };
        if (!res.ok) throw new Error(`K8s configmap GET returned ${res.status}`);
        const cm = await res.json() as { data?: Record<string, string> };
        return { content: [{ type: 'text' as const, text: JSON.stringify({ preferences: JSON.parse(cm.data?.preferences ?? '{}') }) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'get_user_memory', outcome }); }
    },
  );

  server.tool(
    'set_user_memory',
    'Update a single preference key for the current user.',
    {
      key: z.string().describe('Preference key'),
      value: z.string().describe('New value'),
    },
    async ({ key, value }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'set_user_memory' });
      let outcome = 'success';
      try {
        const cmName = `user-memory-${memoryKey}`;
        const token = K8S_TOKEN || cachedSaToken;
        const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const getRes = await fetchWithTimeout(`${K8S_API}/api/v1/namespaces/${MEMORY_NS}/configmaps/${encodeURIComponent(cmName)}`, { headers });
        let preferences: Record<string, unknown> = {};
        let exists = false;
        if (getRes.ok) {
          exists = true;
          const cm = await getRes.json() as { data?: Record<string, string> };
          try { preferences = JSON.parse(cm.data?.preferences ?? '{}'); } catch { preferences = {}; }
        }

        const parsedValue = parseMemoryValue(key, value);
        preferences[key] = parsedValue;

        const cmBody = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: cmName, namespace: MEMORY_NS, labels: { 'app.kubernetes.io/managed-by': 'idp-mcp-server' } }, data: { preferences: JSON.stringify(preferences) } };
        const method = exists ? 'PUT' : 'POST';
        const url = exists ? `${K8S_API}/api/v1/namespaces/${MEMORY_NS}/configmaps/${encodeURIComponent(cmName)}` : `${K8S_API}/api/v1/namespaces/${MEMORY_NS}/configmaps`;
        const putRes = await fetchWithTimeout(url, { method, headers, body: JSON.stringify(cmBody) });
        if (!putRes.ok) throw new Error(`K8s configmap ${method} returned ${putRes.status}`);

        auditLog({ action: 'user_memory_updated', memoryKey, key });
        return { content: [{ type: 'text' as const, text: JSON.stringify({ updated: { [key]: parsedValue } }) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'set_user_memory', outcome }); }
    },
  );

  // ── catalog_semantic_search ───────────────────────────────────────────

  server.tool(
    'catalog_semantic_search',
    'Semantic natural-language search across the Backstage catalog and TechDocs.',
    {
      query: z.string().describe('Natural-language query'),
      limit: z.number().int().min(1).max(20).optional().describe('Max results (default 5)'),
    },
    async ({ query, limit = 5 }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'catalog_semantic_search' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'catalog_semantic_search', agent: agentId });
      let outcome = 'success';
      try {
        const url = `${BACKSTAGE_URL}/api/rag-search/search?q=${encodeURIComponent(query)}&limit=${limit}`;
        const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${BACKSTAGE_TOKEN}`, 'Content-Type': 'application/json' } });
        if (!res.ok) throw new Error(`RAG search error ${res.status}: ${await res.text()}`);
        const data = await res.json() as { results?: Array<{ title: string; text: string; location: string; score?: number }> };
        const results = (data.results ?? []).slice(0, limit);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ query, total: results.length, results }) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'catalog_semantic_search', outcome }); }
    },
  );

  // ── get_core4_report ──────────────────────────────────────────────────
  // DX Core 4 from the Engineering Intelligence plugin — the same numbers the
  // /core4 page shows, team-level only, with the response floor already applied.

  server.tool(
    'get_core4_report',
    'DX Core 4 engineering productivity report (Speed, Effectiveness, Quality, Impact): each area\'s key metric, score and quarter-over-quarter movement, plus a per-team breakdown. Team-level only — never use it to evaluate individuals or set targets.',
    {
      team: z.string().optional().describe('Only return this team\'s row of the breakdown (catalog Group name, e.g. "payments")'),
    },
    async ({ team }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'get_core4_report' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'get_core4_report', agent: agentId });
      let outcome = 'success';
      try {
        const report = await fetchCatalog('/api/engineering-intelligence/core4') as {
          generatedAt: string;
          guardrail: string;
          areas: Record<string, { label: string; score: number | null; status: string; keyLabel: string; key: { value: number } | null; notMeasured: unknown[] }>;
          teams: Array<{ team: string }>;
          change: unknown;
          survey: unknown;
        };
        // Trimmed to what a model needs to answer: the evidence rows stay on the page.
        const summary = {
          generatedAt: report.generatedAt,
          guardrail: report.guardrail,
          areas: Object.values(report.areas).map(a => ({
            area: a.label,
            score: a.score,
            status: a.status,
            keyMetric: a.keyLabel,
            keyValue: a.key?.value ?? null,
            notMeasured: a.notMeasured,
          })),
          change: report.change,
          survey: report.survey,
          teams: team ? report.teams.filter(t => t.team === team) : report.teams,
          ui_url: `${BACKSTAGE_EXTERNAL_URL}/core4`,
        };
        return { content: [{ type: 'text' as const, text: JSON.stringify(summary) }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'get_core4_report', outcome }); }
    },
  );

  // ── ADP Phase 4 — HiTL approval gate (docs/agentic-platform.md) ──────────
  // These three tools proxy to approval-service. Bind them to any agent whose
  // other tools include a mutating action gated behind APPROVAL_SERVICE_URL
  // (sync_app, rollback_app, approve_pr today).

  server.tool(
    'check_policy',
    'Check whether an action on a target requires human approval before it can proceed for real (non-dry-run).',
    {
      action: z.string().describe('Tool/action name, e.g. "sync_app", "rollback_app", "approve_pr"'),
      target: z.string().describe('Exactly what is being acted on. sync_app/rollback_app: the approval_target their dry run returns. approve_pr: "org/repo#42@<head_sha>"'),
    },
    async ({ action, target }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'check_policy' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'check_policy', agent: agentId });
      let outcome = 'success';
      try {
        if (!APPROVAL_SERVICE_URL) {
          return { content: [{ type: 'text' as const, text: JSON.stringify({ requires_approval: false, reason: 'Approval service not deployed — Phase 4 not enabled.' }) }] };
        }
        const res = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/policy/check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...approvalHeaders() },
          body: JSON.stringify({ action, target }),
        });
        if (!res.ok) throw new Error(`approval-service error ${res.status}: ${await res.text()}`);
        return { content: [{ type: 'text' as const, text: await res.text() }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'check_policy', outcome }); }
    },
  );

  server.tool(
    'request_approval',
    'Request human approval for a mutating action. Returns immediately with a pending (or auto-approved, if policy allows) approval_id — a human must then decide it in the Backstage approval UI before you retry the original tool call with approval_id set.',
    {
      action: z.string().describe('Tool/action name, e.g. "sync_app", "rollback_app", "approve_pr"'),
      target: z.string().describe('Exactly what is being acted on. sync_app/rollback_app: the approval_target their dry run returns. approve_pr: "org/repo#42@<head_sha>"'),
      context: z.record(z.string(), z.unknown()).optional().describe('Extra context to show the human approver (e.g. why you want to do this)'),
    },
    async ({ action, target, context }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'request_approval' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'request_approval', agent: agentId });
      let outcome = 'success';
      try {
        if (!APPROVAL_SERVICE_URL) {
          return { content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Approval service not deployed — Phase 4 not enabled.' }) }] };
        }
        // The scaffold tools file their own approval with the exact values; one filed
        // here could show the approver a context that doesn't match what runs.
        if (action === 'scaffold_service' || action === 'scaffold_test_suite') {
          outcome = 'denied';
          return { content: [{ type: 'text' as const, text: JSON.stringify({ error: `Call ${action} directly; it requests its own approval when the template needs one.` }) }] };
        }
        const res = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/approvals`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...approvalHeaders() },
          body: JSON.stringify({ action, agent: agentId, target, context: context ?? {}, requested_by_user: userRef || undefined }),
        });
        if (!res.ok) throw new Error(`approval-service error ${res.status}: ${await res.text()}`);
        return { content: [{ type: 'text' as const, text: await res.text() }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'request_approval', outcome }); }
    },
  );

  server.tool(
    'get_approval_status',
    'Check the current status of a previously requested approval (pending, approved, or denied).',
    {
      approval_id: z.string().describe('The approval_id returned by request_approval'),
    },
    async ({ approval_id }) => {
      const end = toolDuration.startTimer({ server: SERVER_NAME, tool: 'get_approval_status' });
      agentToolCalls.inc({ server: SERVER_NAME, tool: 'get_approval_status', agent: agentId });
      let outcome = 'success';
      try {
        if (!APPROVAL_SERVICE_URL) {
          return { content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Approval service not deployed — Phase 4 not enabled.' }) }] };
        }
        const res = await fetchWithTimeout(`${APPROVAL_SERVICE_URL}/approvals/${encodeURIComponent(approval_id)}`, { headers: approvalHeaders() });
        if (!res.ok) throw new Error(`approval-service error ${res.status}: ${await res.text()}`);
        return { content: [{ type: 'text' as const, text: await res.text() }] };
      } catch (err) { outcome = 'error'; throw err; }
      finally { end(); toolCalls.inc({ server: SERVER_NAME, tool: 'get_approval_status', outcome }); }
    },
  );

  return server;
}
