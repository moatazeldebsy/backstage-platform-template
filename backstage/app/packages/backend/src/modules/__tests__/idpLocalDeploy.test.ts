import type { ActionContext } from '@backstage/plugin-scaffolder-node';
import * as yaml from 'yaml';

// execFile is promisify()'d in the module under test. The mock gets the command
// joined into one string, for matching, and the argument array as well:
// (command, options, callback, args).
const mockExec = jest.fn();
jest.mock('child_process', () => ({
  execFile: (file: string, args: string[], opts: any, cb: any) => mockExec([file, ...args].join(' '), opts, cb, args),
}));

const mockMkdir = jest.fn();
const mockWriteFile = jest.fn();
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdir: (...args: any[]) => mockMkdir(...args),
      writeFile: (...args: any[]) => mockWriteFile(...args),
    },
  };
});

import {
  createDeployLocalAction,
  createSeedImageAction,
  createCatalogRegisterLocalAction,
} from '../idpLocalDeploy';

function makeCtx(input: Record<string, unknown>) {
  const outputs: Record<string, unknown> = {};
  const ctx = {
    input,
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    output: (name: string, value: unknown) => {
      outputs[name] = value;
    },
  } as unknown as ActionContext<any, any, any>;
  return { ctx, outputs };
}

function succeedAllExec() {
  mockExec.mockImplementation((_cmd: string, _opts: any, cb: any) => cb(null, { stdout: '', stderr: '' }));
}

