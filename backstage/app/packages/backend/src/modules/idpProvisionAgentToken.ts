import { createBackendModule } from '@backstage/backend-plugin-api';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';

import { applyAgentToken, assertAgentNameFree, signAgentToken } from './agentToken';
import { provisionAwsSecret } from './idpProvisionSecret';

// An app's own token for the AI Gateway's MCP tools. KAgent Agents get theirs
// from idp:deploy-agent.
export function createProvisionAgentTokenAction() {
  return createTemplateAction({
    id: 'idp:provision-agent-token',
    description:
      'Sign an AI Gateway token that lets an app use the given MCP tools, and store it as the Secret <serviceName>-gateway-token (Secrets Manager on AWS).',
    schema: {
      input: {
        serviceName: z => z.string().describe('Name of the app, which the gateway and the audit log know it by'),
        tools: z => z.array(z.string()).describe('MCP tools the app may see and call'),
        awsRegion: z => z.string().optional().describe('AWS region for Secrets Manager (default: us-east-1)'),
      },
      output: {
        secretStorageLocation: z => z.string().describe('Where the token was stored, for operator visibility'),
      },
    },

    async handler(ctx) {
      const { serviceName, tools, awsRegion = 'us-east-1' } = ctx.input;
      await assertAgentNameFree(serviceName);

      // Same local/AWS split as idp:provision-litellm-key. On AWS the template's
      // ExternalSecret syncs the value into services-dev.
      let location: string;
      if (process.env.NODE_ENV === 'production') {
        const { secretArn } = await provisionAwsSecret({
          secretPath: `idp-mvp/services/${serviceName}/MCP_GATEWAY_AUTHORIZATION`,
          secretValue: `Bearer ${signAgentToken(serviceName, tools)}`,
          awsRegion,
          description: `AI Gateway token for service: ${serviceName}`,
          tags: [
            { Key: 'managed-by', Value: 'idp-backstage' },
            { Key: 'service', Value: serviceName },
          ],
        });
        location = secretArn;
      } else {
        await applyAgentToken(serviceName, tools, 'services-dev');
        location = `local-secret:services-dev/${serviceName}-gateway-token`;
      }
      ctx.logger.info(`✓ AI Gateway token for ${serviceName} (${tools.join(', ')}) stored: ${location}`);
      ctx.output('secretStorageLocation', location);
    },
  });
}

export const idpProvisionAgentTokenModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'idp-provision-agent-token',
  register(env) {
    env.registerInit({
      deps: { scaffolder: scaffolderActionsExtensionPoint },
      async init({ scaffolder }) {
        scaffolder.addActions(createProvisionAgentTokenAction());
      },
    });
  },
});
