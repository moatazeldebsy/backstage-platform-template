import type { ActionContext } from '@backstage/plugin-scaffolder-node';

// Both exec (promisified for isHelmReleaseDeployed) and execFile (promisified
// for every other kubectl/helm call) come from 'child_process' in the module
// under test, so both callback-style mocks are needed.
const mockExec = jest.fn();
const mockExecFile = jest.fn();
jest.mock('child_process', () => ({
  exec: (...args: any[]) => mockExec(...args),
  execFile: (...args: any[]) => mockExecFile(...args),
}));

const mockEnsureKubeconfig = jest.fn();
jest.mock('../kubeconfig', () => ({
  ensureKubeconfig: (...args: any[]) => mockEnsureKubeconfig(...args),
  kubeEnv: {},
}));

const mockWriteSecureTempFile = jest.fn();
const mockCleanupSecureTempDir = jest.fn();
jest.mock('../secureTempFile', () => ({
  writeSecureTempFile: (...args: any[]) => mockWriteSecureTempFile(...args),
  cleanupSecureTempDir: (...args: any[]) => mockCleanupSecureTempDir(...args),
}));

const mockApplyAgentToken = jest.fn();
const mockSignAgentToken = jest.fn();
jest.mock('../agentToken', () => ({
  ...jest.requireActual('../agentToken'),
  applyAgentToken: (...args: any[]) => mockApplyAgentToken(...args),
  signAgentToken: (...args: any[]) => mockSignAgentToken(...args),
}));

import { buildContractAgentYaml, createSetupContractTestingAction } from '../idpSetupContractTesting';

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

/** `helm status ... || echo "{}"` — a not-deployed release by default. */
function mockHelmStatus(deployed: boolean) {
  mockExec.mockImplementation((_cmd: string, _opts: any, cb: any) =>
    cb(null, { stdout: deployed ? JSON.stringify({ info: { status: 'deployed' } }) : '{}', stderr: '' }),
  );
}

function succeedAllExecFile() {
  mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: any) => cb(null, { stdout: '', stderr: '' }));
}

/** The MCP server's SSE-shaped response, wrapping a JSON-stringified tool result. */
function mcpSseResponse(result: Record<string, unknown>) {
  return `event: message\ndata: ${JSON.stringify({ result: { content: [{ text: JSON.stringify(result) }] } })}\n\n`;
}

/** Requests the fake gateway received, in order. */
let gatewayCalls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

function mockHealthAndFetch(opts: {
  healthOk: boolean;
  mcpResult?: Record<string, unknown>;
  /** Replaces the gateway's answer to one method. */
  answer?: Record<string, () => unknown>;
}) {
  gatewayCalls = [];
  const reply = (text: string, status = 200, headers = {}) => ({
    ok: status < 400, status, headers: new Headers(headers), text: async () => text,
  });
  global.fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
    if (String(url).endsWith('/healthz')) {
      if (!opts.healthOk) throw new Error('not ready');
      return reply('');
    }
    const body = JSON.parse(init.body);
    gatewayCalls.push({ url: String(url), headers: init.headers, body });
    const custom = opts.answer?.[body.method];
    if (custom) return custom();
    if (body.method === 'initialize') {
      return reply('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', 200, { 'mcp-session-id': 'session-1' });
    }
    if (body.method === 'notifications/initialized') return reply('', 202);
    return reply(mcpSseResponse(opts.mcpResult ?? {}));
  }) as unknown as typeof fetch;
}

const answer = (status: number, text = '') => () => ({
  ok: status < 400, status, headers: new Headers(), text: async () => text,
});

