/**
 * IDP scaffolder action: idp:quality-evidence-ref
 *
 * Resolves the platform repo's quality-evidence composite action to a commit
 * SHA, so a scaffolded service's publish job runs a fixed version of it rather
 * than whatever is on the platform repo's main at the time. That job has
 * `id-token: write` (keyless signing, AWS role assumption), so a mutable ref
 * would hand every service's credentials to the next change on main.
 *
 * Resolved here rather than committed in the skeletons because a repo created
 * with "Use this template" has none of this repo's history: a SHA written into
 * the skeleton would not exist there. Asking the platform repo itself is right
 * for forks and template copies alike.
 *
 * The SHA is the latest commit on the default branch that touched
 * .github/actions/quality-evidence/. The action reads only files in its own
 * directory, so that commit pins exactly the code that runs.
 */
import { createBackendModule, coreServices } from '@backstage/backend-plugin-api';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import { ScmIntegrations } from '@backstage/integration';
import { getGithubApiHeaders } from './githubRepoHelpers';

const ACTION_PATH = '.github/actions/quality-evidence';
const OWNER_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export function createQualityEvidenceRefAction(options: { integrations: ScmIntegrations }) {
  return createTemplateAction({
    id: 'idp:quality-evidence-ref',
    description:
      "Pin the platform repo's quality-evidence action to the commit SHA that last changed it, for a scaffolded service's publish job.",
    schema: {
      input: {
        platformRepo: z =>
          z.string().describe('The platform repo as owner/repo, e.g. acme/backstage-platform-template'),
      },
      output: {
        sha: z => z.string().describe('Commit SHA the action is pinned to'),
        uses: z =>
          z.string().describe('Value for a workflow step `uses:` — owner/repo/.github/actions/quality-evidence@<sha>'),
      },
    },

    async handler(ctx) {
      const platformRepo = ctx.input.platformRepo as string;
      if (!OWNER_REPO.test(platformRepo) || platformRepo.split('/').includes('..')) {
        throw new Error(`platformRepo must be owner/repo, got "${platformRepo}"`);
      }
      const [owner, repo] = platformRepo.split('/');

      const headers = await getGithubApiHeaders(options.integrations, owner, repo);
      const url = `https://api.github.com/repos/${owner}/${repo}/commits?path=${encodeURIComponent(ACTION_PATH)}&per_page=1`;
      const resp = await fetch(url, { headers });
      if (!resp.ok) {
        throw new Error(
          `Could not resolve ${ACTION_PATH} in ${platformRepo}: GitHub returned ${resp.status} ${await resp.text()}`,
        );
      }

      const commits = (await resp.json()) as Array<{ sha?: string }>;
      if (!Array.isArray(commits) || commits.length === 0) {
        throw new Error(
          `No commit in ${platformRepo} touches ${ACTION_PATH} on its default branch. Merge the quality-evidence action there before scaffolding services.`,
        );
      }
      const sha = commits[0].sha ?? '';
      if (!COMMIT_SHA.test(sha)) {
        throw new Error(`GitHub returned "${sha}" for ${platformRepo}, which is not a commit SHA`);
      }

      ctx.output('sha', sha);
      ctx.output('uses', `${platformRepo}/${ACTION_PATH}@${sha}`);
      ctx.logger.info(`Pinned ${platformRepo}/${ACTION_PATH} to ${sha}`);
    },
  });
}

export const idpQualityEvidenceRefModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'idp-quality-evidence-ref',
  register(env) {
    env.registerInit({
      deps: {
        scaffolder: scaffolderActionsExtensionPoint,
        config: coreServices.rootConfig,
      },
      async init({ scaffolder, config }) {
        scaffolder.addActions(
          createQualityEvidenceRefAction({ integrations: ScmIntegrations.fromConfig(config) }),
        );
      },
    });
  },
});
