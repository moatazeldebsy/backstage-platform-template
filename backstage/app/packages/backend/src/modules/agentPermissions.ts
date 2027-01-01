/**
 * Clears what an earlier agent called `name` was allowed: users' consent, and
 * approvals it hasn't used. approval-service knows agents by name only, so a new
 * agent would inherit them. Throws if that can't be done.
 */
export async function clearAgentPermissions(name: string, approvalServiceUrl: string | undefined): Promise<void> {
  const token = process.env.APPROVAL_SERVICE_DECIDER_TOKEN;
  // No approval layer (bootstrap-ai.sh without --adp), so nothing was granted:
  // that takes this token.
  if (!token) return;
  const fail = (reason: string) =>
    new Error(`Could not clear what an earlier agent named '${name}' was allowed: ${reason}`);
  if (!approvalServiceUrl) throw fail('the URL of approval-service is not configured.');

  let res: Response;
  try {
    res = await fetch(`${approvalServiceUrl}/agents/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ agent: name }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e: any) {
    throw fail(`approval-service did not answer (${e.message}).`);
  }
  if (!res.ok) {
    const hint = res.status === 404 ? ' It is too old: run scripts/bootstrap-ai.sh --adp to update it.' : '';
    throw fail(`approval-service returned HTTP ${res.status}.${hint}`);
  }
}
