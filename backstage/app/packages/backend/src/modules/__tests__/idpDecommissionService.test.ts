import type { ActionContext } from '@backstage/plugin-scaffolder-node';
import type { ScmIntegrations } from '@backstage/integration';

jest.mock('@backstage/integration', () => ({
  DefaultGithubCredentialsProvider: {
    fromIntegrations: jest.fn().mockReturnValue({ getCredentials: jest.fn() }),
  },
  ScmIntegrations: {},
}));

const mockGetEntityByName = jest.fn();
jest.mock('@backstage/catalog-client', () => ({
  CatalogClient: jest.fn().mockImplementation(() => ({
    getEntityByName: (...args: any[]) => mockGetEntityByName(...args),
  })),
}));

const mockExecFile = jest.fn();
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: (...args: any[]) => mockExecFile(...args),
}));
jest.mock('../kubeconfig', () => ({ ensureKubeconfig: jest.fn(), kubeEnv: {} }));

import * as fs from 'fs';
import * as path from 'path';
import { createDecommissionServiceAction } from '../idpDecommissionService';
import { DefaultGithubCredentialsProvider } from '@backstage/integration';

const mockGetCredentials = (DefaultGithubCredentialsProvider.fromIntegrations as jest.Mock)(
  undefined,
).getCredentials as jest.Mock;

function makeCtx(input: Record<string, unknown>, userRef: string | null = 'user:default/alice') {
  const outputs: Record<string, unknown> = {};
  const ctx = {
    input,
    user: userRef !== null ? { ref: userRef } : undefined,
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    output: (name: string, value: unknown) => {
      outputs[name] = value;
    },
  } as unknown as ActionContext<any, any, any>;
  return { ctx, outputs };
}

function mockFetchSequence(responses: Array<{ ok: boolean; status?: number; json?: any; text?: string }>) {
  const fetchMock = jest.fn();
  for (const r of responses) {
    fetchMock.mockImplementationOnce(async () => ({
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 500),
      json: async () => r.json,
      text: async () => r.text ?? '',
    }));
  }
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const options = {
  integrations: {} as ScmIntegrations,
  // Real discovery returns the plugin's base URL, /api/catalog included.
  discovery: { getBaseUrl: jest.fn().mockResolvedValue('http://catalog.internal/api/catalog') },
  auth: {
    getOwnServiceCredentials: jest.fn().mockResolvedValue({}),
    getPluginRequestToken: jest.fn().mockResolvedValue({ token: 'plugin-token' }),
  },
};

// A service scaffolded into its own repo: catalog:register records the repo's
// catalog-info.yaml URL, which must agree with project-slug.
const REPO_ANNOTATIONS = {
  'github.com/project-slug': 'acme/payments-api',
  'backstage.io/managed-by-location': 'url:https://github.com/acme/payments-api/blob/main/catalog-info.yaml',
};

