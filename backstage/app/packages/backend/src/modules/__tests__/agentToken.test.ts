import { execFileSync } from 'child_process';
import { createHash, generateKeyPairSync, verify } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockExecFile = jest.fn();
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: (...args: any[]) => mockExecFile(...args),
}));

jest.mock('../kubeconfig', () => ({ ensureKubeconfig: jest.fn(), kubeEnv: {} }));

const mockWriteSecureTempFile = jest.fn();
const mockCleanupSecureTempDir = jest.fn();
jest.mock('../secureTempFile', () => ({
  writeSecureTempFile: (...args: any[]) => mockWriteSecureTempFile(...args),
  cleanupSecureTempDir: (...args: any[]) => mockCleanupSecureTempDir(...args),
}));

import {
  agentTokenExists,
  applyAgentToken,
  assertAgentNameFree,
  assertNoAgentToken,
  PLATFORM_AGENTS,
  redactTokens,
  signAgentToken,
} from '../agentToken';

const REPO = path.resolve(__dirname, '../../../../../../..');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const KID = createHash('sha256')
  .update(publicKey.export({ type: 'spki', format: 'der' }))
  .digest('hex')
  .slice(0, 16);

/** The `authorization` value, still base64, in the Secret that was written. */
const writtenData = () => /\ndata:\n {2}authorization: (\S+)\n$/.exec(mockWriteSecureTempFile.mock.calls[0][2])![1];

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
const ORIGINAL_ENV = process.env;

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV, AGENT_TOKEN_SIGNING_KEY: Buffer.from(PEM).toString('base64') };
  mockExecFile.mockReset().mockImplementation((_cmd, _args, _opts, cb) => cb(null, { stdout: '', stderr: '' }));
  mockWriteSecureTempFile.mockReset().mockResolvedValue({ dir: '/tmp/d', filePath: '/tmp/d/secret.yaml' });
  mockCleanupSecureTempDir.mockReset().mockResolvedValue(undefined);
});
afterAll(() => {
  process.env = ORIGINAL_ENV;
});