describe('idp:setup-contract-testing', () => {
  const action = createSetupContractTestingAction();

  beforeEach(() => {
    mockExec.mockReset();
    mockExecFile.mockReset();
    mockApplyAgentToken.mockReset().mockResolvedValue(undefined);
    mockSignAgentToken.mockReset().mockReturnValue('signed-token');
    delete process.env.AI_GATEWAY_BASE_URL;
    mockEnsureKubeconfig.mockReset().mockResolvedValue(undefined);
    mockWriteSecureTempFile.mockReset().mockImplementation(async (_prefix: string, filename: string, contents: string) => ({
      dir: `/tmp/mock-${filename}`,
      filePath: `/tmp/mock-${filename}/${filename}`,
      __contents: contents,
    }));
    mockCleanupSecureTempDir.mockReset().mockResolvedValue(undefined);
  });

  it('bootstraps the kubeconfig and wraps a cluster-unreachable failure', async () => {
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
      if (args[0] === 'cluster-info') return cb(new Error('connection refused'));
      return cb(null, { stdout: '', stderr: '' });
    });
    const { ctx } = makeCtx({ targetService: 'hello-service' });
    await expect(action.handler(ctx)).rejects.toThrow('Cannot reach the Kubernetes cluster: connection refused');
    expect(mockEnsureKubeconfig).toHaveBeenCalledTimes(1);
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('skips the Helm install when skipDeploy is true, even if not already deployed', async () => {
    succeedAllExecFile();
    mockHelmStatus(false);
    mockHealthAndFetch({ healthOk: true, mcpResult: {} });
    const { ctx } = makeCtx({ targetService: 'hello-service', skipDeploy: true });
    await action.handler(ctx);

    const helmCall = mockExecFile.mock.calls.find(c => c[0] === 'helm');
    expect(helmCall).toBeUndefined();
  });

  it('skips the Helm install when the release is already deployed', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true, mcpResult: {} });
    const { ctx } = makeCtx({ targetService: 'hello-service' });
    await action.handler(ctx);

    const helmCall = mockExecFile.mock.calls.find(c => c[0] === 'helm');
    expect(helmCall).toBeUndefined();
  });

  it('installs via helm with an args array (not a shell string) when not already deployed', async () => {
    succeedAllExecFile();
    mockHelmStatus(false);
    mockHealthAndFetch({ healthOk: true, mcpResult: {} });
    const { ctx } = makeCtx({ targetService: 'hello-service' });
    await action.handler(ctx);

    const helmCall = mockExecFile.mock.calls.find(c => c[0] === 'helm');
    expect(helmCall).toBeDefined();
    expect(helmCall![1]).toEqual([
      'upgrade', '--install', 'contract-mcp-server', '/helm/service-template',
      '--namespace', 'services-dev', '--create-namespace',
      '--values', '/tmp/mock-values.yaml/values.yaml',
      '--wait', '--timeout', '120s',
    ]);
    expect(mockCleanupSecureTempDir).toHaveBeenCalledWith('/tmp/mock-values.yaml');
  });

  it('applies the contract-assistant Agent CRD via execFile with an args array', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true, mcpResult: {} });
    const { ctx } = makeCtx({ targetService: 'hello-service' });
    await action.handler(ctx);

    const applyCall = mockExecFile.mock.calls.find(c => c[0] === 'kubectl' && c[1][0] === 'apply');
    expect(applyCall![1]).toEqual(['apply', '-f', '/tmp/mock-agent.yaml/agent.yaml']);
    expect(mockCleanupSecureTempDir).toHaveBeenCalledWith('/tmp/mock-agent.yaml');
  });

  it('registers the discovered contract and reports its paths', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({
      healthOk: true,
      mcpResult: { discovered: true, version: '1.2.0', paths: ['/health', '/api/greet'] },
    });
    const { ctx, outputs } = makeCtx({ targetService: 'hello-service' });
    await action.handler(ctx);

    expect(outputs.contractRegistered).toBe('true');
    expect(JSON.parse(outputs.discoveredPaths as string)).toEqual(['/health', '/api/greet']);
  });

  it('reports contractRegistered=false when discovery finds nothing, without throwing', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true, mcpResult: { discovered: false } });
    const { ctx, outputs } = makeCtx({ targetService: 'hello-service' });
    await action.handler(ctx);

    expect(outputs.contractRegistered).toBe('false');
    expect(JSON.parse(outputs.discoveredPaths as string)).toEqual([]);
  });

  it('skips contract registration entirely when the health check never succeeds', async () => {
    jest.useFakeTimers({ legacyFakeTimers: false });
    try {
      succeedAllExecFile();
      mockHelmStatus(true);
      mockHealthAndFetch({ healthOk: false });
      const { ctx, outputs } = makeCtx({ targetService: 'hello-service' });

      // Step the fake clock until the handler settles instead of one fixed
      // jump. A single 65s advance flaked: the backoff sleeps are jittered
      // with Math.random, so the loop can end up to ~66s after it starts
      // (60s deadline + a 5s × 1.2 sleep), and the handler also has to get
      // through several awaited steps before the loop computes its deadline.
      // Either way a timer was left pending and the test hit Jest's 15s.
      let settled = false;
      const pending = action.handler(ctx).finally(() => { settled = true; });
      for (let i = 0; i < 180 && !settled; i++) {
        await jest.advanceTimersByTimeAsync(1_000);
      }
      await pending;

      expect(outputs.contractRegistered).toBe('false');
      expect((ctx.logger.warn as jest.Mock).mock.calls.some(c => String(c[0]).includes('health check timed out'))).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  }, 15_000);

  it('reports the MCP server and agent URLs in the output', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true, mcpResult: {} });
    const { ctx, outputs } = makeCtx({ targetService: 'hello-service' });
    await action.handler(ctx);

    expect(outputs.contractServerUrl).toBe('http://contract-mcp-server.idp.local');
    expect(outputs.agentUrl).toBe('http://kagent.idp.local');
  });

  const warnings = (ctx: any) => (ctx.logger.warn as jest.Mock).mock.calls.map(c => String(c[0])).join('\n');

  it('calls the tool through the AI Gateway with a short-lived token for that tool alone', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true, mcpResult: { discovered: true, version: '1', paths: [] } });
    await action.handler(makeCtx({ targetService: 'hello-service', targetPort: 8080 }).ctx);

    expect(mockSignAgentToken).toHaveBeenCalledTimes(1);
    const [sub, tools, ttl] = mockSignAgentToken.mock.calls[0];
    // Not a name an Agent or an app can have.
    expect(sub).not.toMatch(/^[a-z0-9-]+$/);
    expect(tools).toEqual(['fetch_service_contract']);
    expect(ttl).toBeLessThanOrEqual(600);

    expect(gatewayCalls.map(c => c.body.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    for (const call of gatewayCalls) {
      expect(call.url).toBe('http://ai-gateway.idp.local/mcp');
      expect(call.headers.Authorization).toBe('Bearer signed-token');
    }
    expect(gatewayCalls.map(c => c.headers['Mcp-Session-Id'])).toEqual([undefined, 'session-1', 'session-1']);
    expect(gatewayCalls[2].body.params).toEqual({
      name: 'fetch_service_contract',
      arguments: { service_name: 'hello-service', namespace: 'services-dev', port: 8080 },
    });
  });

  it('uses AI_GATEWAY_BASE_URL when it is set', async () => {
    process.env.AI_GATEWAY_BASE_URL = 'http://gateway.example:3000';
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true });
    await action.handler(makeCtx({ targetService: 'hello-service' }).ctx);
    expect(gatewayCalls[0].url).toBe('http://gateway.example:3000/mcp');
  });

  it.each<[string, Record<string, () => unknown>, RegExp]>([
    ['a refused token', { initialize: answer(401) }, /initialize.*HTTP 401/],
    ['an unreachable gateway', { initialize: () => { throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }); } }, /initialize.*ECONNREFUSED/],
    ['a tool the gateway refuses', { 'tools/call': answer(400, '{"error":{"message":"Unknown tool: x"}}') }, /tools\/call.*HTTP 400.*Unknown tool: x/],
    ['an error in the answer', { 'tools/call': answer(200, 'data: {"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"Unknown tool"}}') }, /Unknown tool/],
    ['a tool that fails', { 'tools/call': answer(200, 'data: {"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"text":"bad spec"}]}}') }, /bad spec/],
    ['a service without a spec', { 'tools/call': answer(200, '{"jsonrpc":"2.0","id":2,"result":{"content":[{"text":"No OpenAPI spec found at http://x"}]}}') }, /No OpenAPI spec found/],
    ['an answer that is not MCP', { 'tools/call': answer(200, '<html>') }, /tools\/call.*no result/],
  ])('warns, and says why, on %s', async (_label, gateway, reason) => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true, answer: gateway });
    const { ctx, outputs } = makeCtx({ targetService: 'hello-service' });
    await action.handler(ctx);
    expect(outputs.contractRegistered).toBe('false');
    expect(warnings(ctx)).toMatch(reason);
    expect(warnings(ctx)).not.toContain('signed-token');
  });

  it('writes the contract-assistant token, for exactly its tools, before the agent', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true });
    const applied = () => mockExecFile.mock.calls.some(c => c[1][0] === 'apply');
    mockApplyAgentToken.mockImplementation(async () => expect(applied()).toBe(false));
    await action.handler(makeCtx({ targetService: 'hello-service' }).ctx);

    const toolNames = buildContractAgentYaml().split('toolNames:\n')[1].trim().split(/\s*- /).filter(Boolean);
    expect(toolNames).toContain('fetch_service_contract');
    expect(mockApplyAgentToken).toHaveBeenCalledWith(
      'contract-assistant', toolNames, 'kagent',
    );
    expect(applied()).toBe(true);
  });

  it('applies no agent when its token cannot be issued', async () => {
    succeedAllExecFile();
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true });
    mockApplyAgentToken.mockRejectedValue(new Error('AGENT_TOKEN_SIGNING_KEY is not set'));
    await expect(action.handler(makeCtx({ targetService: 'x' }).ctx)).rejects.toThrow(/AGENT_TOKEN_SIGNING_KEY/);
    expect(mockExecFile.mock.calls.some(c => c[1][0] === 'apply')).toBe(false);
  });

  // bootstrap-ai.sh deploys it with more tools.
  it('leaves an existing contract-assistant and its token alone', async () => {
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) =>
      cb(null, { stdout: args[0] === 'get' ? 'agent.kagent.dev/contract-assistant\n' : '', stderr: '' }),
    );
    mockHelmStatus(true);
    mockHealthAndFetch({ healthOk: true });
    await action.handler(makeCtx({ targetService: 'hello-service' }).ctx);
    expect(mockApplyAgentToken).not.toHaveBeenCalled();
    expect(mockExecFile.mock.calls.some(c => c[1][0] === 'apply')).toBe(false);
  });

  it('gives the server it installs the secret the gateway sends', async () => {
    succeedAllExecFile();
    mockHelmStatus(false);
    mockHealthAndFetch({ healthOk: true });
    await action.handler(makeCtx({ targetService: 'hello-service' }).ctx);
    expect(mockWriteSecureTempFile.mock.calls.find(c => c[1] === 'values.yaml')![2]).toContain(`
  - name: MCP_GATEWAY_TOKEN
    valueFrom:
      secretKeyRef:
        name: mcp-gateway-auth
        key: MCP_GATEWAY_TOKEN
        optional: true
`);
  });
});