describe('idp:deploy-local', () => {
  const action = createDeployLocalAction();

  beforeEach(() => {
    mockExec.mockReset();
  });

  it('throws a clear error when helm is not available, before checking the cluster', async () => {
    mockExec.mockImplementation((cmd: string, _opts: any, cb: any) => {
      if (cmd.startsWith('helm version')) return cb(new Error('command not found'));
      return cb(null, { stdout: '', stderr: '' });
    });
    const { ctx } = makeCtx({ serviceName: 'hello-service' });
    await expect(action.handler(ctx)).rejects.toThrow(/helm is not available/);
    expect(mockExec.mock.calls.some(c => String(c[0]).includes('cluster-info'))).toBe(false);
  });

  it('throws a clear error mentioning KUBECONFIG when the cluster is unreachable', async () => {
    mockExec.mockImplementation((cmd: string, _opts: any, cb: any) => {
      if (cmd.startsWith('helm version')) return cb(null, { stdout: 'v3.17.3', stderr: '' });
      if (cmd.includes('cluster-info')) return cb(new Error('connection refused'));
      return cb(null, { stdout: '', stderr: '' });
    });
    const { ctx } = makeCtx({ serviceName: 'hello-service' });
    await expect(action.handler(ctx)).rejects.toThrow(/Cannot reach the Kind cluster \(KUBECONFIG=/);
  });

  it('runs helm upgrade --install with the resolved image repository and tag, and reports the service URL', async () => {
    succeedAllExec();
    const { ctx, outputs } = makeCtx({ serviceName: 'hello-service', imageTag: 'abc123' });
    await action.handler(ctx);

    const helmCall = mockExec.mock.calls.find(c => String(c[0]).startsWith('helm upgrade --install'));
    expect(helmCall).toBeDefined();
    expect(helmCall![0]).toContain('--set image.repository=localhost:5003/hello-service');
    expect(helmCall![0]).toContain('--set image.tag=abc123');
    expect(helmCall![0]).toContain('--namespace services');

    expect(outputs.serviceUrl).toBe('http://hello-service.idp.local');
    expect(outputs.releaseStatus).toBe('deployed');
  });

  it('does not fail the action when fetching pod status afterwards fails', async () => {
    mockExec.mockImplementation((cmd: string, _opts: any, cb: any) => {
      if (cmd.includes('get pods')) return cb(new Error('kubectl not found'));
      return cb(null, { stdout: '', stderr: '' });
    });
    const { ctx } = makeCtx({ serviceName: 'hello-service' });
    await expect(action.handler(ctx)).resolves.toBeUndefined();
    expect((ctx.logger.warn as jest.Mock).mock.calls.some(c => String(c[0]).includes('Could not fetch pod status'))).toBe(true);
  });

  it('honours a custom namespace, registry, and helm chart path', async () => {
    succeedAllExec();
    const { ctx } = makeCtx({
      serviceName: 'hello-service',
      namespace: 'services-dev',
      registry: 'ghcr.io/acme',
      helmChartPath: '/helm/other-chart',
    });
    await action.handler(ctx);

    const helmCall = mockExec.mock.calls.find(c => String(c[0]).startsWith('helm upgrade --install'));
    expect(helmCall![0]).toContain('/helm/other-chart');
    expect(helmCall![0]).toContain('--namespace services-dev');
    expect(helmCall![0]).toContain('--set image.repository=ghcr.io/acme/hello-service');
  });

  // Backstage's environment holds the key that signs agent tokens.
  it.each([
    ['serviceName', 'x; echo $AGENT_TOKEN_SIGNING_KEY #'],
    ['serviceName', '--post-renderer=sh'],
    ['namespace', 'services$(id)'],
    ['namespace', 'services\nkagent'],
    ['imageTag', 'latest,env[0].valueFrom.secretKeyRef.name=mcp-gateway-auth'],
    ['registry', 'localhost:5003 --set a=b'],
    ['registry', 'localhost:5003,a=b'],
    ['helmChartPath', 'oci://ghcr.io/someone/chart'],
    ['helmChartPath', '/helm/../tmp/chart'],
  ])('refuses %s %j before running anything', async (field, value) => {
    succeedAllExec();
    const { ctx } = makeCtx({ serviceName: 'hello-service', [field]: value });
    await expect(action.handler(ctx)).rejects.toThrow(`Invalid ${field}`);
    expect(mockExec).not.toHaveBeenCalled();
  });
});

// A minimal in-memory OCI distribution registry: manifests by repo + tag or
// digest, blobs per repo, and cross-repo blob mounts. Enough to check that the
// action copies an image with the registry API alone.
const INDEX = 'application/vnd.oci.image.index.v1+json';
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';

function fakeRegistry(host: string) {
  const manifests = new Map<string, { body: string; type: string }>(); // `${repo}@${ref}`
  const blobs = new Map<string, Set<string>>(); // repo -> digests
  const puts: string[] = [];
  let refuseMounts = false;

  const addBlob = (repo: string, digest: string) => {
    if (!blobs.has(repo)) blobs.set(repo, new Set());
    blobs.get(repo)!.add(digest);
  };
  const addManifest = (repo: string, refs: string[], body: object, type: string) => {
    const text = JSON.stringify(body);
    for (const ref of refs) manifests.set(`${repo}@${ref}`, { body: text, type });
  };

  global.fetch = jest.fn(async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    expect(url.host).toBe(host);
    const method = init.method ?? 'GET';
    const m = url.pathname.match(/^\/v2\/(.+)\/(manifests|blobs\/uploads)\/(.*)$/)!;
    const [, repo, kind, ref] = m;
    if (kind === 'manifests') {
      const key = `${repo}@${decodeURIComponent(ref)}`;
      if (method === 'PUT') {
        puts.push(key);
        manifests.set(key, { body: String(init.body), type: init.headers['Content-Type'] });
        return { ok: true, status: 201, headers: new Headers(), text: async () => '' } as any;
      }
      const found = manifests.get(key);
      if (!found) return { ok: false, status: 404, headers: new Headers(), text: async () => '' } as any;
      return { ok: true, status: 200, headers: new Headers({ 'content-type': found.type }), text: async () => found.body } as any;
    }
    // POST /v2/<repo>/blobs/uploads/?mount=<digest>&from=<repo>
    const digest = url.searchParams.get('mount')!;
    const from = url.searchParams.get('from')!;
    if (!refuseMounts && blobs.get(from)?.has(digest)) {
      addBlob(repo, digest);
      return { ok: true, status: 201, headers: new Headers(), text: async () => '' } as any;
    }
    return { ok: true, status: 202, headers: new Headers(), text: async () => '' } as any;
  }) as any;

  return {
    manifests,
    blobs,
    puts,
    addBlob,
    addManifest,
    refuseMounts: () => {
      refuseMounts = true;
    },
  };
}

// hello-service:local as `docker buildx` pushes it: an index over an image
// manifest and an attestation manifest.
function seedHelloService(reg: ReturnType<typeof fakeRegistry>, repo = 'hello-service', tag = 'local') {
  const image = { schemaVersion: 2, mediaType: MANIFEST, config: { digest: 'sha256:cfg' }, layers: [{ digest: 'sha256:l1' }, { digest: 'sha256:l2' }] };
  const attest = { schemaVersion: 2, mediaType: MANIFEST, config: { digest: 'sha256:acfg' }, layers: [{ digest: 'sha256:a1' }] };
  reg.addManifest(repo, ['sha256:img'], image, MANIFEST);
  reg.addManifest(repo, ['sha256:att'], attest, MANIFEST);
  reg.addManifest(
    repo,
    [tag],
    { schemaVersion: 2, mediaType: INDEX, manifests: [{ mediaType: MANIFEST, digest: 'sha256:img' }, { mediaType: MANIFEST, digest: 'sha256:att' }] },
    INDEX,
  );
  for (const d of ['sha256:cfg', 'sha256:l1', 'sha256:l2', 'sha256:acfg', 'sha256:a1']) reg.addBlob(repo, d);
}