describe('signAgentToken', () => {
  it('signs exactly the claims the gateway checks', () => {
    const token = signAgentToken('my-agent', ['b_tool', 'a_tool']);
    const [header, claims, signature] = token.split('.');

    expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT', kid: KID });
    const { iat, exp, jti, ...rest } = decode(claims);
    expect(rest).toEqual({ iss: 'idp-platform', aud: 'ai-gateway', sub: 'my-agent', tools: ['b_tool', 'a_tool'] });
    expect(Math.abs(iat - Date.now() / 1000)).toBeLessThan(60);
    expect(exp - iat).toBe(365 * 24 * 3600);
    expect(jti).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('takes a shorter lifetime', () => {
    const { iat, exp } = decode(signAgentToken('x', [], 300).split('.')[1]);
    expect(exp - iat).toBe(300);
  });

  it('throws without a key', () => {
    delete process.env.AGENT_TOKEN_SIGNING_KEY;
    expect(() => signAgentToken('my-agent', [])).toThrow(/AGENT_TOKEN_SIGNING_KEY is not set/);
  });

  it('throws on an unusable key without printing it', () => {
    process.env.AGENT_TOKEN_SIGNING_KEY = 'c2VjcmV0LXZhbHVl';
    expect(() => signAgentToken('my-agent', [])).toThrow(
      /^AGENT_TOKEN_SIGNING_KEY is not a base64-encoded RSA private key \(PEM\)\.$/,
    );
  });

  it.each([['a string', 'a_tool'], ['a map', { a_tool: true }], ['a list with a non-string', ['a_tool', 1]], ['nothing', undefined]])(
    'refuses %s as tools',
    (_label, tools) => {
      expect(() => signAgentToken('my-agent', tools as any)).toThrow(/tools must be a list of names/);
    },
  );

  it('never signs for kagent-controller', () => {
    expect(() => signAgentToken('kagent-controller', [])).toThrow(/reserved/);
  });

  // bootstrap-ai.sh decides with agent_token_stale whether to reissue a token.
  it('agrees with scripts/agent-token.sh', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-token-'));
    try {
      const key = path.join(dir, 'private.pem');
      fs.writeFileSync(key, PEM, { mode: 0o600 });
      const tools = ['catalog_search', 'get_service_metrics'];
      const bash = (script: string, ...args: string[]) =>
        execFileSync('bash', ['-c', `source "$1" && shift && ${script}`, 'bash', './scripts/agent-token.sh', ...args], {
          cwd: REPO,
          encoding: 'utf8',
        }).trim();

      const theirs = bash('agent_token_sign "$1" "$2" "$3"', key, 'my-agent', JSON.stringify(tools)).split('.');
      const token = signAgentToken('my-agent', tools);
      const ours = token.split('.');

      expect(decode(ours[0])).toEqual(decode(theirs[0]));
      const { jti: ourId, iat: ourIat, exp: ourExp, ...ourClaims } = decode(ours[1]);
      const { jti: theirId, iat: theirIat, exp: theirExp, ...theirClaims } = decode(theirs[1]);
      expect(ourClaims).toEqual(theirClaims);
      expect(ourExp - ourIat).toBe(theirExp - theirIat);
      expect(typeof ourId).toBe(typeof theirId);

      const stale = 'if agent_token_stale "$1" my-agent "$2" "$3"; then echo stale; else echo fresh; fi';
      expect(bash(stale, token, JSON.stringify(tools), key)).toBe('fresh');
      expect(bash(stale, token, '["catalog_search"]', key)).toBe('stale');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('applyAgentToken', () => {
  it('writes the Secret the Agent reads', async () => {
    await applyAgentToken('my-agent', ['a_tool'], 'kagent');

    const secret = mockWriteSecureTempFile.mock.calls[0][2];
    expect(secret).toContain('kind: Secret\n');
    expect(secret).toContain('  name: my-agent-gateway-token\n  namespace: kagent\n');
    // --destroy in bootstrap-ai.sh finds the Secret by this label.
    expect(secret).toContain('  labels:\n    idp.io/gateway-auth: "true"\n');
    const value = Buffer.from(writtenData(), 'base64').toString();
    expect(value).toMatch(/^Bearer /);
    expect(decode(value.split('.')[1])).toMatchObject({ sub: 'my-agent', tools: ['a_tool'] });
    expect(mockExecFile.mock.calls[0][1]).toEqual(['create', '-f', '/tmp/d/secret.yaml']);
    expect(mockCleanupSecureTempDir).toHaveBeenCalledWith('/tmp/d');
  });

  // Kubernetes then deletes the Secret together with the Agent. Backstage can't.
  it('makes the Agent own its Secret', async () => {
    await applyAgentToken('my-agent', [], 'kagent', '979a3955-30b5-4d4a-9b54-e0406632e8a3');
    expect(mockWriteSecureTempFile.mock.calls[0][2]).toContain(
      `  ownerReferences:
    - apiVersion: kagent.dev/v1alpha2
      kind: Agent
      name: my-agent
      uid: 979a3955-30b5-4d4a-9b54-e0406632e8a3
`,
    );
  });

  it('refuses an owner uid that is not a UUID', async () => {
    await expect(applyAgentToken('my-agent', [], 'kagent', 'x\n  y: z')).rejects.toThrow(/uid/);
    expect(mockWriteSecureTempFile).not.toHaveBeenCalled();
  });

  // Agents and apps can share a name; approvals and the audit log go by sub.
  it('names an app apart from an agent', async () => {
    await applyAgentToken('cost-agent', ['a_tool'], 'services-dev');
    expect(mockWriteSecureTempFile.mock.calls[0][2]).toContain('  name: cost-agent-gateway-token\n  namespace: services-dev\n');
    const value = Buffer.from(writtenData(), 'base64').toString();
    expect(decode(value.split('.')[1]).sub).toBe('app:cost-agent');
  });

  // The MCP servers cut the name there, so two apps could look the same in the audit log.
  it('refuses a name over 64 characters, app: included', async () => {
    await expect(applyAgentToken('a'.repeat(60), [], 'services-dev')).resolves.toBeUndefined();
    await expect(applyAgentToken('a'.repeat(61), [], 'services-dev')).rejects.toThrow(/64 characters/);
    expect(mockWriteSecureTempFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['kagent', 'kubectl get agents.kagent.dev x -n kagent'],
    ['services-dev', 'kubectl get deployments -n services-dev -l backstage.io/kubernetes-id=x'],
  ] as const)('never replaces a token in %s, and says how to recover', async (namespace, check) => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(new Error('Error from server (AlreadyExists): secrets "x-gateway-token" already exists')),
    );
    const err = await applyAgentToken('x', [], namespace).catch(e => e);
    expect(mockExecFile.mock.calls.map(c => c[1])).toEqual([['create', '-f', '/tmp/d/secret.yaml']]);
    expect(err.message).toContain(`Secret ${namespace}/x-gateway-token already exists`);
    expect(err.message).toContain(check);
    expect(err.message).toContain(`kubectl delete secret x-gateway-token -n ${namespace}`);
  });

  it('writes nothing without a key', async () => {
    delete process.env.AGENT_TOKEN_SIGNING_KEY;
    await expect(applyAgentToken('my-agent', [], 'kagent')).rejects.toThrow(/AGENT_TOKEN_SIGNING_KEY is not set/);
    expect(mockWriteSecureTempFile).not.toHaveBeenCalled();
  });

  it('refuses a name that is not a DNS label', async () => {
    await expect(applyAgentToken('a\nkind: x', [], 'kagent')).rejects.toThrow(/Invalid name/);
    expect(mockWriteSecureTempFile).not.toHaveBeenCalled();
  });

  // kubectl prints the patch it tried, Secret data included.
  it('keeps the token out of a kubectl failure', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      const data = writtenData();
      const jwt = Buffer.from(data, 'base64').toString().slice('Bearer '.length);
      cb(new Error(`Command failed: kubectl apply\n{"data":{"authorization":"${data}"}} ${jwt}\nError from server (Forbidden)`));
    });
    const err = await applyAgentToken('my-agent', ['a_tool'], 'kagent').catch(e => e);

    const data = writtenData();
    const [header, claims, signature] = Buffer.from(data, 'base64').toString().slice('Bearer '.length).split('.');
    expect(err.message).toContain('Forbidden');
    for (const secret of [data, header, claims, signature]) {
      expect(`${err.message}${err.stack}${JSON.stringify(err)}`).not.toContain(secret);
    }
    expect(err.cause).toBeUndefined();
    expect(mockCleanupSecureTempDir).toHaveBeenCalledWith('/tmp/d');
  });
});

describe('redactTokens', () => {
  it('leaves other text alone', () => {
    expect(redactTokens('Error from server (NotFound): agents "x" not found')).toBe(
      'Error from server (NotFound): agents "x" not found',
    );
  });
});

describe('assertAgentNameFree', () => {
  it('lists every agent in kubernetes/kagent', () => {
    const dir = path.join(REPO, 'kubernetes/kagent');
    const names = fs
      .readdirSync(dir)
      .filter(f => f.endsWith('.yaml'))
      .flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split(/^---$/m))
      .filter(doc => /^kind: Agent$/m.test(doc))
      .map(doc => /^ {2}name: (\S+)$/m.exec(doc)![1]);
    expect(names.length).toBeGreaterThan(5);
    expect([...PLATFORM_AGENTS].sort()).toEqual(names.sort());
  });

  // Also when it isn't deployed: bootstrap-ai.sh may add it later.
  it.each(['cost-agent', 'kagent-controller'])('refuses %s without asking the cluster', async name => {
    await expect(assertAgentNameFree(name)).rejects.toThrow(/reserved/);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('refuses the name of an Agent in the cluster', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => cb(null, { stdout: 'agent.kagent.dev/theirs\n', stderr: '' }));
    await expect(assertAgentNameFree('theirs')).rejects.toThrow(/agent named 'theirs' already exists/);
    expect(mockExecFile.mock.calls[0][1]).toEqual(
      ['get', 'agents.kagent.dev', 'theirs', '-n', 'kagent', '--ignore-not-found', '-o', 'name'],
    );
  });

  it('accepts a free name', async () => {
    await expect(assertAgentNameFree('mine')).resolves.toBeUndefined();
  });

  it('refuses when the cluster does not answer', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => cb(new Error('connection refused')));
    await expect(assertAgentNameFree('mine')).rejects.toThrow(/Could not check.*connection refused/);
  });

  it('accepts any other name on a cluster without KAgent', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(new Error(`error: the server doesn't have a resource type "agents"`)),
    );
    await expect(assertAgentNameFree('mine')).resolves.toBeUndefined();
  });
});

