import { createBackendModule, coreServices } from '@backstage/backend-plugin-api';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import { execFile } from 'child_process';
import { promisify } from 'util';

import { clearAgentPermissions } from './agentPermissions';
import { applyAgentToken, assertAgentNameFree, assertNoAgentToken, SOURCE_REPO_ANNOTATION } from './agentToken';
import { resolveApprovalServiceUrl } from './idpApprovalDecision';
import { ensureKubeconfig, kubeEnv } from './kubeconfig';
import { writeSecureTempFile, cleanupSecureTempDir } from './secureTempFile';

const execFileAsync = promisify(execFile);

interface AgentTools {
  enableCatalogSearch: boolean;
  enableMetrics: boolean;
  enableScaffolding: boolean;
}

function agentToolNames(opts: AgentTools): string[] {
  const toolNames: string[] = [];
  if (opts.enableCatalogSearch) toolNames.push('catalog_search');
  if (opts.enableMetrics) toolNames.push('get_service_metrics');
  if (opts.enableScaffolding) toolNames.push('scaffold_service', 'list_deployments');
  return toolNames;
}

// Exported for __tests__/kagentGeneratedCrs.test.ts, which checks the CRs this
// builds against what kubernetes/kagent/ actually defines. The two drifted once
// already (ADR-0007 consolidated eight RemoteMCPServers into one and this kept
// naming a deleted server), and nothing caught it.
export function buildAgentYaml(
  opts: { name: string; description: string; modelConfig: string; repo?: string } & AgentTools,
): string {
  const { name, modelConfig } = opts;
  // On one line: a line break could add YAML of its own, such as another
  // agent's token Secret. \u0085 is a line break in YAML but not in \s.
  const description = opts.description.replace(/[\s\u0085]+/g, ' ');
  const toolNames = agentToolNames(opts);

  // `ai-gateway`, not `idp-mcp-server`. The eight per-server RemoteMCPServer CRs
  // were consolidated into the single AI Gateway one (ADR-0007); referencing a
  // name that no longer exists leaves the generated Agent stuck at
  // `Accepted: False` with no obvious cause. Tool names are unchanged because
  // the gateway federates with prefixMode: never.
  const toolsBlock = toolNames.length
    ? `    tools:
      - type: McpServer
        # Its token for the AI Gateway, limited to toolNames below.
        headersFrom:
          - name: Authorization
            valueFrom:
              type: Secret
              name: ${name}-gateway-token
              key: authorization
        mcpServer:
          kind: RemoteMCPServer
          name: ai-gateway
          namespace: kagent
          # Who the agent acts for, set by Backstage's idp-ai-identity proxy.
          allowedHeaders: [x-backstage-user, x-agent-id]
          toolNames:
${toolNames.map(t => `            - ${t}`).join('\n')}`
    : `    tools: []`;

  return `apiVersion: kagent.dev/v1alpha2
kind: Agent
metadata:
  name: ${name}
  namespace: kagent
  labels:
    backstage.io/kubernetes-id: ${name}${opts.repo ? `
  annotations:
    ${SOURCE_REPO_ANNOTATION}: "${opts.repo}"` : ''}
spec:
  type: Declarative
  description: "${description.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"
  declarative:
    modelConfig: ${modelConfig}
    systemMessage: |
      You are ${name}, an AI agent running on the Internal Developer Platform.
      ${description}

      You help engineers by providing accurate, concise answers.
      Always cite which tool you used to retrieve information.
${toolsBlock}
`;
}

// Maps the scaffolder's provider + model choice onto a KAgent ModelConfig name.
// Keep in step with the skeleton's kubernetes/agent.yaml, which renders the same
// field for the repo's own GitOps copy.
function resolveModelConfig(modelProvider: string, model: string): string {
  if (modelProvider === 'openai') return 'openai-prod';
  // ADR-0008: Bedrock only offers one model in this platform's LiteLLM
  // model_list (claude-sonnet-bedrock), so — same shape as the openai branch
  // above — the provider choice alone decides the ModelConfig; the `model`
  // dropdown's value is not consulted for Bedrock. Requires --litellm to have
  // been deployed (kubernetes/kagent/modelconfig-bedrock.yaml is applied
  // conditionally in bootstrap-ai.sh); without it this ModelConfig doesn't
  // exist and the Agent is rejected the same way an unknown name always is.
  if (modelProvider === 'bedrock') return 'claude-sonnet-bedrock';
  if (model.includes('opus')) return 'claude-opus';
  if (model.includes('sonnet')) return 'claude-sonnet';
  return 'claude-haiku';
}

// The checks idp:deploy-agent makes, for a template to run before it publishes.
export function createCheckAgentNameAction(approvalServiceUrl?: string) {
  return createTemplateAction({
    id: 'idp:check-agent-name',
    description:
      'Fail if the name of a new KAgent Agent is reserved or taken, or has a gateway token left over. Clears what an earlier agent of that name was allowed.',
    schema: {
      input: {
        name: z => z.string().describe('Agent name'),
      },
    },

    async handler(ctx) {
      await assertAgentNameFree(ctx.input.name);
      await assertNoAgentToken(ctx.input.name);
      await clearAgentPermissions(ctx.input.name, approvalServiceUrl);
    },
  });
}

