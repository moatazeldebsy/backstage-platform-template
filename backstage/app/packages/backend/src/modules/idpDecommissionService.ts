/**
 * IDP scaffolder action: idp:decommission-service
 *
 * Decommissions a service by:
 * 1. Validating the caller is in the platform-team group (GitHub org admin guard)
 * 2. Confirming via typed confirmation (can't be undone by accident)
 * 3. Archiving or deleting the GitHub repo
 * 4. Deleting the catalog location that registered it (catalog:register), then
 *    unregistering the entity from the Backstage catalog
 * 5. Listing the service's GitOps files (services/<name>/**) in the platform
 *    repo, so the template can open a PR deleting them. Without that PR the
 *    idp-services ApplicationSet keeps deploying a decommissioned service.
 * 6. Revoking the service's LiteLLM virtual key, if it has one. Template keys
 *    don't expire, so without this a decommissioned service's key stays valid.
 * 7. Deleting the KAgent Agent scaffolded into the same repo. Kubernetes deletes
 *    the Agent's AI Gateway token with it. An app's token is only reported:
 *    Backstage has no right to delete Secrets.
 */
import { createBackendModule, coreServices } from '@backstage/backend-plugin-api';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import {
  DefaultGithubCredentialsProvider,
  ScmIntegrations,
} from '@backstage/integration';
import { CatalogClient } from '@backstage/catalog-client';
import { parseEntityRef } from '@backstage/catalog-model';
import { agentTokenExists, deleteAgentOfRepo, type TokenNamespace } from './agentToken';
import { revokeLitellmKey } from './idpProvisionLitellmKey';

type CatalogLocation = { id: string; type: string; target: string };

const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * The owner/repo a `url:` location reads from, or undefined unless the target
 * is a plain https://github.com URL already in normalised form. The catalog
 * normalises the URL before reading it, so `acme/x/../../evil/y/...` (or its
 * percent-encoded or backslash spellings) reads evil/y: comparing raw path
 * segments would trust the wrong repo.
 */
