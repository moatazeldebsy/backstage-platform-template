import { createBackendModule } from '@backstage/backend-plugin-api';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';

import { applyAgentToken, redactTokens, signAgentToken } from './agentToken';
import { ensureKubeconfig, kubeEnv } from './kubeconfig';
import { writeSecureTempFile, cleanupSecureTempDir } from './secureTempFile';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const CONTRACT_MCP_HELM_VALUES = `
fullnameOverride: contract-mcp-server
replicaCount: 1
image:
  repository: localhost:5003/contract-mcp-server
  tag: "0.1.0"
  pullPolicy: Always
service:
  type: ClusterIP
  port: 3003
  targetPort: 3003
ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/ssl-redirect: "false"
  hosts:
    - host: contract-mcp-server.idp.local
      paths:
        - path: /
          pathType: Prefix
  tls: []
livenessProbe:
  httpGet:
    path: /healthz
    port: http
  initialDelaySeconds: 10
  periodSeconds: 15
readinessProbe:
  httpGet:
    path: /ready
    port: http
  initialDelaySeconds: 5
  periodSeconds: 10
resources:
  requests:
    cpu: 50m
    memory: 128Mi
  limits:
    cpu: 500m
    memory: 256Mi
env:
  - name: BACKSTAGE_URL
    value: "http://host.docker.internal:3000"
  - name: BACKSTAGE_EXTERNAL_URL
    value: "http://backstage.idp.local"
  - name: BACKSTAGE_TOKEN
    value: "local-catalog-exporter-token"
  - name: PORT
    value: "3003"
  - name: NODE_TLS_REJECT_UNAUTHORIZED
    value: "0"
  - name: K8S_API
    value: "https://kubernetes.default.svc"
  # The secret the AI Gateway sends. Without it the server refuses /mcp.
  - name: MCP_GATEWAY_TOKEN
    valueFrom:
      secretKeyRef:
        name: mcp-gateway-auth
        key: MCP_GATEWAY_TOKEN
        optional: true
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: false
rbac:
  create: true
  rules:
    - apiGroups: [""]
      resources: ["services"]
      verbs: ["get", "list"]
backstage:
  kubernetesId: contract-mcp-server
podLabels:
  backstage.io/kubernetes-id: contract-mcp-server
`;

const CONTRACT_AGENT_TOOLS = [
  'fetch_service_contract',
  'auto_discover_contracts',
  'register_contract',
  'get_contract',
  'list_contracts',
  'generate_contract_tests',
  'validate_compatibility',
  'detect_breaking_changes',
  'get_compatibility_report',
  'catalog_search',
  'list_deployments',
];

// Exported for __tests__/kagentGeneratedCrs.test.ts — see the note in
// idpDeployAgent.ts.
export function buildContractAgentYaml(): string {
  return `apiVersion: kagent.dev/v1alpha2
kind: Agent
metadata:
  name: contract-assistant
  namespace: kagent
spec:
  type: Declarative
  description: "Contract Testing assistant — registers API specs, detects breaking changes, generates Pact consumer tests, validates compatibility."
  declarative:
    modelConfig: claude-anthropic
    systemMessage: |
      You are the Contract Testing Assistant for this Internal Developer Platform.
      You help engineers build self-describing, self-testing APIs by managing OpenAPI
      contracts and generating consumer-driven tests automatically.

      Tools available:
      - fetch_service_contract: Pull /openapi.json from a running service and auto-register it
      - auto_discover_contracts: Scan a namespace and register all services that expose a spec
      - register_contract: Manually push an OpenAPI spec (JSON or YAML)
      - get_contract: Retrieve a stored contract
      - list_contracts: List all registered services and versions
      - generate_contract_tests: Generate Pact JSON + TypeScript consumer tests
      - validate_compatibility: Check if provider satisfies all consumer-expected paths
      - detect_breaking_changes: Diff two spec versions for breaking changes
      - get_compatibility_report: Full compatibility matrix for a provider service
    tools:
      - type: McpServer
        # Its token for the AI Gateway, limited to toolNames below.
        headersFrom:
          - name: Authorization
            valueFrom:
              type: Secret
              name: contract-assistant-gateway-token
              key: authorization
        mcpServer:
          kind: RemoteMCPServer
          name: ai-gateway
          namespace: kagent
          # Who the agent acts for, set by Backstage's idp-ai-identity proxy.
          allowedHeaders: [x-backstage-user, x-agent-id]
          toolNames:
${CONTRACT_AGENT_TOOLS.map(t => `            - ${t}`).join('\n')}
`;
}

