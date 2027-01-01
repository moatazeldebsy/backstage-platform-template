import { createBackendModule } from '@backstage/backend-plugin-api';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import * as path from 'path';
import { makeValidator } from '@backstage/catalog-model';

import { assertInput, DNS_LABEL, IMAGE_TAG } from './inputChecks';

const execFileAsync = promisify(execFile);

// Exec timeouts (ms). Surfaces a clear error instead of hanging the scaffolder
// step forever when helm / kubectl / docker can't reach their endpoints.
const EXEC_TIMEOUT_FAST_MS = 10_000;   // quick version/status checks
const EXEC_TIMEOUT_DEPLOY_MS = 120_000; // helm upgrade --install can take a while on cold image pulls
const REGISTRY_TIMEOUT_MS = 30_000;    // each local-registry API call in idp:seed-image

// Always pass KUBECONFIG explicitly so child processes use the rewritten
// kubeconfig (host.docker.internal + insecure-skip-tls-verify) written at
// container startup by the docker-compose command.
const kubeEnv = {
  ...process.env,
  KUBECONFIG: process.env.KUBECONFIG ?? '/tmp/kubeconfig',
};

export function createDeployLocalAction() {
  return createTemplateAction({
    id: 'idp:deploy-local',
    description:
      'Deploy a scaffolded service to the local Kind cluster via Helm.',
    schema: {
      input: {
        serviceName: z =>
          z.string().describe('Name of the service to deploy (must match the Helm release name)'),
        namespace: z => z.string().optional().describe('Kubernetes namespace (default: services)'),
        imageTag: z => z.string().optional().describe('Image tag (default: latest)'),
        helmChartPath: z =>
          z.string().optional().describe('Absolute path to the helm chart inside the container (default: /helm/service-template)'),
        registry: z => z.string().optional().describe('Local registry (default: localhost:5003)'),
      },
      output: {
        serviceUrl: z => z.string().describe('Service URL'),
        releaseStatus: z => z.string().describe('Helm Release Status'),
      },
    },
    async handler(ctx) {
      const {
        serviceName,
        namespace = 'services',
        imageTag = 'latest',
        helmChartPath = '/helm/service-template',
        registry = 'localhost:5003',
      } = ctx.input;

      assertInput('serviceName', serviceName, DNS_LABEL);
      assertInput('namespace', namespace, DNS_LABEL);
      assertInput('imageTag', imageTag, IMAGE_TAG);
      // No comma: helm --set would read what follows as another value.
      assertInput('registry', registry, /^[a-z0-9][a-z0-9.-]*(:[0-9]+)?(\/[a-z0-9][a-z0-9._-]*)*$/);
      // Only the charts mounted into the container. helm also takes URLs.
      assertInput('helmChartPath', helmChartPath, /^\/helm\/[a-z0-9-]+$/);

      ctx.logger.info(
        `Deploying ${serviceName}:${imageTag} to Kind (namespace: ${namespace})`,
      );

      // Verify helm is available
      try {
        const { stdout } = await execFileAsync('helm', ['version', '--short'], { env: kubeEnv, timeout: EXEC_TIMEOUT_FAST_MS });
        ctx.logger.info(`helm: ${stdout.trim()}`);
      } catch (e: any) {
        throw new Error(
          `helm is not available in the Backstage container: ${e.message}. ` +
            'Ensure the backend Dockerfile installs helm.',
        );
      }

      // Verify kubeconfig / cluster is reachable
      try {
        const { stdout } = await execFileAsync(
          'kubectl',
          ['cluster-info', '--request-timeout=5s'],
          { env: kubeEnv, timeout: EXEC_TIMEOUT_FAST_MS },
        );
        ctx.logger.info(`Cluster: ${stdout.split('\n')[0]}`);
      } catch (e: any) {
        throw new Error(
          `Cannot reach the Kind cluster (KUBECONFIG=${kubeEnv.KUBECONFIG}): ${e.message}. ` +
            'Ensure the kubeconfig is mounted and the Kind cluster is running.',
        );
      }

      const imageRef = `${registry}/${serviceName}`;

      ctx.logger.info(
        `Running: helm upgrade --install ${serviceName} ${helmChartPath} ` +
          `--namespace ${namespace} --set image.repository=${imageRef} --set image.tag=${imageTag}`,
      );

      const { stdout: helmOut, stderr: helmErr } = await execFileAsync(
        'helm',
        [
          'upgrade', '--install', serviceName, helmChartPath,
          '--namespace', namespace,
          '--create-namespace',
          '--set', `image.repository=${imageRef}`,
          '--set', `image.tag=${imageTag}`,
          '--set', 'replicaCount=1',
          '--set', 'ingress.enabled=true',
          '--set', 'ingress.className=nginx',
          '--set', `ingress.hosts[0].host=${serviceName}.idp.local`,
          '--set', 'ingress.hosts[0].paths[0].path=/',
          '--set', 'ingress.hosts[0].paths[0].pathType=Prefix',
          '--set', 'resources.requests.cpu=50m',
          '--set', 'resources.requests.memory=32Mi',
          '--set', 'resources.limits.cpu=200m',
          '--set', 'resources.limits.memory=128Mi',
        ],
        { env: kubeEnv, timeout: EXEC_TIMEOUT_DEPLOY_MS },
      );

      if (helmOut) ctx.logger.info(helmOut);
      if (helmErr) ctx.logger.warn(helmErr);

      // Show pod status (informational — not a blocking check)
      try {
        const { stdout: pods } = await execFileAsync(
          'kubectl',
          ['get', 'pods', '-n', namespace, '-l', `app.kubernetes.io/instance=${serviceName}`, '--no-headers'],
          { env: kubeEnv, timeout: EXEC_TIMEOUT_FAST_MS },
        );
        ctx.logger.info(`Pod status:\n${pods || '(no pods yet — image may still be pulling)'}`);
      } catch {
        ctx.logger.warn('Could not fetch pod status — check kubectl manually.');
      }

      const serviceUrl = `http://${serviceName}.idp.local`;
      ctx.logger.info(`✓ ${serviceName} is live at ${serviceUrl}`);

      ctx.output('serviceUrl', serviceUrl);
      ctx.output('releaseStatus', 'deployed');
    },
  });
}