function githubRepoOfLocation(location: string): string | undefined {
  if (!location.startsWith('url:')) return undefined;
  const target = location.slice('url:'.length);
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  if (
    url.href !== target ||
    // URL leaves %2f encoded, so `..%2f..%2f` survives the href check above,
    // but a reader that decodes the path would still climb out of the repo.
    target.includes('%') ||
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  // Only the shape of a file in a repo: /<owner>/<repo>/(blob|tree)/<ref>/<path>.
  const match = GITHUB_FILE_PATH.exec(url.pathname);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

const GITHUB_FILE_PATH = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(?:blob|tree)\/[^/]+\/.+$/;

// Test suites committed to the platform repo, bind-mounted read-only and
// copied into /test-suites at startup. They are the only file: entities that
// legitimately carry another repo's slug. Other file: locations, such as
// /catalog/scaffolded, are written by the backend from template input and
// prove nothing about a repo.
const TRUSTED_FILE_PREFIX = '/test-suites/';

function isTrustedFileLocation(location: string): boolean {
  if (!location.startsWith('file:')) return false;
  const filePath = location.slice('file:'.length);
  return (
    filePath.startsWith(TRUSTED_FILE_PREFIX) &&
    !filePath.includes('\\') &&
    !filePath.split('/').some(segment => segment === '..' || segment === '.')
  );
}

/**
 * Decides which GitHub repo, if any, a decommission may archive or delete.
 * project-slug is written by whoever controls the entity's catalog-info.yaml,
 * so it is trusted only when it agrees with where the entity came from:
 * - registered from a GitHub URL (catalog:register, GitHub discovery): the
 *   slug must name that same repo;
 * - registered from a test suite committed to the platform repo: trusted;
 * - anything else: refused.
 * Returns undefined for the platform repo, which is never archived or deleted:
 * services and test suites that live inside it carry its slug.
 */
export function resolveRepoToDecommission(
  projectSlug: string,
  managedByLocation: string,
  platformRepo: string | undefined,
): [string, string] | undefined {
  const parts = projectSlug.split('/');
  if (parts.length !== 2 || !GITHUB_OWNER.test(parts[0]) || !GITHUB_REPO.test(parts[1])) {
    throw new Error(`github.com/project-slug ${JSON.stringify(projectSlug)} is not a valid owner/repo.`);
  }
  const slug = parts.join('/').toLowerCase();
  if (platformRepo && slug === platformRepo.toLowerCase()) {
    return undefined;
  }

  if (isTrustedFileLocation(managedByLocation)) {
    return [parts[0], parts[1]];
  }
  const registered = githubRepoOfLocation(managedByLocation);
  if (registered) {
    if (registered.toLowerCase() !== slug) {
      throw new Error(
        `github.com/project-slug ${projectSlug} does not match ${registered}, the repo this entity was registered from. Refusing to touch either repo.`,
      );
    }
    return [parts[0], parts[1]];
  }
  throw new Error(
    `Cannot verify that ${projectSlug} belongs to this entity: it was registered from ${managedByLocation || 'an unknown location'}, not a plain GitHub URL or a test suite in the platform repo.`,
  );
}

/**
 * Deletes the Agent `name` if it was scaffolded into `repo`, and returns what to
 * tell the user about it and about gateway tokens that are left. Never throws:
 * the repo and the catalog entity are already gone.
 */
async function removeAgentAndCheckTokens(
  name: string,
  repo: string | undefined,
  logger: { info(m: string): void; warn(m: string): void },
): Promise<string> {
  const notes: string[] = [];
  const warn = (message: string) => {
    logger.warn(message);
    notes.push(message);
  };

  try {
    const result = await deleteAgentOfRepo(name, repo);
    if (result === 'deleted') {
      notes.push(`Agent '${name}' was deleted from KAgent.`);
      logger.info(notes[0]);
    } else if (result === 'not-ours') {
      warn(
        `KAgent has an agent named '${name}' that isn't recorded as coming from this repo, so it was left alone. ` +
          `If it belongs to this service, ask the platform team to run: kubectl delete agents.kagent.dev ${name} -n kagent`,
      );
    }

    const tokenLeft = async (namespace: TokenNamespace) => {
      let left = await agentTokenExists(name, namespace);
      // Kubernetes deletes an Agent's Secret a moment after the Agent.
      for (let i = 0; namespace === 'kagent' && left && i < 5; i++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        left = await agentTokenExists(name, namespace);
      }
      return left;
    };
    // An Agent that stays still uses its token in kagent.
    const agentStays = result === 'not-ours' || result === 'platform';
    const namespaces: TokenNamespace[] = agentStays ? ['services-dev'] : ['services-dev', 'kagent'];
    for (const namespace of namespaces) {
      if (await tokenLeft(namespace)) {
        warn(
          `An AI Gateway token is still stored, and Backstage may not delete it. Once '${name}' no longer runs, ask the platform team to run: ` +
            `kubectl delete secret ${name}-gateway-token -n ${namespace}`,
        );
      }
    }
  } catch (e: any) {
    warn(`Could not check the cluster for an agent or gateway token named '${name}' (${e.message}). Ask the platform team to look for both.`);
  }
  return notes.join(' ');
}

export function createDecommissionServiceAction(options: {
  integrations: ScmIntegrations;
  discovery: any;
  auth: any;
}) {
  return createTemplateAction({
    id: 'idp:decommission-service',
    description:
      'Decommission a service: archive or delete its GitHub repo and remove it from the catalog.',
    schema: {
      input: {
        entityRef: z =>
          z.string().describe('Backstage entityRef, e.g. component:default/my-service'),
        action: z =>
          z
            .enum(['archive', 'delete'])
            .describe('archive = repo is frozen read-only (reversible); delete = permanent removal'),
        confirmationText: z =>
          z.string().describe('Type the service name exactly to confirm'),
        platformRepo: z =>
          z
            .string()
            .optional()
            .describe('owner/repo of the platform GitOps repo; when set, services/<name>/ files are listed in gitopsFiles'),
      },
      output: {
        summary: z => z.string().describe('Decommission summary message'),
        gitopsFiles: z =>
          z
            .array(z.string())
            .describe('Paths under services/<name>/ in the platform repo, for publish:github:pull-request filesToDelete'),
      },
    },

    async handler(ctx) {
      const entityRef = ctx.input.entityRef as string;
      const action = ctx.input.action as 'archive' | 'delete';
      const confirmationText = ctx.input.confirmationText as string;
      const platformRepo = ctx.input.platformRepo as string | undefined;

      // Parse entityRef into { kind, namespace, name }
      const refParts = entityRef.split(':');
      if (refParts.length !== 2) {
        throw new Error(
          `Invalid entityRef format: ${entityRef}. Expected kind:namespace/name`,
        );
      }
      const kind = refParts[0];
      const nameParts = refParts[1].split('/');
      const namespace = nameParts.length > 1 ? nameParts[0] : 'default';
      const name = nameParts.length > 1 ? nameParts[1] : nameParts[0];

      ctx.logger.info(
        `Decommissioning ${kind}:${namespace}/${name} — action: ${action}`,
      );

      // Step 1: Confirmation check
      if (confirmationText !== name) {
        throw new Error(
          `Confirmation text does not match service name. Expected "${name}", got "${confirmationText}".`,
        );
      }
      ctx.logger.info('Confirmation validated.');

      // Step 2: Admin guard — verify caller is in platform-team group
      const userEntityRef = ctx.user?.ref;
      if (!userEntityRef) {
        throw new Error('Cannot determine current user entity ref.');
      }

      const { token } = await options.auth.getPluginRequestToken({
        onBehalfOf: await options.auth.getOwnServiceCredentials(),
        targetPluginId: 'catalog',
      });

      const catalogUrl = await options.discovery.getBaseUrl('catalog');
      const catalogClient = new CatalogClient({ discoveryApi: options.discovery });

      // Fetch user entity to check group membership. Fails closed: the run
      // continues only once platform-team membership is confirmed, so an
      // unparseable ref, a catalog error or a missing User entity all stop it.
      let userRef;
      try {
        userRef = parseEntityRef(userEntityRef);
      } catch {
        userRef = undefined;
      }
      if (userRef?.kind.toLocaleLowerCase('en-US') !== 'user') {
        throw new Error(`Caller ${userEntityRef} is not a User entity ref; cannot verify platform-team membership.`);
      }

      let userEntity;
      try {
        userEntity = await catalogClient.getEntityByName(
          { kind: 'User', namespace: userRef.namespace, name: userRef.name },
          { token },
        );
      } catch (e: any) {
        throw new Error(`Could not verify platform-team membership: ${e.message}`);
      }
      if (!userEntity) {
        throw new Error(`No User entity for ${userEntityRef} in the catalog; cannot verify platform-team membership.`);
      }

      const memberOf = (userEntity.spec?.memberOf as string[]) || [];
      const isPlatformTeamMember = memberOf.some(
        g => g === 'group:default/platform-team' || g === 'platform-team',
      );
      if (!isPlatformTeamMember) {
        throw new Error(
          'You must be a member of the platform-team group to decommission services. Contact your platform admin.',
        );
      }
      ctx.logger.info(`Admin check passed for ${userEntityRef}.`);

      // Step 3: Look up entity to get uid and GitHub project slug
      let entityUid: string = '';
      let originLocation: string = '';
      let ghOwner: string = '';
      let ghRepo: string = '';
      let litellmKeyId: string = '';
      let projectSlug: string | undefined;
      let managedByLocation: string = '';

      try {
        const entityResp = await fetch(
          `${catalogUrl}/entities/by-name/${kind}/${namespace}/${name}`,
          {
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (!entityResp.ok) {
          throw new Error(`Catalog returned ${entityResp.status}`);
        }
        const entity = (await entityResp.json()) as {
          metadata: { uid: string; annotations?: Record<string, string> };
        };
        entityUid = entity.metadata.uid;
        originLocation =
          entity.metadata.annotations?.['backstage.io/managed-by-origin-location'] ?? '';
        litellmKeyId =
          entity.metadata.annotations?.['backstage.io/litellm-virtual-key-id'] ?? '';

        projectSlug = entity.metadata.annotations?.['github.com/project-slug'];
        managedByLocation =
          entity.metadata.annotations?.['backstage.io/managed-by-location'] ?? '';
      } catch (e: any) {
        throw new Error(
          `Failed to look up entity in catalog: ${e.message}`,
        );
      }

      if (projectSlug) {
        const repo = resolveRepoToDecommission(projectSlug, managedByLocation, platformRepo);
        if (repo) {
          [ghOwner, ghRepo] = repo;
          ctx.logger.info(`Found GitHub repo: ${ghOwner}/${ghRepo}`);
        } else {
          ctx.logger.warn(
            `github.com/project-slug ${projectSlug} is the platform repo, which a service decommission never archives or deletes. Skipping GitHub API call.`,
          );
        }
      } else {
        ctx.logger.warn(
          'Entity has no github.com/project-slug annotation. Skipping GitHub API call.',
        );
      }

      // Step 4: Call GitHub API if repo slug was found
      if (ghOwner && ghRepo) {
        try {
          const httpsUrl = `https://github.com/${ghOwner}/${ghRepo}`;
          const credProvider =
            DefaultGithubCredentialsProvider.fromIntegrations(
              options.integrations,
            );
          const { token: ghToken } = await credProvider.getCredentials({
            url: httpsUrl,
          });

          const ghHeaders = {
            Authorization: `token ${ghToken}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
          };

          if (action === 'archive') {
            ctx.logger.info(`Archiving GitHub repo ${ghOwner}/${ghRepo}...`);
            const archiveResp = await fetch(
              `https://api.github.com/repos/${ghOwner}/${ghRepo}`,
              {
                method: 'PATCH',
                headers: ghHeaders,
                body: JSON.stringify({ archived: true }),
              },
            );
            if (!archiveResp.ok) {
              const body = await archiveResp.text();
              if (archiveResp.status === 403) {
                throw new Error(
                  `GitHub returned 403. Ensure GITHUB_TOKEN has 'repo' scope. Response: ${body}`,
                );
              }
              throw new Error(
                `Failed to archive repo (${archiveResp.status}): ${body}`,
              );
            }
            ctx.logger.info(`Successfully archived ${ghOwner}/${ghRepo}`);

            // Remove IDP catalog topics so the GitHub org provider stops re-discovering
            // this repo on fresh cluster installs. Fetch current topics and strip idp/idp-*.
            try {
              const topicsResp = await fetch(
                `https://api.github.com/repos/${ghOwner}/${ghRepo}/topics`,
                { headers: ghHeaders },
              );
              if (topicsResp.ok) {
                const { names: currentTopics } = (await topicsResp.json()) as { names: string[] };
                const remainingTopics = currentTopics.filter(
                  t => t !== 'idp' && !t.startsWith('idp-'),
                );
                await fetch(
                  `https://api.github.com/repos/${ghOwner}/${ghRepo}/topics`,
                  {
                    method: 'PUT',
                    headers: ghHeaders,
                    body: JSON.stringify({ names: remainingTopics }),
                  },
                );
                ctx.logger.info(`Removed IDP catalog topics from ${ghOwner}/${ghRepo}`);
              }
            } catch (e: any) {
              ctx.logger.warn(`Could not remove IDP topics from repo: ${e.message}`);
            }
          } else if (action === 'delete') {
            ctx.logger.info(
              `Deleting GitHub repo ${ghOwner}/${ghRepo}... (PERMANENT)`,
            );
            const deleteResp = await fetch(
              `https://api.github.com/repos/${ghOwner}/${ghRepo}`,
              {
                method: 'DELETE',
                headers: ghHeaders,
              },
            );
            if (!deleteResp.ok) {
              const body = await deleteResp.text();
              if (deleteResp.status === 403) {
                throw new Error(
                  `GitHub returned 403. Ensure GITHUB_TOKEN has 'delete_repo' scope. Response: ${body}`,
                );
              }
              throw new Error(
                `Failed to delete repo (${deleteResp.status}): ${body}`,
              );
            }
            ctx.logger.info(`Successfully deleted ${ghOwner}/${ghRepo}`);
          }
        } catch (e: any) {
          throw new Error(`GitHub API error: ${e.message}`);
        }
      }

      // Step 5a: Delete the location that registered the entity. Deleting only
      // the entity is undone on the next refresh while its location still
      // exists — and an archived repo still serves catalog-info.yaml, so an
      // archive-mode decommission used to reappear in the catalog minutes
      // later. Only user-registered locations (the scaffolder's
      // catalog:register step) are listed by /locations; entities from the
      // GitHub discovery provider have no match here and are dropped by the
      // provider's orphanStrategy once their idp topics are gone (Step 4).
      if (originLocation) {
        const authHeader = { Authorization: `Bearer ${token}` };
        const locationsResp = await fetch(`${catalogUrl}/locations`, {
          headers: authHeader,
        });
        if (!locationsResp.ok) {
          throw new Error(
            `Failed to list catalog locations (${locationsResp.status}); ${entityRef} would reappear on the next refresh`,
          );
        }
        const locations = (
          (await locationsResp.json()) as Array<{ data?: CatalogLocation } & Partial<CatalogLocation>>
        ).map(l => (l.data ?? l) as CatalogLocation);
        const match = locations.find(l => `${l.type}:${l.target}` === originLocation);
        if (match) {
          const deleteResp = await fetch(
            `${catalogUrl}/locations/${match.id}`,
            { method: 'DELETE', headers: authHeader },
          );
          if (!deleteResp.ok && deleteResp.status !== 404) {
            const body = await deleteResp.text();
            throw new Error(
              `Failed to delete catalog location ${originLocation} (${deleteResp.status}): ${body}`,
            );
          }
          ctx.logger.info(`Deleted catalog location ${originLocation}`);
        } else {
          ctx.logger.info(
            `No registered location for ${originLocation} — entity comes from an entity provider`,
          );
        }
      }

      // Step 5b: Unregister entity from catalog
      try {
        const unregisterResp = await fetch(
          `${catalogUrl}/entities/by-uid/${entityUid}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (!unregisterResp.ok && unregisterResp.status !== 404) {
          const body = await unregisterResp.text();
          throw new Error(
            `Failed to unregister entity (${unregisterResp.status}): ${body}`,
          );
        }
        ctx.logger.info(
          `Successfully unregistered ${kind}:${namespace}/${name} from catalog`,
        );
      } catch (e: any) {
        throw new Error(
          `Failed to unregister entity from catalog: ${e.message}`,
        );
      }

      // Step 6: List services/<name>/** in the platform repo. Best-effort: the
      // repo and catalog work above is already done, so a failure here only
      // means the follow-up PR has nothing to delete — warn, don't throw.
      let gitopsFiles: string[] = [];
      if (platformRepo) {
        try {
          const { token: ghToken } = await DefaultGithubCredentialsProvider.fromIntegrations(
            options.integrations,
          ).getCredentials({ url: `https://github.com/${platformRepo}` });
          const treeResp = await fetch(
            `https://api.github.com/repos/${platformRepo}/git/trees/HEAD?recursive=1`,
            {
              headers: {
                Authorization: `token ${ghToken}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
              },
            },
          );
          if (!treeResp.ok) {
            throw new Error(`GitHub returned ${treeResp.status}`);
          }
          const { tree } = (await treeResp.json()) as {
            tree: Array<{ path: string; type: string }>;
          };
          const prefix = `services/${name}/`;
          gitopsFiles = tree
            .filter(e => e.type === 'blob' && e.path.startsWith(prefix))
            .map(e => e.path);
          ctx.logger.info(
            `Found ${gitopsFiles.length} GitOps file(s) under ${prefix} in ${platformRepo}`,
          );
        } catch (e: any) {
          ctx.logger.warn(
            `Could not list services/${name}/ in ${platformRepo}: ${e.message}. Remove it manually or ArgoCD keeps deploying the service.`,
          );
        }
      }
      ctx.output('gitopsFiles', gitopsFiles);

      // Step 7: Revoke the LiteLLM virtual key. Best-effort like step 6: the
      // service is already gone from GitHub and the catalog, so a failure is
      // reported with what to do rather than failing the run.
      //
      // Key aliases, Agents and token Secrets go by bare names, so only the
      // entity the templates create, component:default/<name>, may claim them:
      // an entity of another kind or namespace with the same name could
      // otherwise take a real service's.
      const ownsName = kind.toLowerCase() === 'component' && namespace === 'default';
      if (litellmKeyId) {
        // name is the service's key_alias (idp:provision-litellm-key uses the
        // template's name parameter for both).
        const problem = ownsName
          ? await revokeLitellmKey(litellmKeyId, name)
          : `only component:default/<name> entities have template-minted keys, and this is ${kind}:${namespace}/${name}`;
        if (problem) {
          ctx.logger.warn(
            `Could not revoke LiteLLM key ${litellmKeyId} (${problem}). Delete it in the LiteLLM UI, or it stays valid up to its monthly budget.`,
          );
        } else {
          ctx.logger.info(`Revoked LiteLLM key ${litellmKeyId}`);
        }
      }

      // Step 8: Remove the KAgent Agent and look for leftover gateway tokens.
      // ghOwner/ghRepo is the repo this entity was verified to come from.
      const agentInfo = ownsName
        ? await removeAgentAndCheckTokens(name, ghOwner && `${ghOwner}/${ghRepo}`, ctx.logger)
        : '';

      // Return summary
      const repoInfo = ghOwner && ghRepo ? `${ghOwner}/${ghRepo}` : '(no GitHub repo)';
      const actionVerb = action === 'archive' ? 'archived' : 'deleted';
      const gitopsInfo = gitopsFiles.length
        ? ` A PR removing services/${name}/ from the platform repo follows; ArgoCD prunes the service once it merges.`
        : '';
      ctx.output('summary', `Repository ${repoInfo} has been ${actionVerb} and entity ${entityRef} removed from the catalog.${gitopsInfo}${agentInfo && ` ${agentInfo}`}`);
    },
  });
}

export const idpDecommissionServiceModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'idp-decommission-service',
  register(env) {
    env.registerInit({
      deps: {
        scaffolder: scaffolderActionsExtensionPoint,
        config: coreServices.rootConfig,
        discovery: coreServices.discovery,
        auth: coreServices.auth,
      },
      async init({ scaffolder, config, discovery, auth }) {
        const integrations = ScmIntegrations.fromConfig(config);
        scaffolder.addActions(
          createDecommissionServiceAction({ integrations, discovery, auth }),
        );
      },
    });
  },
});