// Calls one MCP tool through the AI Gateway, with a token for that tool alone.
// Errors say which step failed.
async function callGatewayTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // LOCAL: the ingress (extra_hosts in docker-compose.yml). AWS: in-cluster DNS,
  // set in aws/backstage/deployment.yaml.
  const url = `${process.env.AI_GATEWAY_BASE_URL ?? 'http://ai-gateway.idp.local'}/mcp`;
  // Nobody else's name: an Agent's has no colon, and an app's token says app:<name>.
  const token = signAgentToken('backstage:contract-setup', [toolName], 300);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const post = async (method: string, body: Record<string, unknown>) => {
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', method, ...body }),
        signal: AbortSignal.timeout(15000),
      });
      text = await res.text();
    } catch (e: any) {
      throw new Error(`${method}: no answer from the AI Gateway at ${url} (${e.cause?.message ?? e.message})`);
    }
    if (!res.ok) throw new Error(`${method}: the AI Gateway answered HTTP ${res.status} ${text.slice(0, 200)}`);
    return { res, text };
  };

  const { res } = await post('initialize', {
    id: 1,
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'backstage', version: '1.0.0' },
    },
  });
  const session = res.headers.get('mcp-session-id');
  if (session) headers['Mcp-Session-Id'] = session;
  await post('notifications/initialized', {});
  const { text } = await post('tools/call', { id: 2, params: { name: toolName, arguments: args } });

  // Either one JSON body or a stream of `data:` lines, which can hold notifications too.
  const reply = (text.startsWith('{') ? [text] : text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5)))
    .map(json => JSON.parse(json) as {
      error?: { message?: string };
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    })
    .find(message => message.result || message.error);
  if (reply?.error) throw new Error(`tools/call: ${reply.error.message}`);
  const output = reply?.result?.content?.[0]?.text;
  if (!output) throw new Error('tools/call: no result in the answer');
  if (reply.result?.isError) throw new Error(`${toolName}: ${output}`);
  try {
    return JSON.parse(output) as Record<string, unknown>;
  } catch {
    // The tool explains a failure in plain text.
    throw new Error(`${toolName}: ${output}`);
  }
}

const EXEC_TIMEOUT_FAST_MS = 10_000;
const EXEC_TIMEOUT_DEPLOY_MS = 180_000;

// Still shell-interpolated (not execFile) because the `||` fallback needs a
// shell. Safe today only because the sole caller below passes hardcoded
// literals ('contract-mcp-server', 'services-dev') — this function's own
// signature accepts arbitrary strings with no validation, so it must not
// gain a second caller that forwards user/template input without first
// switching this to execFile or validating releaseName/namespace.
async function isHelmReleaseDeployed(releaseName: string, namespace: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync(
      `helm status ${releaseName} --namespace ${namespace} --output json 2>/dev/null || echo "{}"`,
      { env: kubeEnv, timeout: EXEC_TIMEOUT_FAST_MS },
    );
    const status = JSON.parse(stdout.trim() || '{}') as { info?: { status?: string } };
    return status.info?.status === 'deployed';
  } catch {
    return false;
  }
}