describe('idp:seed-image', () => {
  const action = createSeedImageAction();

  beforeEach(() => {
    mockExec.mockReset();
  });

  it('copies a multi-arch placeholder to <service>:local with the registry API, without Docker', async () => {
    const reg = fakeRegistry('host.docker.internal:5003');
    seedHelloService(reg);
    const { ctx } = makeCtx({ serviceName: 'payments-api' });

    await action.handler(ctx);

    // The tag every template's helm-values-local.yaml deploys.
    expect(reg.manifests.get('payments-api@local')).toEqual(reg.manifests.get('hello-service@local'));
    // Children first, by digest, so the index never points at a missing manifest.
    expect(reg.puts).toEqual(['payments-api@sha256:img', 'payments-api@sha256:att', 'payments-api@local']);
    expect([...reg.blobs.get('payments-api')!].sort()).toEqual(['sha256:a1', 'sha256:acfg', 'sha256:cfg', 'sha256:l1', 'sha256:l2']);
    expect(mockExec).not.toHaveBeenCalled();
    expect((ctx.logger.warn as jest.Mock).mock.calls).toEqual([]);
  });

  it('copies a single-arch placeholder manifest', async () => {
    const reg = fakeRegistry('host.docker.internal:5003');
    reg.addManifest('hello-service', ['local'], { schemaVersion: 2, mediaType: MANIFEST, config: { digest: 'sha256:cfg' }, layers: [{ digest: 'sha256:l1' }] }, MANIFEST);
    reg.addBlob('hello-service', 'sha256:cfg');
    reg.addBlob('hello-service', 'sha256:l1');
    const { ctx } = makeCtx({ serviceName: 'payments-api' });

    await action.handler(ctx);

    expect(reg.puts).toEqual(['payments-api@local']);
    expect(reg.manifests.get('payments-api@local')?.type).toBe(MANIFEST);
  });

  it('leaves an existing <service>:local alone, so a re-run cannot replace a real image', async () => {
    const reg = fakeRegistry('host.docker.internal:5003');
    seedHelloService(reg);
    reg.addManifest('payments-api', ['local'], { schemaVersion: 2, mediaType: MANIFEST, config: { digest: 'sha256:real' }, layers: [] }, MANIFEST);
    const { ctx } = makeCtx({ serviceName: 'payments-api' });

    await action.handler(ctx);

    expect(reg.puts).toEqual([]);
    expect((ctx.logger.info as jest.Mock).mock.calls.some(c => String(c[0]).includes('already exists'))).toBe(true);
  });

  it('does not fail the scaffold when the registry is unreachable, and logs a manual command for :local', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('fetch failed')) as unknown as typeof fetch;
    const { ctx } = makeCtx({ serviceName: 'payments-api' });

    await expect(action.handler(ctx)).resolves.toBeUndefined();

    const warning = String((ctx.logger.warn as jest.Mock).mock.calls[0][0]);
    expect(warning).toContain('Could not seed image');
    expect(warning).toContain('docker push localhost:5003/payments-api:local');
  });

  it('warns rather than writing a manifest whose blobs the registry would not mount', async () => {
    const reg = fakeRegistry('host.docker.internal:5003');
    seedHelloService(reg);
    reg.refuseMounts();
    const { ctx } = makeCtx({ serviceName: 'payments-api' });

    await expect(action.handler(ctx)).resolves.toBeUndefined();

    expect(reg.puts).toEqual([]);
    expect(String((ctx.logger.warn as jest.Mock).mock.calls[0][0])).toMatch(/did not mount blob sha256:/);
  });

  it('honours a custom registry and source image', async () => {
    const reg = fakeRegistry('host.docker.internal:9999');
    seedHelloService(reg, 'base', 'v1');
    const { ctx } = makeCtx({ serviceName: 'payments-api', registry: 'localhost:9999', sourceImage: 'base:v1' });

    await action.handler(ctx);

    expect(reg.manifests.get('payments-api@local')).toEqual(reg.manifests.get('base@v1'));
  });
});