export function createDeployAgentAction(approvalServiceUrl?: string) {
  return createTemplateAction({
    id: 'idp:deploy-agent',
    description: 'Apply a KAgent Agent CRD to the local Kind cluster so the agent is immediately visible in the KAgent UI.',
    schema: {
      input: {
        name: z => z.string().describe('Agent name'),
        description: z => z.string().describe('Agent description'),
        repo: z => z.string().optional().describe('owner/repo of the agent. idp:decommission-service deletes the agent only for this repo'),
        model: z => z.string().optional().describe('LLM model id — selects the ModelConfig'),
        modelProvider: z => z.string().optional().describe('Model provider (default: anthropic)'),
        enableCatalogSearch: z => z.boolean().optional().describe('Enable catalog search tool (default: true)'),
        enableMetrics: z => z.boolean().optional().describe('Enable metrics tool (default: true)'),
        enableScaffolding: z => z.boolean().optional().describe('Enable scaffolding tool (default: false)'),
      },
      output: {
        agentUrl: z => z.string().describe('KAgent UI URL'),
      },
    },

    async handler(ctx) {
      const name = ctx.input.name as string;
      const description = ctx.input.description as string;
      const repo = ctx.input.repo as string | undefined;
      if (repo !== undefined && !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
        throw new Error(`repo must be owner/repo, not ${JSON.stringify(repo)}.`);
      }
      const modelProvider = (ctx.input.modelProvider as string | undefined) ?? 'anthropic';
      const enableCatalogSearch = (ctx.input.enableCatalogSearch as boolean | undefined) ?? true;
      const enableMetrics = (ctx.input.enableMetrics as boolean | undefined) ?? true;
      const enableScaffolding = (ctx.input.enableScaffolding as boolean | undefined) ?? false;

      // Must name a ModelConfig that exists in the kagent namespace, or KAgent
      // rejects the Agent with "ModelConfig.kagent.dev ... not found" — the CR
      // applies cleanly and only then fails to reconcile, so the scaffold task
      // reports success. Names come from kubernetes/kagent/modelconfig*.yaml.
      //
      // The form's `model` choice was previously discarded here: every agent
      // got claude-anthropic (Haiku) whichever model the user picked. Keep this
      // mapping in step with the skeleton's kubernetes/agent.yaml, which
      // renders the same field for the repo's own GitOps copy.
      const model = (ctx.input.model as string | undefined) ?? '';
      const modelConfig = resolveModelConfig(modelProvider, model);

      ctx.logger.info(`Deploying Agent '${name}' to kagent namespace (modelConfig: ${modelConfig})...`);

      // In-cluster (EKS) there is no kubeconfig on disk — write one from the
      // K8S_* env vars first. No-ops when Backstage runs on the host against
      // Kind and the developer's own kubeconfig already applies.
      await ensureKubeconfig();

      // Verify cluster is reachable
      try {
        await execFileAsync('kubectl', ['cluster-info', '--request-timeout=5s'], { env: kubeEnv, timeout: 10_000 });
      } catch (e: any) {
        throw new Error(`Cannot reach the cluster: ${e.message}`);
      }

      // The agent's token carries its name, so the name must be nobody else's.
      await assertAgentNameFree(name);
      // idp:check-agent-name does this too, but a template can leave that out.
      await clearAgentPermissions(name, approvalServiceUrl);

      const kubectlWithYaml = async (args: string[], yaml: string, output: string[] = []) => {
        const { dir, filePath } = await writeSecureTempFile('agent', `${name}.yaml`, yaml);
        try {
          const { stdout, stderr } = await execFileAsync('kubectl', [...args, '-f', filePath, ...output], { env: kubeEnv, timeout: 30_000 });
          if (stderr) ctx.logger.warn(stderr.trim());
          return stdout.trim();
        } finally {
          await cleanupSecureTempDir(dir);
        }
      };

      // Without tools at first. The token's Secret belongs to the Agent, so the
      // Agent has to exist before it, and KAgent rejects an Agent whose Secret is
      // missing and looks again only when the spec changes.
      // create, not apply: it fails if the agent has appeared since the check.
      // --save-config lets the apply below, and the team's own, remove fields.
      const agent = { name, description, modelConfig, repo };
      const uid = await kubectlWithYaml(
        ['create', '--save-config'],
        buildAgentYaml({ ...agent, enableCatalogSearch: false, enableMetrics: false, enableScaffolding: false }),
        ['-o', 'jsonpath={.metadata.uid}'],
      );

      const tools = { enableCatalogSearch, enableMetrics, enableScaffolding };
      const toolNames = agentToolNames(tools);
      if (toolNames.length) {
        try {
          await applyAgentToken(name, toolNames, 'kagent', uid);
          ctx.logger.info(`Issued an AI Gateway token for: ${toolNames.join(', ')}`);
          await kubectlWithYaml(['apply'], buildAgentYaml({ ...agent, ...tools }));
        } catch (e: any) {
          // Its token goes with it, so the same name can be used again.
          await execFileAsync(
            'kubectl',
            ['delete', 'agents.kagent.dev', name, '-n', 'kagent', '--ignore-not-found', '--wait=false'],
            { env: kubeEnv, timeout: 30_000 },
          ).catch(err => ctx.logger.warn(`Could not remove the unfinished agent '${name}': ${err.message}`));
          throw e;
        }
      }

      const kagentUrl = process.env.KAGENT_EXTERNAL_URL ?? 'http://kagent.idp.local';
      ctx.logger.info(`✓ Agent '${name}' is live — open ${kagentUrl} to chat with it`);
      ctx.output('agentUrl', kagentUrl);
    },
  });
}

export const idpDeployAgentModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'idp-deploy-agent',
  register(env) {
    env.registerInit({
      deps: { scaffolder: scaffolderActionsExtensionPoint, config: coreServices.rootConfig },
      async init({ scaffolder, config }) {
        const approvalServiceUrl = resolveApprovalServiceUrl(config.getOptional('proxy.endpoints'));
        scaffolder.addActions(
          createCheckAgentNameAction(approvalServiceUrl),
          createDeployAgentAction(approvalServiceUrl),
        );
      },
    });
  },
});