describe('agentTokenExists', () => {
  it('asks in the given namespace', async () => {
    await expect(agentTokenExists('mine', 'services-dev')).resolves.toBe(false);
    expect(mockExecFile.mock.calls.map(c => c[1])).toEqual([
      ['create', 'secret', 'generic', 'mine-gateway-token', '-n', 'services-dev', '--dry-run=server', '-o', 'name'],
    ]);
  });

  it('finds one', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => cb(new Error('secrets "mine-gateway-token" already exists')));
    await expect(agentTokenExists('mine', 'kagent')).resolves.toBe(true);
  });
});

describe('assertNoAgentToken', () => {
  // A dry run needs only the create right.
  it('asks with a dry run that carries no token', async () => {
    await expect(assertNoAgentToken('mine')).resolves.toBeUndefined();
    expect(mockExecFile.mock.calls.map(c => c[1])).toEqual([
      ['create', 'secret', 'generic', 'mine-gateway-token', '-n', 'kagent', '--dry-run=server', '-o', 'name'],
    ]);
  });

  it('refuses a leftover token and says how to recover', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => cb(new Error('error: failed to create secret secrets "mine-gateway-token" already exists')));
    await expect(assertNoAgentToken('mine')).rejects.toThrow(/kubectl delete secret mine-gateway-token -n kagent/);
  });

  it('refuses when the cluster does not answer', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => cb(new Error('connection refused')));
    await expect(assertNoAgentToken('mine')).rejects.toThrow(/connection refused/);
  });
});
