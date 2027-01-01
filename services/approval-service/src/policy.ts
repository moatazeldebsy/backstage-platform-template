import fs from 'fs';

export interface PolicyRule {
  // Tool/action name this rule matches, e.g. "sync_app", "rollback_app", "approve_pr".
  action: string;
  // Glob match against the target string (e.g. an ArgoCD app name, "app@revision",
  // or "repo#pr@sha") — each "*" matches any run of characters.
  targetPattern: string;
  requiresApproval: boolean;
  reason: string;
}

const DEFAULT_POLICY: PolicyRule[] = [
  { action: 'sync_app', targetPattern: '*', requiresApproval: true, reason: 'ArgoCD sync is a production-affecting action by default — require approval unless a more specific rule says otherwise.' },
  { action: 'rollback_app', targetPattern: '*', requiresApproval: true, reason: 'ArgoCD rollback always requires approval — it reverts a live deployment.' },
  { action: 'approve_pr', targetPattern: '*', requiresApproval: true, reason: 'Approving a PR is a merge-enabling action — require human sign-off.' },
  { action: 'request_changes', targetPattern: '*', requiresApproval: false, reason: 'Requesting changes blocks merge rather than enabling it — safe to auto-approve.' },
  // scaffold_service: target is the template's namespace/name, lower-cased. Templates that only open a PR
  // on an existing repo, or only touch the local Kind cluster, run without approval.
  ...['slo-definition', 'enable-datadog-apm', 'enable-langfuse-tracing', 'enable-security-scanning', 'deploy-to-kind'].map(t => (
    { action: 'scaffold_service', targetPattern: `default/${t}`, requiresApproval: false, reason: 'Opens a pull request on an existing repo or deploys to local Kind only — the PR review is the gate.' }
  )),
  { action: 'scaffold_test_suite', targetPattern: '*', requiresApproval: true, reason: 'Creates a GitHub repo and can create secrets — require human approval.' },
  { action: 'scaffold_service', targetPattern: '*', requiresApproval: true, reason: 'Creates repos, cloud resources, IAM, namespaces or secrets — require human approval.' },
];

function targetMatches(pattern: string, target: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === target;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (target.length < first.length + last.length || !target.startsWith(first) || !target.endsWith(last)) return false;
  // Middle parts must appear in order between the fixed prefix and suffix.
  let pos = first.length;
  const end = target.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const at = target.indexOf(part, pos);
    if (at === -1 || at + part.length > end) return false;
    pos = at + part.length;
  }
  return true;
}

let cachedPolicy: PolicyRule[] | null = null;

export function loadPolicy(policyPath = process.env.POLICY_FILE ?? '/etc/approval-service/policy.json'): PolicyRule[] {
  if (cachedPolicy) return cachedPolicy;
  try {
    if (fs.existsSync(policyPath)) {
      const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf-8')) as PolicyRule[];
      cachedPolicy = parsed;
      return parsed;
    }
  } catch (err) {
    console.warn(`[approval-service] failed to load policy from ${policyPath}, using default: ${(err as Error).message}`);
  }
  cachedPolicy = DEFAULT_POLICY;
  return DEFAULT_POLICY;
}

export function resetPolicyCache(): void {
  cachedPolicy = null;
}

export function checkPolicy(action: string, target: string): { requiresApproval: boolean; reason: string; matchedRule: string } {
  const policy = loadPolicy();
  for (const rule of policy) {
    if (rule.action === action && targetMatches(rule.targetPattern, target)) {
      return { requiresApproval: rule.requiresApproval, reason: rule.reason, matchedRule: `${rule.action}:${rule.targetPattern}` };
    }
  }
  // No matching rule — fail safe: require approval for anything not explicitly allow-listed.
  return { requiresApproval: true, reason: `No policy rule matched action "${action}" — defaulting to require approval.`, matchedRule: 'default-fallback' };
}
