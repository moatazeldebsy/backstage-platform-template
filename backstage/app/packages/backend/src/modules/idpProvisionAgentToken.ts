import { createBackendModule } from '@backstage/backend-plugin-api';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';

import { applyAgentToken } from './agentToken';

// The tools an app may have, all read-only. The action checks the list itself,
// because any signed-in user can register a template that calls it.
export const APP_TOOLS = [
  'catalog_search',
  'get_service_metrics',
  'list_deployments',
  'list_apps',
  'get_app_health',
];

// An app's own token for the AI Gateway's MCP tools. KAgent Agents get theirs
// from idp:deploy-agent.
export function createProvisionAgentTokenAction() {
  return createTemplateAction({
    id: 'idp:provision-agent-token',
    description:
      'Sign an AI Gateway token that lets a new app use the given read-only MCP tools, and store it as the Secret <serviceName>-gateway-token in services-dev.',
    schema: {
      input: {
        serviceName: z => z.string().describe('Name of the app. The gateway and the audit log know it as app:<serviceName>'),
        tools: z => z.array(z.string()).describe(`MCP tools the app may see and call, out of: ${APP_TOOLS.join(', ')}`),
      },
      output: {
        secretStorageLocation: z => z.string().describe('Where the token was stored, for operator visibility'),
      },
    },

    async handler(ctx) {
      const { serviceName, tools } = ctx.input;
      const refused = tools.filter(t => !APP_TOOLS.includes(t));
      if (refused.length) {
        throw new Error(`Apps can't have these tools: ${refused.join(', ')}. Allowed: ${APP_TOOLS.join(', ')}.`);
      }
      await applyAgentToken(serviceName, tools, 'services-dev');
      const location = `services-dev/${serviceName}-gateway-token`;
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