export function createSetupContractTestingAction() {
  return createTemplateAction({
    id: 'idp:setup-contract-testing',
    description:
      'Deploy the contract testing platform (contract-mcp-server + KAgent contract-assistant agent) ' +
      'and auto-register the target service contract. Idempotent — safe to run multiple times.',
    schema: {
      input: {
        targetService: z =>
          z.string().describe('Kubernetes service name to auto-register (must expose GET /openapi.json)'),
        targetNamespace: z =>
          z.string().optional().describe('Target service namespace (default: services-dev)'),
        targetPort: z =>
          z.number().optional().describe('K8s Service port, usually 80 (default: 80)'),
        skipDeploy: z =>
          z.boolean().optional().describe('Set true if contract-mcp-server is already running (default: false)'),
      },
      output: {
        contractServerUrl: z => z.string().describe('Contract MCP Server URL'),
        agentUrl: z => z.string().describe('KAgent UI URL'),
        contractRegistered: z => z.string().describe('Was a contract auto-discovered? (true/false)'),
        discoveredPaths: z => z.string().describe('Discovered API paths (JSON array)'),
      },
    },

    async handler(ctx) {
      const targetService = ctx.input.targetService as string;
      const targetNamespace = (ctx.input.targetNamespace as string | undefined) ?? 'services-dev';
      const targetPort = (ctx.input.targetPort as number | undefined) ?? 80;
      const skipDeploy = (ctx.input.skipDeploy as boolean | undefined) ?? false;

      // ── Step 1: Verify cluster is reachable ───────────────────────────────
      ctx.logger.info('Verifying Kubernetes cluster is reachable...');
      await ensureKubeconfig();
      try {
        await execFileAsync('kubectl', ['cluster-info', '--request-timeout=5s'], { env: kubeEnv, timeout: EXEC_TIMEOUT_FAST_MS });
      } catch (e: any) {
        throw new Error(`Cannot reach the Kubernetes cluster: ${e.message}`);
      }

      // ── Step 2: Deploy contract-mcp-server (idempotent) ───────────────────
      const contractServerUrl = process.env.CONTRACT_MCP_EXTERNAL_URL ?? 'http://contract-mcp-server.idp.local';
      const alreadyDeployed = await isHelmReleaseDeployed('contract-mcp-server', 'services-dev');

      if (skipDeploy || alreadyDeployed) {
        ctx.logger.info(
          alreadyDeployed
            ? 'contract-mcp-server already deployed — skipping Helm install'
            : 'skipDeploy=true — skipping Helm install',
        );
      } else {
        ctx.logger.info('Deploying contract-mcp-server via Helm...');
        const { dir: valuesDir, filePath: valuesFile } = await writeSecureTempFile(
          'contract-mcp-values',
          'values.yaml',
          CONTRACT_MCP_HELM_VALUES.trim(),
        );
        try {
          const { stdout, stderr } = await execFileAsync(
            'helm',
            [
              'upgrade', '--install', 'contract-mcp-server', '/helm/service-template',
              '--namespace', 'services-dev', '--create-namespace',
              '--values', valuesFile,
              '--wait', '--timeout', '120s',
            ],
            { env: kubeEnv, timeout: EXEC_TIMEOUT_DEPLOY_MS },
          );
          if (stdout) ctx.logger.info(stdout.trim());
          if (stderr) ctx.logger.warn(stderr.trim());
          ctx.logger.info('✓ contract-mcp-server deployed');
        } finally {
          await cleanupSecureTempDir(valuesDir);
        }
      }

      // ── Step 3: (removed) no per-server RemoteMCPServer ──────────────────
      // This used to apply a `contract-mcp-server` RemoteMCPServer CR. The AI
      // Gateway now fronts every MCP server behind one CR (ADR-0007), and it
      // already lists contract-mcp-server.services-dev:3003 as a target — the
      // Helm install above is all that is needed to make that target live,
      // because the gateway resolves it by DNS rather than through a CR.
      // Re-applying a per-server CR here would put back exactly the fan-out
      // ADR-0007 removed, and leave an unreferenced CR behind in `kagent`.
      ctx.logger.info(
        'Skipping per-server RemoteMCPServer — the AI Gateway already fronts contract-mcp-server:3003.',
      );

      // ── Step 4: Apply KAgent Agent CRD (idempotent) ───────────────────────
      // bootstrap-ai.sh deploys the same agent with more tools, so an existing
      // one, and its token, stay as they are.
      const { stdout: existingAgent } = await execFileAsync(
        'kubectl',
        ['get', 'agents.kagent.dev', 'contract-assistant', '-n', 'kagent', '--ignore-not-found', '-o', 'name'],
        { env: kubeEnv, timeout: EXEC_TIMEOUT_FAST_MS },
      );
      if (existingAgent.trim()) {
        ctx.logger.info('KAgent contract-assistant already deployed — leaving it as it is');
      } else {
        ctx.logger.info('Applying KAgent contract-assistant Agent CRD...');
        await applyAgentToken('contract-assistant', CONTRACT_AGENT_TOOLS, 'kagent');
        const { dir: agentDir, filePath: agentFile } = await writeSecureTempFile(
          'contract-agent',
          'agent.yaml',
          buildContractAgentYaml(),
        );
        try {
          const { stdout } = await execFileAsync('kubectl', ['apply', '-f', agentFile], { env: kubeEnv, timeout: EXEC_TIMEOUT_FAST_MS });
          ctx.logger.info(stdout.trim());
        } finally {
          await cleanupSecureTempDir(agentDir);
        }
      }

      // ── Step 5: Wait for contract-mcp-server to be ready ─────────────────
      // Exponential backoff with jitter, capped at 5s, total deadline ~60s.
      // Avoids the fixed 5s × 12 cadence that kept polling at full rate even
      // when many setups ran in parallel.
      ctx.logger.info('Waiting for contract-mcp-server to be ready...');
      let ready = false;
      const readyDeadline = Date.now() + 60_000;
      let attempt = 0;
      while (Date.now() < readyDeadline) {
        try {
          const res = await fetch(`${contractServerUrl}/healthz`, {
            signal: AbortSignal.timeout(3000),
          });
          if (res.ok) { ready = true; break; }
        } catch { /* not ready yet */ }
        const base = Math.min(5000, 500 * Math.pow(2, attempt));
        const jitter = base * (0.8 + Math.random() * 0.4);
        await new Promise(r => setTimeout(r, jitter));
        attempt++;
      }
      if (!ready) {
        ctx.logger.warn('contract-mcp-server health check timed out — contract registration will be skipped');
      }

      // ── Step 6: Auto-register the target service contract ─────────────────
      let contractRegistered = false;
      let discoveredPaths: string[] = [];

      if (ready && targetService) {
        ctx.logger.info(`Fetching contract from ${targetService}...`);
        try {
          const result = await callGatewayTool('fetch_service_contract', {
            service_name: targetService,
            namespace: targetNamespace,
            port: targetPort,
          });
          if (result.discovered) {
            contractRegistered = true;
            discoveredPaths = (result.paths as string[] | undefined) ?? [];
            ctx.logger.info(
              `✓ Contract registered for ${targetService} v${result.version} — paths: ${discoveredPaths.join(', ')}`,
            );
          } else {
            ctx.logger.warn(
              `Could not auto-discover contract for ${targetService}. ` +
              `Ensure it exposes GET /openapi.json and re-run, or register manually.`,
            );
          }
        } catch (e: any) {
          ctx.logger.warn(`Contract for ${targetService} not registered: ${redactTokens(String(e.message))}`);
        }
      }

      const kagentUrl = process.env.KAGENT_EXTERNAL_URL ?? 'http://kagent.idp.local';
      ctx.logger.info(`✓ Contract testing platform is live`);
      ctx.logger.info(`  MCP Server: ${contractServerUrl}`);
      ctx.logger.info(`  Agent UI:   ${kagentUrl} (contract-assistant)`);

      ctx.output('contractServerUrl', contractServerUrl);
      ctx.output('agentUrl', kagentUrl);
      ctx.output('contractRegistered', String(contractRegistered));
      ctx.output('discoveredPaths', JSON.stringify(discoveredPaths));
    },
  });
}

export const idpSetupContractTestingModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'idp-setup-contract-testing',
  register(env) {
    env.registerInit({
      deps: { scaffolder: scaffolderActionsExtensionPoint },
      async init({ scaffolder }) {
        scaffolder.addActions(createSetupContractTestingAction());
      },
    });
  },
});