// The tag every template's helm-values-local.yaml deploys.
const SEED_TAG = 'local';

const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

// Copies an image between repositories of one registry with the OCI
// distribution API: cross-repo blob mounts, then the manifests byte for byte.
// The Backstage container cannot use the Docker CLI for this, because the
// socket it mounts is root-owned on Docker Desktop and it runs as `node`.
class RegistryClient {
  constructor(private readonly base: string) {}

  async hasManifest(repo: string, ref: string): Promise<boolean> {
    const res = await fetch(`${this.base}/v2/${repo}/manifests/${ref}`, {
      method: 'HEAD',
      headers: { Accept: MANIFEST_TYPES },
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    });
    return res.status === 200;
  }

  async copyImage(srcRepo: string, srcRef: string, dstRepo: string, dstTag: string): Promise<void> {
    const top = await this.getManifest(srcRepo, srcRef);
    const doc = JSON.parse(top.body);
    if (Array.isArray(doc.manifests)) {
      // An index: copy each child by digest before the index that points at it.
      for (const child of doc.manifests as Array<{ digest: string }>) {
        const m = await this.getManifest(srcRepo, child.digest);
        await this.mountBlobs(srcRepo, dstRepo, JSON.parse(m.body));
        await this.putManifest(dstRepo, child.digest, m);
      }
    } else {
      await this.mountBlobs(srcRepo, dstRepo, doc);
    }
    await this.putManifest(dstRepo, dstTag, top);
  }

  private async getManifest(repo: string, ref: string): Promise<{ body: string; type: string }> {
    const res = await fetch(`${this.base}/v2/${repo}/manifests/${ref}`, {
      headers: { Accept: MANIFEST_TYPES },
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    });
    if (res.status !== 200) throw new Error(`GET ${repo}:${ref} manifest returned HTTP ${res.status}`);
    // Kept as text so the copy has the same bytes, and so the same digest.
    return { body: await res.text(), type: res.headers.get('content-type') ?? '' };
  }

