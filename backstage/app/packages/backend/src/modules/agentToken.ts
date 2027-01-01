import { execFile } from 'child_process';
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from 'crypto';
import type { KeyObject } from 'crypto';
import { promisify } from 'util';

import { ensureKubeconfig, kubeEnv } from './kubeconfig';
import { writeSecureTempFile, cleanupSecureTempDir } from './secureTempFile';

const execFileAsync = promisify(execFile);

// The AI Gateway's tokens for agents and apps created here. Same claims and kid
// as scripts/agent-token.sh, which bootstrap-ai.sh uses for the other agents and
// to decide whether a token must be reissued.

const YEAR_SECONDS = 365 * 24 * 3600;

// The gateway lists every tool to this one.
const CONTROLLER = 'kagent-controller';

// The Agents in kubernetes/kagent/, deployed or not.
export const PLATFORM_AGENTS: ReadonlySet<string> = new Set([
  'contract-assistant',
  'cost-agent',
  'idp-assistant',
  'incident-agent',
  'onboarding-agent',
  'platform-assistant',
  'provisioning-agent',
  'qa-assistant',
  'release-agent',
  'security-agent',
]);

function signingKey(): KeyObject {
  const encoded = process.env.AGENT_TOKEN_SIGNING_KEY;
  if (!encoded) {
    throw new Error(
      'AGENT_TOKEN_SIGNING_KEY is not set on the Backstage backend. scripts/bootstrap-ai.sh sets it: run it, then try again.',
    );
  }
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(Buffer.from(encoded, 'base64'));
  } catch {
    // Reported below, without the original error.
  }
  if (key?.asymmetricKeyType !== 'rsa') {
    throw new Error('AGENT_TOKEN_SIGNING_KEY is not a base64-encoded RSA private key (PEM).');
  }
  return key;
}