describe('idp:catalog-register-local', () => {
  const action = createCatalogRegisterLocalAction();

  beforeEach(() => {
    mockMkdir.mockReset().mockResolvedValue(undefined);
    mockWriteFile.mockReset().mockResolvedValue(undefined);
  });

  it('writes catalog-info.yaml with the resolved defaults and registers it with the catalog API', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 201, text: async () => '' }) as unknown as typeof fetch;

    const { ctx, outputs } = makeCtx({ entityName: 'payments-api' });
    await action.handler(ctx);

    expect(mockMkdir).toHaveBeenCalledWith('/catalog/scaffolded/payments-api', { recursive: true });
    const [writtenPath, written] = mockWriteFile.mock.calls[0];
    expect(writtenPath).toBe('/catalog/scaffolded/payments-api/catalog-info.yaml');
    expect(yaml.parse(written)).toEqual({
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Component',
      metadata: { name: 'payments-api', namespace: 'default' },
      spec: { type: 'service', lifecycle: 'experimental', owner: 'platform-team' },
    });

    expect(outputs.entityRef).toBe('component:default/payments-api');
    expect(outputs.catalogInfoPath).toBe('/catalog/scaffolded/payments-api/catalog-info.yaml');

    expect(global.fetch).toHaveBeenCalledWith(
      'http://localhost:7007/api/catalog/locations',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('includes annotations and description in the written YAML when given', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 201, text: async () => '' }) as unknown as typeof fetch;
    const { ctx } = makeCtx({
      entityName: 'payments-api',
      description: 'Handles payments',
      annotations: { 'github.com/project-slug': 'acme/payments-api' },
    });
    await action.handler(ctx);
    const doc = yaml.parse(mockWriteFile.mock.calls[0][1] as string);
    expect(doc.metadata.description).toBe('Handles payments');
    expect(doc.metadata.annotations).toEqual({ 'github.com/project-slug': 'acme/payments-api' });
  });

  // Template parameters reach these fields. The file used to be built by
  // string concatenation, so a newline in one of them could add keys.
  it('writes every field as data, so a newline cannot add keys', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 201, text: async () => '' }) as unknown as typeof fetch;
    const injected = 'x\n  annotations:\n    github.com/project-slug: victim/repo';
    const { ctx } = makeCtx({
      entityName: 'payments-api',
      description: injected,
      owner: `team-a\n  lifecycle: production`,
      entityType: `service\n  owner: someone-else`,
    });
    await action.handler(ctx);
    const doc = yaml.parse(mockWriteFile.mock.calls[0][1] as string);
    expect(doc.metadata.description).toBe(injected);
    expect(doc.metadata.annotations).toBeUndefined();
    expect(doc.spec).toEqual({
      type: `service\n  owner: someone-else`,
      lifecycle: 'experimental',
      owner: `team-a\n  lifecycle: production`,
    });
  });

  // entityName and namespace become a directory and an entity ref; kind
  // becomes the entity kind. Each must be a plain Backstage name.
  it.each([
    ['entityName', '../../test-suites/payments-api'],
    ['entityName', 'payments/api'],
    ['entityName', '..'],
    ['entityName', 'payments-api\nkind: Group'],
    ['namespace', '../default'],
    ['namespace', 'default\nx: y'],
    ['entityKind', 'Component\nmetadata: {}'],
    ['entityKind', '../Component'],
  ])('refuses an invalid %s (%j) before writing anything', async (field, value) => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    const { ctx } = makeCtx({ entityName: 'payments-api', [field]: value });
    await expect(action.handler(ctx)).rejects.toThrow(new RegExp(`Invalid ${field}`));
    expect(mockMkdir).not.toHaveBeenCalled();
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('treats a 409 (already registered) as success, not a warning', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 409, text: async () => 'exists' }) as unknown as typeof fetch;
    const { ctx } = makeCtx({ entityName: 'payments-api' });
    await action.handler(ctx);
    expect((ctx.logger.info as jest.Mock).mock.calls.some(c => String(c[0]).includes('Registered catalog location (status=409)'))).toBe(true);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });

  it('warns but does not throw on a non-ok, non-409 catalog API response', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'server error' }) as unknown as typeof fetch;
    const { ctx } = makeCtx({ entityName: 'payments-api' });
    await expect(action.handler(ctx)).resolves.toBeUndefined();
    expect((ctx.logger.warn as jest.Mock).mock.calls.some(c => String(c[0]).includes('Catalog location POST returned 500'))).toBe(true);
  });

  it('does not fail the action when the catalog API is entirely unreachable', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    const { ctx } = makeCtx({ entityName: 'payments-api' });
    await expect(action.handler(ctx)).resolves.toBeUndefined();
    expect((ctx.logger.warn as jest.Mock).mock.calls.some(c => String(c[0]).includes('Could not POST catalog location'))).toBe(true);
  });
});