describe('idp:decommission-service', () => {
  const action = createDecommissionServiceAction(options);

  beforeEach(() => {
    mockGetEntityByName.mockReset();
    mockExecFile.mockReset().mockImplementation((_cmd, _args, _opts, cb) => cb(null, { stdout: '', stderr: '' }));
    mockGetCredentials.mockReset().mockResolvedValue({ token: 'gh-integration-token' });
    options.discovery.getBaseUrl.mockClear();
    options.auth.getPluginRequestToken.mockClear();
  });

  it('rejects a malformed entityRef before touching the catalog or GitHub', async () => {
    const { ctx } = makeCtx({ entityRef: 'not-a-valid-ref', action: 'archive', confirmationText: 'x' });
    await expect(action.handler(ctx)).rejects.toThrow(/Invalid entityRef format/);
    expect(mockGetEntityByName).not.toHaveBeenCalled();
  });

  it('rejects when the typed confirmation does not match the service name', async () => {
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'wrong-name',
    });
    await expect(action.handler(ctx)).rejects.toThrow(/Confirmation text does not match/);
    expect(mockGetEntityByName).not.toHaveBeenCalled();
  });

  it('rejects when the caller identity cannot be determined', async () => {
    const { ctx } = makeCtx(
      { entityRef: 'component:default/payments-api', action: 'archive', confirmationText: 'payments-api' },
      null,
    );
    await expect(action.handler(ctx)).rejects.toThrow(/Cannot determine current user entity ref/);
  });

  // Regression test for the bug documented in idpDecommissionService.ts: the
  // membership check used to live inside the try/catch around the catalog
  // fetch, so its throw was swallowed as a warning and decommission proceeded
  // for anyone. This must actually block a non-member.
  it('blocks a caller who is not a member of platform-team', async () => {
    mockGetEntityByName.mockResolvedValue({
      spec: { memberOf: ['group:default/some-other-team'] },
    });
    mockFetchSequence([]); // no fetch should be reached
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await expect(action.handler(ctx)).rejects.toThrow(/must be a member of the platform-team group/);
  });

  it('allows a platform-team member to proceed', async () => {
    mockGetEntityByName.mockResolvedValue({
      spec: { memberOf: ['group:default/platform-team'] },
    });
    const fetchMock = mockFetchSequence([
      // entity lookup — no project-slug annotation, so GitHub is skipped
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: {} } } },
      // catalog unregister
      { ok: true, status: 204 },
    ]);
    const { ctx, outputs } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await action.handler(ctx);
    // The catalog rejects an unauthenticated user lookup with 401.
    expect(mockGetEntityByName).toHaveBeenCalledWith(
      { kind: 'User', namespace: 'default', name: 'alice' },
      { token: 'plugin-token' },
    );
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://catalog.internal/api/catalog/entities/by-name/component/default/payments-api',
    );
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer plugin-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(outputs.summary).toContain('no GitHub repo');
  });

  // The admin check fails closed: anything short of confirmed platform-team
  // membership stops the run before the catalog or GitHub is touched.
  it('refuses when the user entity cannot be fetched', async () => {
    mockGetEntityByName.mockRejectedValue(new Error('catalog unreachable'));
    const fetchMock = mockFetchSequence([]);
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await expect(action.handler(ctx)).rejects.toThrow(
      /Could not verify platform-team membership.*catalog unreachable/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses when the caller has no User entity in the catalog', async () => {
    mockGetEntityByName.mockResolvedValue(undefined);
    const fetchMock = mockFetchSequence([]);
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await expect(action.handler(ctx)).rejects.toThrow(/No User entity for user:default\/alice/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['alice', 'group:default/platform-team'])(
    'refuses a caller ref that is not a User ref (%s)',
    async userRef => {
      const fetchMock = mockFetchSequence([]);
      const { ctx } = makeCtx(
        { entityRef: 'component:default/payments-api', action: 'archive', confirmationText: 'payments-api' },
        userRef,
      );
      await expect(action.handler(ctx)).rejects.toThrow(/not a User entity ref/);
      expect(mockGetEntityByName).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('archives the GitHub repo, strips IDP topics, and unregisters the catalog entity', async () => {
    mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    const fetchMock = mockFetchSequence([
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: REPO_ANNOTATIONS } } },
      { ok: true, status: 200 }, // PATCH archive
      { ok: true, json: { names: ['idp', 'idp-service', 'payments'] } }, // GET topics
      { ok: true, status: 200 }, // PUT topics
      { ok: true, status: 204 }, // unregister
    ]);
    const { ctx, outputs } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await action.handler(ctx);

    expect(fetchMock.mock.calls[1][0]).toBe('https://api.github.com/repos/acme/payments-api');
    expect(fetchMock.mock.calls[1][1].method).toBe('PATCH');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ archived: true });

    const topicsPut = fetchMock.mock.calls[3];
    expect(topicsPut[1].method).toBe('PUT');
    expect(JSON.parse(topicsPut[1].body).names).toEqual(['payments']);

    expect(outputs.summary).toContain('acme/payments-api');
    expect(outputs.summary).toContain('archived');
  });

  it('surfaces a specific message when GitHub archive returns 403', async () => {
    mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    mockFetchSequence([
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: REPO_ANNOTATIONS } } },
      { ok: false, status: 403, text: 'insufficient scope' },
    ]);
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await expect(action.handler(ctx)).rejects.toThrow(/GITHUB_TOKEN has 'repo' scope/);
  });

  it('does not fail the action when stripping IDP topics fails — best-effort only', async () => {
    mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    const fetchMock = mockFetchSequence([
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: REPO_ANNOTATIONS } } },
      { ok: true, status: 200 }, // PATCH archive
      { ok: false, status: 500, text: 'topics unavailable' }, // GET topics fails
      { ok: true, status: 204 }, // unregister still happens
    ]);
    const { ctx, outputs } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await action.handler(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(outputs.summary).toContain('archived');
  });

  it('permanently deletes the repo when action is delete, with a 403-specific message on failure', async () => {
    mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    mockFetchSequence([
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: REPO_ANNOTATIONS } } },
      { ok: false, status: 403, text: 'insufficient scope' },
    ]);
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'delete',
      confirmationText: 'payments-api',
    });
    await expect(action.handler(ctx)).rejects.toThrow(/GITHUB_TOKEN has 'delete_repo' scope/);
  });

  it('deletes the GitHub repo and unregisters the catalog entity on the happy path', async () => {
    mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    const fetchMock = mockFetchSequence([
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: REPO_ANNOTATIONS } } },
      { ok: true, status: 204 }, // DELETE repo
      { ok: true, status: 204 }, // unregister
    ]);
    const { ctx, outputs } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'delete',
      confirmationText: 'payments-api',
    });
    await action.handler(ctx);
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
    expect(outputs.summary).toContain('deleted');
  });

  describe('agent and gateway token', () => {
    // What kubectl finds: the Agent's source repo (undefined: no Agent, '': not
    // recorded) and the namespaces that still hold a token.
    const cluster = (agentRepo: string | undefined, tokensIn: string[] = []) =>
      mockExecFile.mockImplementation((_cmd, args, _opts, cb) => {
        if (args[0] === 'get') {
          const annotations = agentRepo ? { 'idp.io/source-repo': agentRepo } : {};
          return cb(null, { stdout: agentRepo === undefined ? '' : JSON.stringify({ metadata: { annotations } }), stderr: '' });
        }
        if (args[0] === 'create' && tokensIn.includes(args[args.indexOf('-n') + 1])) return cb(new Error('already exists'));
        return cb(null, { stdout: '', stderr: '' });
      });
    const run = async (name = 'payments-api', entityRef = `component:default/${name}`) => {
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
      mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: REPO_ANNOTATIONS } } },
        { ok: true, status: 204 }, // DELETE repo
        { ok: true, status: 204 }, // unregister
      ]);
      const { ctx, outputs } = makeCtx({ entityRef, action: 'delete', confirmationText: name });
      await action.handler(ctx);
      return { ctx, summary: outputs.summary as string };
    };
    const deletes = () => mockExecFile.mock.calls.map(c => c[1]).filter(a => a[0] === 'delete');

    it('deletes the Agent scaffolded into the same repo, which takes its token with it', async () => {
      cluster('Acme/payments-api');
      const { summary } = await run();
      expect(deletes()).toEqual([
        ['delete', 'agents.kagent.dev', 'payments-api', '-n', 'kagent', '--ignore-not-found', '--timeout=20s'],
      ]);
      expect(summary).toContain("Agent 'payments-api' was deleted from KAgent.");
      expect(summary).not.toContain('kubectl');
    });

    // A LangGraph app is an ai-agent too, and may share its name with an Agent.
    it.each([
      ['comes from another repo', 'acme/other'],
      ['has no repo recorded', ''],
    ])('leaves an Agent that %s, and says so', async (_case, repo) => {
      cluster(repo, ['kagent']);
      const { summary } = await run();
      expect(deletes()).toEqual([]);
      expect(summary).toContain('kubectl delete agents.kagent.dev payments-api -n kagent');
      expect(summary).not.toContain('was deleted from KAgent');
      // That Agent is still using it.
      expect(summary).not.toContain('kubectl delete secret');
    });

    it.each(['cost-agent', 'kagent-controller'])('never deletes the platform\'s own %s', async name => {
      cluster('acme/payments-api', ['kagent']);
      const { summary } = await run(name);
      expect(deletes()).toEqual([]);
      expect(summary).not.toContain('kubectl');
    });

    it('leaves the cluster alone for an entity outside component:default', async () => {
      cluster('acme/payments-api');
      await run('payments-api', 'component:other/payments-api');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('claims no deletion when there is no Agent', async () => {
      cluster(undefined);
      const { summary } = await run();
      expect(deletes()).toEqual([]);
      expect(summary).not.toContain('KAgent');
    });

    it("says how to remove an app's token, which Backstage may not delete", async () => {
      cluster(undefined, ['services-dev']);
      const { summary } = await run();
      expect(summary).toContain('kubectl delete secret payments-api-gateway-token -n services-dev');
      expect(summary).not.toContain('-n kagent');
    });

    it('says so when an agent leaves its token behind', async () => {
      cluster('acme/payments-api', ['kagent']);
      const { summary } = await run();
      expect(summary).toContain('kubectl delete secret payments-api-gateway-token -n kagent');
    }, 15_000);

    it('warns but does not fail when the cluster does not answer', async () => {
      mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => cb(new Error('connection refused')));
      const { ctx, summary } = await run();
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
      expect(summary).toContain('Could not check');
    });
  });

  // Backstage shows step names as they are, without filling in parameters.
  it('has no placeholders in the step names of its template', () => {
    const template = fs.readFileSync(
      path.resolve(__dirname, '../../../../../../catalog/templates/decommission-service/template.yaml'),
      'utf8',
    );
    const names = [...template.matchAll(/^ {6}name: (.+)$/gm)].map(m => m[1]);
    expect(names.length).toBeGreaterThan(1);
    expect(names.filter(n => n.includes('${{'))).toEqual([]);
  });

  describe('LiteLLM key revocation', () => {
    const saved = { ...process.env };
    afterEach(() => { process.env = { ...saved }; });

    it('revokes the key named by the litellm-virtual-key-id annotation', async () => {
      process.env.LITELLM_MASTER_KEY = 'mk';
      process.env.LITELLM_BASE_URL = 'http://litellm.test';
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
      const fetchMock = mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: { 'backstage.io/litellm-virtual-key-id': 'tok_abc' } } } },
        { ok: true, status: 204 }, // unregister
        { ok: true, status: 200, json: { info: { key_alias: 'payments-api' } } }, // /key/info
        { ok: true, status: 200, json: { deleted_keys: ['tok_abc'] } }, // /key/delete
      ]);
      const { ctx } = makeCtx({ entityRef: 'component:default/payments-api', action: 'archive', confirmationText: 'payments-api' });
      await action.handler(ctx);
      expect(fetchMock.mock.calls[2][0]).toBe('http://litellm.test/key/info?key=tok_abc');
      const [url, init] = fetchMock.mock.calls[3];
      expect(url).toBe('http://litellm.test/key/delete');
      expect(JSON.parse(init.body)).toEqual({ keys: ['tok_abc'] });
      expect(init.headers.Authorization).toBe('Bearer mk');
      expect(ctx.logger.info).toHaveBeenCalledWith('Revoked LiteLLM key tok_abc');
    });

    it('warns but does not fail when the key cannot be revoked', async () => {
      process.env.LITELLM_MASTER_KEY = 'mk';
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
      mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: { 'backstage.io/litellm-virtual-key-id': 'tok_abc' } } } },
        { ok: true, status: 204 },
        { ok: true, status: 200, json: { info: { key_alias: 'payments-api' } } },
        { ok: false, status: 500, json: {} },
      ]);
      const { ctx } = makeCtx({ entityRef: 'component:default/payments-api', action: 'archive', confirmationText: 'payments-api' });
      await expect(action.handler(ctx)).resolves.toBeUndefined();
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Could not revoke LiteLLM key tok_abc (LiteLLM /key/delete returned HTTP 500)'));
    });

    it("refuses to revoke a key whose alias is another service's", async () => {
      process.env.LITELLM_MASTER_KEY = 'mk';
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
      const fetchMock = mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: { 'backstage.io/litellm-virtual-key-id': 'tok_other' } } } },
        { ok: true, status: 204 },
        { ok: true, status: 200, json: { info: { key_alias: 'checkout' } } },
      ]);
      const { ctx } = makeCtx({ entityRef: 'component:default/payments-api', action: 'archive', confirmationText: 'payments-api' });
      await action.handler(ctx);
      expect(fetchMock).toHaveBeenCalledTimes(3); // no /key/delete
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('key does not belong to this service'));
    });

    it('reports a 404 from LiteLLM instead of treating it as revoked', async () => {
      process.env.LITELLM_MASTER_KEY = 'mk';
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
      mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: { 'backstage.io/litellm-virtual-key-id': 'tok_abc' } } } },
        { ok: true, status: 204 },
        { ok: false, status: 404, json: {} },
      ]);
      const { ctx } = makeCtx({ entityRef: 'component:default/payments-api', action: 'archive', confirmationText: 'payments-api' });
      await action.handler(ctx);
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('LiteLLM /key/info returned HTTP 404'));
    });

    it('does not revoke for an entity outside component:default, even with a matching name', async () => {
      process.env.LITELLM_MASTER_KEY = 'mk';
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
      const fetchMock = mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: { 'backstage.io/litellm-virtual-key-id': 'tok_abc' } } } },
        { ok: true, status: 204 },
      ]);
      const { ctx } = makeCtx({ entityRef: 'component:team-x/payments-api', action: 'archive', confirmationText: 'payments-api' });
      await action.handler(ctx);
      expect(fetchMock).toHaveBeenCalledTimes(2); // LiteLLM never called
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('only component:default/<name> entities'));
    });

    it('does not call LiteLLM for a service without a key', async () => {
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
      const fetchMock = mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: {} } } },
        { ok: true, status: 204 },
      ]);
      const { ctx } = makeCtx({ entityRef: 'component:default/payments-api', action: 'archive', confirmationText: 'payments-api' });
      await action.handler(ctx);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('treats a 404 on catalog unregister as success (entity already gone)', async () => {
    mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    const fetchMock = mockFetchSequence([
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: {} } } },
      { ok: false, status: 404, text: 'not found' },
    ]);
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await expect(action.handler(ctx)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws when catalog unregister fails with a non-404 error', async () => {
    mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    mockFetchSequence([
      { ok: true, json: { metadata: { uid: 'uid-1', annotations: {} } } },
      { ok: false, status: 500, text: 'db error' },
    ]);
    const { ctx } = makeCtx({
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    });
    await expect(action.handler(ctx)).rejects.toThrow(/Failed to unregister entity/);
  });
  // project-slug is written by whoever controls the entity's catalog-info.yaml,
  // so it decides nothing on its own: it must agree with where the entity was
  // registered from before a repo is archived or deleted.
  describe('GitHub repo verification', () => {
    const input = {
      entityRef: 'component:default/payments-api',
      action: 'delete',
      confirmationText: 'payments-api',
      platformRepo: 'acme/platform',
    };
    const entity = (annotations: Record<string, string>) => ({
      ok: true,
      json: { metadata: { uid: 'uid-1', annotations } },
    });

    beforeEach(() => {
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    });

    it('refuses when project-slug names a different repo than the one the entity was registered from', async () => {
      const fetchMock = mockFetchSequence([
        entity({
          'github.com/project-slug': 'acme/billing',
          'backstage.io/managed-by-location': 'url:https://github.com/acme/payments-api/blob/main/catalog-info.yaml',
        }),
      ]);
      const { ctx } = makeCtx(input);
      await expect(action.handler(ctx)).rejects.toThrow(
        /project-slug acme\/billing does not match acme\/payments-api/,
      );
      // Only the entity lookup ran: no GitHub call, no unregister, no listing.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each(['acme', 'acme/payments-api/extra', '../payments-api', 'acme/pay ments'])(
      'refuses a project-slug that is not owner/repo (%s)',
      async slug => {
        const fetchMock = mockFetchSequence([
          entity({ 'github.com/project-slug': slug, 'backstage.io/managed-by-location': 'file:/test-suites/payments-api/catalog-info.yaml' }),
        ]);
        const { ctx } = makeCtx(input);
        await expect(action.handler(ctx)).rejects.toThrow(/is not a valid owner\/repo/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['a non-GitHub URL', { 'backstage.io/managed-by-location': 'url:https://gitlab.com/acme/payments-api/-/blob/main/catalog-info.yaml' }],
      ['no location', {}],
    ])('refuses when the entity was registered from %s', async (_label, location) => {
      const fetchMock = mockFetchSequence([entity({ 'github.com/project-slug': 'acme/payments-api', ...location })]);
      const { ctx } = makeCtx(input);
      await expect(action.handler(ctx)).rejects.toThrow(/Cannot verify that acme\/payments-api belongs to/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('never touches the platform repo, but still unregisters the entity', async () => {
      const fetchMock = mockFetchSequence([
        entity({
          'github.com/project-slug': 'Acme/Platform',
          'backstage.io/managed-by-location': 'file:/catalog/services/payments-api/catalog-info.yaml',
        }),
        { ok: true, status: 204 }, // unregister
        { ok: true, json: { tree: [] } }, // GitOps listing
      ]);
      const { ctx, outputs } = makeCtx(input);
      await action.handler(ctx);
      const urls = fetchMock.mock.calls.map(c => String(c[0]));
      expect(urls.some(u => u.startsWith('https://api.github.com/repos/Acme/Platform') && !u.includes('/git/trees/'))).toBe(false);
      expect(urls).toContain('http://catalog.internal/api/catalog/entities/by-uid/uid-1');
      expect((ctx.logger.warn as jest.Mock).mock.calls.some(c => String(c[0]).includes('is the platform repo'))).toBe(true);
      expect(outputs.summary).toContain('no GitHub repo');
    });

    // The catalog normalises a location URL before reading it, so the check
    // must compare the normalised repo, not the first two raw path segments.
    it.each([
      'url:https://github.com/acme/payments-api/../../evil/repo/blob/main/catalog-info.yaml',
      'url:https://github.com/acme/payments-api/%2e%2e/%2e%2e/evil/repo/blob/main/catalog-info.yaml',
      'url:https://github.com/acme/payments-api\\..\\..\\evil/repo/blob/main/catalog-info.yaml',
      'url:https://user@github.com/acme/payments-api/blob/main/catalog-info.yaml',
      'url:http://github.com/acme/payments-api/blob/main/catalog-info.yaml',
      'url:https://github.com.evil.example/acme/payments-api/blob/main/catalog-info.yaml',
      // URL keeps %2f encoded, so these look normalised; a reader that
      // decodes the path would still climb out to evil/repo.
      'url:https://github.com/acme/payments-api/..%2f..%2fevil/repo/blob/main/catalog-info.yaml',
      'url:https://github.com/acme/payments-api/blob/main/..%2f..%2f..%2f..%2fevil/repo/contents/catalog-info.yaml',
      // Not the shape of a file in a repo.
      'url:https://github.com/acme/payments-api',
      'url:https://github.com/acme/payments-api/blob/main/catalog-info.yaml?ref=evil',
      'url:https://github.com/acme/payments-api/blob/main/catalog-info.yaml#x',
    ])('refuses a GitHub location that is not in plain normalised form (%s)', async location => {
      const fetchMock = mockFetchSequence([
        entity({ 'github.com/project-slug': 'acme/payments-api', 'backstage.io/managed-by-location': location }),
      ]);
      const { ctx } = makeCtx(input);
      await expect(action.handler(ctx)).rejects.toThrow(/Cannot verify that acme\/payments-api belongs to/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // Only the test-suites committed to the platform repo legitimately carry
    // another repo's slug in a file: entity. /catalog/scaffolded is written by
    // the backend from template input, so it proves nothing.
    it.each([
      'file:/catalog/scaffolded/payments-api/catalog-info.yaml',
      'file:/catalog/ml-experiments/payments-api/catalog-info.yaml',
      'file:/test-suites/../catalog/scaffolded/payments-api/catalog-info.yaml',
    ])('refuses a non-platform slug from a file: location outside /test-suites (%s)', async location => {
      const fetchMock = mockFetchSequence([
        entity({ 'github.com/project-slug': 'acme/payments-api', 'backstage.io/managed-by-location': location }),
      ]);
      const { ctx } = makeCtx(input);
      await expect(action.handler(ctx)).rejects.toThrow(/Cannot verify that acme\/payments-api belongs to/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('trusts project-slug for a test suite committed to the platform repo', async () => {
      const fetchMock = mockFetchSequence([
        entity({
          'github.com/project-slug': 'acme/payments-api',
          'backstage.io/managed-by-location': 'file:/test-suites/payments-api/catalog-info.yaml',
        }),
        { ok: true, status: 204 }, // DELETE repo
        { ok: true, status: 204 }, // unregister
        { ok: true, json: { tree: [] } }, // GitOps listing
      ]);
      const { ctx } = makeCtx(input);
      await action.handler(ctx);
      expect(fetchMock.mock.calls[1][0]).toBe('https://api.github.com/repos/acme/payments-api');
      expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
    });

    it('matches the registration repo case-insensitively, as GitHub does', async () => {
      const fetchMock = mockFetchSequence([
        entity({
          'github.com/project-slug': 'Acme/Payments-API',
          'backstage.io/managed-by-location': 'url:https://github.com/acme/payments-api/tree/main/catalog-info.yaml',
        }),
        { ok: true, status: 204 }, // DELETE repo
        { ok: true, status: 204 }, // unregister
        { ok: true, json: { tree: [] } }, // GitOps listing
      ]);
      const { ctx } = makeCtx(input);
      await action.handler(ctx);
      expect(fetchMock.mock.calls[1][0]).toBe('https://api.github.com/repos/Acme/Payments-API');
    });
  });

  describe('GitOps file listing (platformRepo)', () => {
    const input = {
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
      platformRepo: 'acme/platform',
    };

    beforeEach(() => {
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    });

    // Regression: decommission used to stop at the catalog, so services/<name>/
    // stayed in the platform repo and the ApplicationSet kept deploying it.
    it('outputs only the blobs under services/<name>/ for the removal PR', async () => {
      const fetchMock = mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: {} } } },
        { ok: true, status: 204 }, // unregister
        {
          ok: true,
          json: {
            tree: [
              { path: 'services/payments-api', type: 'tree' },
              { path: 'services/payments-api/helm-values-local.yaml', type: 'blob' },
              { path: 'services/payments-api/claims/bucket.yaml', type: 'blob' },
              { path: 'services/payments-api-v2/helm-values-local.yaml', type: 'blob' },
              { path: 'services/hello-service/helm-values-local.yaml', type: 'blob' },
            ],
          },
        },
      ]);
      const { ctx, outputs } = makeCtx(input);
      await action.handler(ctx);

      expect(fetchMock.mock.calls[2][0]).toBe(
        'https://api.github.com/repos/acme/platform/git/trees/HEAD?recursive=1',
      );
      expect(outputs.gitopsFiles).toEqual([
        'services/payments-api/helm-values-local.yaml',
        'services/payments-api/claims/bucket.yaml',
      ]);
      expect(outputs.summary).toContain('removing services/payments-api/');
    });

    it('does not fail the decommission when the platform repo cannot be listed', async () => {
      mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: {} } } },
        { ok: true, status: 204 },
        { ok: false, status: 404 },
      ]);
      const { ctx, outputs } = makeCtx(input);
      await action.handler(ctx);

      expect(outputs.gitopsFiles).toEqual([]);
      expect(outputs.summary).not.toContain('removing services/');
      expect((ctx.logger.warn as jest.Mock).mock.calls.some(c => String(c[0]).includes('Remove it manually'))).toBe(true);
    });

    it('strips every idp / idp-* topic, including idp-app', async () => {
      const fetchMock = mockFetchSequence([
        { ok: true, json: { metadata: { uid: 'uid-1', annotations: REPO_ANNOTATIONS } } },
        { ok: true, status: 200 }, // PATCH archive
        { ok: true, json: { names: ['idp', 'idp-app', 'idp-service', 'idpx', 'payments'] } },
        { ok: true, status: 200 }, // PUT topics
        { ok: true, status: 204 }, // unregister
        { ok: true, json: { tree: [] } },
      ]);
      const { ctx } = makeCtx(input);
      await action.handler(ctx);
      expect(JSON.parse(fetchMock.mock.calls[3][1].body).names).toEqual(['idpx', 'payments']);
    });
  });
  describe('catalog location cleanup', () => {
    const origin = 'url:https://github.com/acme/payments-api/tree/main/catalog-info.yaml';
    const entityWithOrigin = {
      ok: true,
      json: {
        metadata: {
          uid: 'uid-1',
          annotations: { 'backstage.io/managed-by-origin-location': origin },
        },
      },
    };
    const input = {
      entityRef: 'component:default/payments-api',
      action: 'archive',
      confirmationText: 'payments-api',
    };

    beforeEach(() => {
      mockGetEntityByName.mockResolvedValue({ spec: { memberOf: ['group:default/platform-team'] } });
    });

    // Regression: only the entity used to be deleted. Its catalog:register
    // location survived, and the archived repo still serves catalog-info.yaml,
    // so the next refresh put the decommissioned service straight back.
    it('deletes the catalog:register location that owns the entity', async () => {
      const fetchMock = mockFetchSequence([
        entityWithOrigin,
        {
          ok: true,
          json: [
            { data: { id: 'loc-other', type: 'url', target: 'https://github.com/acme/other/tree/main/catalog-info.yaml' } },
            { data: { id: 'loc-1', type: 'url', target: 'https://github.com/acme/payments-api/tree/main/catalog-info.yaml' } },
          ],
        },
        { ok: true, status: 204 }, // DELETE location
        { ok: true, status: 204 }, // unregister entity
      ]);
      const { ctx } = makeCtx(input);
      await action.handler(ctx);

      expect(fetchMock.mock.calls[1][0]).toBe('http://catalog.internal/api/catalog/locations');
      expect(fetchMock.mock.calls[2][0]).toBe('http://catalog.internal/api/catalog/locations/loc-1');
      expect(fetchMock.mock.calls[2][1].method).toBe('DELETE');
      expect(fetchMock.mock.calls[3][0]).toBe('http://catalog.internal/api/catalog/entities/by-uid/uid-1');
    });

    it('leaves provider-managed entities to the provider (no matching location)', async () => {
      const fetchMock = mockFetchSequence([
        entityWithOrigin,
        { ok: true, json: [] }, // discovery-provider locations are not listed
        { ok: true, status: 204 }, // unregister entity
      ]);
      const { ctx } = makeCtx(input);
      await action.handler(ctx);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls.some(c => c[1]?.method === 'DELETE' && String(c[0]).includes('/locations/'))).toBe(false);
    });

    it('fails loudly rather than leaving an entity that will come back', async () => {
      mockFetchSequence([
        entityWithOrigin,
        { ok: true, json: [{ data: { id: 'loc-1', type: 'url', target: origin.slice(4) } }] },
        { ok: false, status: 500, text: 'db error' },
      ]);
      const { ctx } = makeCtx(input);
      await expect(action.handler(ctx)).rejects.toThrow(/Failed to delete catalog location/);
    });
  });
});