/** A JWT for `name` that lets it use `tools` through the AI Gateway. */
export function signAgentToken(name: string, tools: string[], ttlSeconds = YEAR_SECONDS): string {
  if (name === CONTROLLER) {
    throw new Error(`'${CONTROLLER}' is reserved.`);
  }
  // The MCP servers cut it there for approvals and the audit log.
  if (name.length > 64) {
    throw new Error(`The name in a token can have 64 characters at most, '${name}' has ${name.length}.`);
  }
  // The gateway shows no tools to a token with any other shape.
  if (!Array.isArray(tools) || !tools.every(t => typeof t === 'string')) {
    throw new Error('tools must be a list of names.');
  }
  const key = signingKey();
  const kid = createHash('sha256')
    .update(createPublicKey(key).export({ type: 'spki', format: 'der' }))
    .digest('hex')
    .slice(0, 16);
  const now = Math.floor(Date.now() / 1000);
  const unsigned = [
    { alg: 'RS256', typ: 'JWT', kid },
    { iss: 'idp-platform', aud: 'ai-gateway', sub: name, tools, jti: randomUUID(), iat: now, exp: now + ttlSeconds },
  ]
    .map(part => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`;
}

/** Removes JWTs, and base64 "Bearer ..." values, from a message. */
export function redactTokens(message: string): string {
  return message
    .replace(/eyJ[\w-]+(?:\.[\w-]+)*/g, '[redacted]')
    .replace(/QmVhcmVy[A-Za-z0-9+/=]+/g, '[redacted]');
}

function assertDnsLabel(name: string): void {
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new Error(`Invalid name ${JSON.stringify(name)}: use lowercase letters, digits and hyphens, 63 at most.`);
  }
}

export type TokenNamespace = 'kagent' | 'services-dev';

/** What to do about a token that exists. Backstage may not read or replace it. */
function tokenExistsError(name: string, namespace: TokenNamespace): Error {
  const [owner, check] =
    namespace === 'kagent'
      ? ['agent', `kubectl get agents.kagent.dev ${name} -n kagent`]
      : ['app', `kubectl get deployments -n services-dev -l backstage.io/kubernetes-id=${name}`];
  return new Error(
    `Secret ${namespace}/${name}-gateway-token already exists, and is never replaced: an ${owner} may be using it. ` +
      `Choose another name. If it is left over from an earlier attempt or a deleted ${owner}, ask the platform team to ` +
      `make sure that no ${owner} named '${name}' exists (${check}), then to run: ` +
      `kubectl delete secret ${name}-gateway-token -n ${namespace}`,
  );
}

/**
 * Signs a token for the agent (kagent) or app (services-dev) `name` and writes it
 * to a new Secret, `<name>-gateway-token`. An app's token says `app:<name>`, so
 * it can't pass for the agent of that name.
 *
 * With `agentUid`, the uid of the Agent `name`, Kubernetes deletes the Secret
 * together with that Agent. Backstage has no right to delete Secrets.
 */
export async function applyAgentToken(
  name: string,
  tools: string[],
  namespace: TokenNamespace,
  agentUid?: string,
): Promise<void> {
  assertDnsLabel(name);
  if (agentUid !== undefined && !/^[0-9a-f-]{36}$/.test(agentUid)) {
    throw new Error(`Invalid agent uid ${JSON.stringify(agentUid)}.`);
  }
  const owner = agentUid
    ? `
  ownerReferences:
    - apiVersion: kagent.dev/v1alpha2
      kind: Agent
      name: ${name}
      uid: ${agentUid}`
    : '';
  const authorization = `Bearer ${signAgentToken(namespace === 'kagent' ? name : `app:${name}`, tools)}`;
  const secretName = `${name}-gateway-token`;
  // Same shape as _put_secret in bootstrap-ai.sh. --destroy uses the label.
  const secretYaml = `apiVersion: v1
kind: Secret
metadata:
  name: ${secretName}
  namespace: ${namespace}
  labels:
    idp.io/gateway-auth: "true"${owner}
type: Opaque
data:
  authorization: ${Buffer.from(authorization).toString('base64')}
`;
  await ensureKubeconfig();
  const { dir, filePath } = await writeSecureTempFile('gateway-token', 'secret.yaml', secretYaml);
  try {
    await execFileAsync('kubectl', ['create', '-f', filePath], { env: kubeEnv, timeout: 30_000 });
  } catch (e: any) {
    if (/AlreadyExists/.test(e.message)) throw tokenExistsError(name, namespace);
    // kubectl can print the Secret, so the original error stays here.
    throw new Error(`Could not write Secret ${namespace}/${secretName}: ${redactTokens(String(e.message))}`);
  } finally {
    await cleanupSecureTempDir(dir);
  }
}

/** Whether the Secret for the token of the agent or app `name` exists. */
export async function agentTokenExists(name: string, namespace: TokenNamespace): Promise<boolean> {
  assertDnsLabel(name);
  await ensureKubeconfig();
  try {
    // Backstage may not read these Secrets. A dry run of create
    // fails on an existing one just like the real create.
    await execFileAsync(
      'kubectl',
      ['create', 'secret', 'generic', `${name}-gateway-token`, '-n', namespace, '--dry-run=server', '-o', 'name'],
      { env: kubeEnv, timeout: 30_000 },
    );
    return false;
  } catch (e: any) {
    if (/AlreadyExists|already exists/.test(e.message)) return true;
    throw new Error(`Could not check for Secret ${namespace}/${name}-gateway-token: ${e.message}`);
  }
}

/** Throws if the Secret for the token of agent `name` exists. */
export async function assertNoAgentToken(name: string): Promise<void> {
  if (await agentTokenExists(name, 'kagent')) throw tokenExistsError(name, 'kagent');
}

/** On an Agent: the owner/repo it was scaffolded into. */
export const SOURCE_REPO_ANNOTATION = 'idp.io/source-repo';

/**
 * Deletes the Agent `name` if it was scaffolded into `repo` (owner/repo). Any
 * other one of that name is somebody else's. Never one of the platform's own.
 */
export async function deleteAgentOfRepo(
  name: string,
  repo: string | undefined,
): Promise<'deleted' | 'none' | 'not-ours' | 'platform'> {
  assertDnsLabel(name);
  if (name === CONTROLLER || PLATFORM_AGENTS.has(name)) return 'platform';
  await ensureKubeconfig();
  const agent = ['agents.kagent.dev', name, '-n', 'kagent', '--ignore-not-found'];
  let found: string;
  try {
    const { stdout } = await execFileAsync('kubectl', ['get', ...agent, '-o', 'json'], { env: kubeEnv, timeout: 30_000 });
    found = stdout.trim();
  } catch (e: any) {
    // No KAgent in this cluster (bootstrap-ai.sh --skip-kagent), so no Agents.
    if (/doesn't have a resource type/.test(e.message)) return 'none';
    throw e;
  }
  if (!found) return 'none';
  const source: string | undefined = JSON.parse(found).metadata.annotations?.[SOURCE_REPO_ANNOTATION];
  if (!repo || source?.toLowerCase() !== repo.toLowerCase()) return 'not-ours';
  await execFileAsync('kubectl', ['delete', ...agent, '--timeout=20s'], { env: kubeEnv, timeout: 30_000 });
  return 'deleted';
}

/**
 * Throws if a token for `name` would speak for an existing agent. Approvals,
 * consent and the audit log all go by that name.
 */
export async function assertAgentNameFree(name: string): Promise<void> {
  assertDnsLabel(name);
  if (name === CONTROLLER || PLATFORM_AGENTS.has(name)) {
    throw new Error(`'${name}' is reserved for the platform. Choose another name.`);
  }
  await ensureKubeconfig();
  let found: string;
  try {
    const { stdout } = await execFileAsync(
      'kubectl',
      ['get', 'agents.kagent.dev', name, '-n', 'kagent', '--ignore-not-found', '-o', 'name'],
      { env: kubeEnv, timeout: 30_000 },
    );
    found = stdout.trim();
  } catch (e: any) {
    // No KAgent in this cluster (bootstrap-ai.sh --skip-kagent), so no Agents.
    if (/doesn't have a resource type/.test(e.message)) return;
    throw new Error(`Could not check whether the name '${name}' is taken: ${e.message}`);
  }
  if (found) {
    throw new Error(
      `An agent named '${name}' already exists. Choose another name. To change that agent, edit kubernetes/agent.yaml in its repo and apply it.`,
    );
  }
}