  private async mountBlobs(srcRepo: string, dstRepo: string, manifest: { config?: { digest: string }; layers?: Array<{ digest: string }> }) {
    const digests = [manifest.config?.digest, ...(manifest.layers ?? []).map(l => l.digest)].filter(Boolean) as string[];
    for (const digest of digests) {
      const res = await fetch(
        `${this.base}/v2/${dstRepo}/blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(srcRepo)}`,
        { method: 'POST', signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) },
      );
      // 201 = mounted. 202 means the registry started an upload instead, which
      // this copy does not do.
      if (res.status !== 201) throw new Error(`registry did not mount blob ${digest} (HTTP ${res.status})`);
    }
  }

  private async putManifest(repo: string, ref: string, m: { body: string; type: string }) {
    const res = await fetch(`${this.base}/v2/${repo}/manifests/${ref}`, {
      method: 'PUT',
      headers: { 'Content-Type': m.type },
      body: m.body,
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    });
    if (res.status !== 201) throw new Error(`PUT ${repo}:${ref} manifest returned HTTP ${res.status}`);
  }
}

// Seed a placeholder image for a newly scaffolded service so ArgoCD can deploy
// it without hitting ImagePullBackOff.  Runs: docker tag + docker push using the
// Docker socket mounted from the host.  The source image (hello-service:local)
// is used as a stand-in until the service's own CI pipeline pushes a real image.
//
// From inside the Docker container, the host registry (localhost:5003) is reachable
// as host.docker.internal:5003 — same physical registry, different hostname.
export function createSeedImageAction() {
  return createTemplateAction({
    id: 'idp:seed-image',
    description:
      'Copy a placeholder image to <service>:local in the local Kind registry for a new service. ' +
      'Prevents ImagePullBackOff on first ArgoCD deploy.',
    schema: {
      input: {
        serviceName: z => z.string().describe('Service name'),
        registry: z =>
          z.string().optional().describe('Local registry as seen from the host (default: localhost:5003)'),
        sourceImage: z =>
          z.string().optional().describe('Existing image in the local registry to use as placeholder (default: hello-service:local)'),
      },
    },
    async handler(ctx) {
      const {
        serviceName,
        registry = 'localhost:5003',
        sourceImage = 'hello-service:local',
      } = ctx.input;

      // Inside the container, host's localhost:5003 is host.docker.internal:5003
      const hostRegistry = registry.replace('localhost', 'host.docker.internal');
      const sep = sourceImage.lastIndexOf(':');
      const srcRepo = sourceImage.slice(0, sep);
      const srcTag = sourceImage.slice(sep + 1);
      const dest = `${serviceName}:${SEED_TAG}`;

      ctx.logger.info(`Seeding image: ${hostRegistry}/${sourceImage} → ${hostRegistry}/${dest}`);

      try {
        const reg = new RegistryClient(`http://${hostRegistry}`);
        if (await reg.hasManifest(serviceName, SEED_TAG)) {
          ctx.logger.info(`${registry}/${dest} already exists; leaving it as it is.`);
          return;
        }
        await reg.copyImage(srcRepo, srcTag, serviceName, SEED_TAG);
        ctx.logger.info(`✓ Image seeded. ArgoCD will pull it as ${registry}/${dest}`);
      } catch (e: any) {
        // Non-fatal: the pod sits in ImagePullBackOff until a real image is pushed.
        ctx.logger.warn(
          `Could not seed image: ${e.message}. Run manually: ` +
            `docker pull ${registry}/${sourceImage} && docker tag ${registry}/${sourceImage} ${registry}/${dest} && ` +
            `docker push ${registry}/${dest}`,
        );
      }
    },
  });
}

