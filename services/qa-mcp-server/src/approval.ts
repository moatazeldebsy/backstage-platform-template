import { createHash } from 'crypto';
import fetch, { RequestInit } from 'node-fetch';

// Consent and approval gate for scaffold_test_suite (docs/agent-approvals.md).
// Same rules as gateScaffold in idp-mcp-server: the tool files the approval
// itself, and the approval covers this template with exactly these values.

const ACTION = 'scaffold_test_suite';
const APPROVAL_SERVICE_URL = process.env.APPROVAL_SERVICE_URL ?? '';
const APPROVAL_SERVICE_TOKEN = process.env.APPROVAL_SERVICE_TOKEN ?? '';
const BACKSTAGE_EXTERNAL_URL = process.env.BACKSTAGE_EXTERNAL_URL ?? 'http://backstage.idp.local';
const HTTP_TIMEOUT_MS = parseInt(process.env.HTTP_TIMEOUT_MS ?? '8000', 10);

export type GateResult = { proceed: true } | { proceed: false; response: Record<string, unknown> };

function auditLog(event: Record<string, unknown>): void {
  console.log('[AUDIT] ' + JSON.stringify({ ts: new Date().toISOString(), server: 'qa-mcp-server', ...event }));
}

async function call(path: string, body?: unknown) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  const init: RequestInit = {
    headers: {
      'Content-Type': 'application/json',
      ...(APPROVAL_SERVICE_TOKEN ? { Authorization: `Bearer ${APPROVAL_SERVICE_TOKEN}` } : {}),
    },
    signal: ctrl.signal,
  };
  if (body !== undefined) Object.assign(init, { method: 'POST', body: JSON.stringify(body) });
  try {
    return await fetch(`${APPROVAL_SERVICE_URL}${path}`, init);
  } finally {
    clearTimeout(timer);
  }
}

async function callJson<T>(path: string, body?: unknown): Promise<T> {
  const res = await call(path, body);
  if (!res.ok) throw new Error(`approval-service error ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function valuesSha256(values: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(values)).digest('hex');
}

export async function gateTestSuite(opts: {
  templateName: string; values: Record<string, unknown>;
  agentId: string; userRef: string; approvalId?: string; reason?: string;
}): Promise<GateResult> {
  const { templateName, values, agentId, userRef, approvalId, reason } = opts;
  const target = `default/${templateName}`;
  const who = { agent: agentId, user_ref: userRef || undefined };

  if (!APPROVAL_SERVICE_URL) {
    auditLog({ action: 'approval_gate_disabled', tool: ACTION, target, ...who,
      warning: 'APPROVAL_SERVICE_URL is unset — this call ran without a policy check' });
    return { proceed: true };
  }

  if (userRef) {
    const qs = new URLSearchParams({ user_ref: userRef, agent: agentId, scope: ACTION });
    const { granted } = await callJson<{ granted: boolean }>(`/consent/check?${qs.toString()}`);
    if (!granted) {
      auditLog({ action: `${ACTION}_consent_denied`, ...who });
      return { proceed: false, response: { error: 'consent_required', user_ref: userRef, agent: agentId, scope: ACTION,
        message: `${agentId} is not authorized to run ${ACTION} on your behalf yet. Grant it at ${BACKSTAGE_EXTERNAL_URL}/approvals, then retry.` } };
    }
  }

  if (approvalId) {
    const id = encodeURIComponent(approvalId);
    const approval = await callJson<{ status: string; action: string; target: string; context?: { values?: Record<string, unknown> } }>(`/approvals/${id}`);
    let problem = '';
    if (approval.action !== ACTION || approval.target !== target) problem = 'it was requested for a different action or template';
    // Compare with the values the approver was shown.
    else if (!approval.context?.values || valuesSha256(approval.context.values) !== valuesSha256(values)) problem = 'the values differ from the ones that were approved';
    else if (approval.status !== 'approved') problem = `its status is ${approval.status}`;
    else {
      // Single-use: approval-service refuses a second consume with 409.
      const res = await call(`/approvals/${id}/consume`, { action: ACTION, target, consumed_by: agentId });
      if (res.status === 409) problem = 'it has already been used';
      else if (!res.ok) throw new Error(`Could not consume approval ${approvalId}: HTTP ${res.status}`);
    }
    auditLog({ action: `${ACTION}_approval_${problem ? 'rejected' : 'verified'}`, ...who, approval_id: approvalId, target, problem: problem || undefined });
    if (!problem) return { proceed: true };
    return { proceed: false, response: { error: 'approval_not_valid', approval_id: approvalId,
      message: `Approval ${approvalId} can't be used: ${problem}. To request a new one, call ${ACTION} again without approval_id.` } };
  }

  const policy = await callJson<{ requires_approval: boolean; reason: string }>('/policy/check', { action: ACTION, target });
  if (!policy.requires_approval) return { proceed: true };

  const approval = await callJson<{ id: string }>('/approvals', {
    action: ACTION, agent: agentId, target, requested_by_user: userRef || undefined,
    context: {
      summary: `${agentId} wants to scaffold test suite ${templateName}${values['name'] ? ` as "${String(values['name'])}"` : ''}`,
      template: `template:${target}`, values, reason: reason ?? '', policy_reason: policy.reason,
    },
  });
  auditLog({ action: `${ACTION}_approval_requested`, ...who, approval_id: approval.id, target });
  return { proceed: false, response: {
    status: 'pending_approval', approval_id: approval.id, template: `template:${target}`,
    approvals_url: `${BACKSTAGE_EXTERNAL_URL}/approvals`,
    message: `This needs human approval (${policy.reason}). Nothing was created. Tell the user to have it approved at the approvals page, then call ${ACTION} again with the same values and approval_id.`,
  } };
}