// Register a scaffolded entity directly into the local catalog by writing its
// catalog-info.yaml to the bind-mounted /catalog/scaffolded/<name>/ directory
// and POSTing a Location entity to the catalog API.
//
// Why: in local-only mode (no real GITHUB_TOKEN) `publish:github` and the
// subsequent `catalog:register` both silently fail — see `continueOnError: true`
// in the service templates — and the scaffolded entity never appears in the
// catalog. This action gives the templates a GitHub-free registration path so
// the new Component shows up after every local scaffold.
export function createCatalogRegisterLocalAction() {
  return createTemplateAction({
    id: 'idp:catalog-register-local',
    description:
      'Write a catalog-info.yaml to the local catalog directory and register ' +
      'it with the Backstage catalog API. Use this in local-only mode where ' +
      'publish:github + catalog:register cannot run.',
    schema: {
      input: {
        entityName: z => z.string().describe('Entity name'),
        entityKind: z => z.string().optional().describe('Entity kind (default: Component)'),
        entityType: z =>
          z.string().optional().describe('Spec type — service/library/website/… (default: service)'),
        owner: z => z.string().optional().describe('Owner (default: platform-team)'),
        description: z => z.string().optional().describe('Description'),
        namespace: z => z.string().optional().describe('Backstage namespace (default: default)'),
        annotations: z => z.record(z.string()).optional().describe('Extra metadata.annotations'),
        catalogRootDir: z =>
          z.string().optional().describe('Bind-mounted catalog dir inside the container (default: /catalog/scaffolded)'),
        backstageUrl: z =>
          z.string().optional().describe('Backstage backend URL used to POST the new Location (default: http://localhost:7007)'),
      },
      output: {
        entityRef: z => z.string().describe('Entity reference of the registered component'),
        catalogInfoPath: z => z.string().describe('Path of the written catalog-info.yaml'),
      },
    },
    async handler(ctx) {
      const {
        entityName,
        entityKind = 'Component',
        entityType = 'service',
        owner = 'platform-team',
        description = '',
        namespace = 'default',
        annotations = {},
        catalogRootDir = '/catalog/scaffolded',
        backstageUrl = 'http://localhost:7007',
      } = ctx.input;

      // Template parameters reach these. entityName and namespace become a
      // directory and an entity ref, so they must be plain catalog names:
      // `../../test-suites/x` would otherwise write outside catalogRootDir.
      const validator = makeValidator();
      for (const [field, value, valid] of [
        ['entityName', entityName, validator.isValidEntityName(entityName)],
        ['namespace', namespace, validator.isValidNamespace(namespace)],
        ['entityKind', entityKind, validator.isValidKind(entityKind)],
      ] as const) {
        if (!valid) {
          throw new Error(`Invalid ${field} ${JSON.stringify(value)}: not a valid Backstage catalog ${field === 'entityKind' ? 'kind' : 'name'}.`);
        }
      }

      const entityDir = path.join(catalogRootDir, entityName);
      const catalogInfoPath = path.join(entityDir, 'catalog-info.yaml');

      // Serialised, never concatenated, so a newline in a template parameter
      // stays inside its value instead of adding keys. JSON is valid YAML and
      // needs no extra dependency.
      const entity = {
        apiVersion: 'backstage.io/v1alpha1',
        kind: entityKind,
        metadata: {
          name: entityName,
          namespace,
          ...(description ? { description } : {}),
          ...(Object.keys(annotations).length ? { annotations } : {}),
        },
        spec: { type: entityType, lifecycle: 'experimental', owner },
      };
      const yaml = `${JSON.stringify(entity, null, 2)}\n`;

      await fs.mkdir(entityDir, { recursive: true });
      await fs.writeFile(catalogInfoPath, yaml, 'utf8');
      ctx.logger.info(`Wrote ${catalogInfoPath}`);

      // POST a Location entity to the catalog so it picks the file up
      // immediately (rather than waiting for the next refresh tick).
      const locationsUrl = `${backstageUrl}/api/catalog/locations`;
      const body = JSON.stringify({
        type: 'file',
        target: catalogInfoPath,
      });
      try {
        const res = await fetch(locationsUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        if (!res.ok && res.status !== 409) {
          // 409 = already registered (idempotent re-scaffold)
          const text = await res.text();
          ctx.logger.warn(
            `Catalog location POST returned ${res.status}: ${text}`,
          );
        } else {
          ctx.logger.info(
            `Registered catalog location (status=${res.status}) for ${entityName}`,
          );
        }
      } catch (e: any) {
        ctx.logger.warn(
          `Could not POST catalog location: ${e.message}. The next catalog ` +
            `refresh tick will still pick up the file.`,
        );
      }

      const entityRef = `${entityKind.toLowerCase()}:${namespace}/${entityName}`;
      ctx.output('entityRef', entityRef);
      ctx.output('catalogInfoPath', catalogInfoPath);
    },
  });
}

export const idpLocalDeployModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'idp-local-deploy',
  register(env) {
    env.registerInit({
      deps: {
        scaffolder: scaffolderActionsExtensionPoint,
      },
      async init({ scaffolder }) {
        scaffolder.addActions(createDeployLocalAction());
        scaffolder.addActions(createSeedImageAction());
        scaffolder.addActions(createCatalogRegisterLocalAction());
      },
    });
  },
});
