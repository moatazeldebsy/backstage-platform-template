import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

jest.mock('node-fetch', () => {
  const mockFetch = jest.fn();
  return { default: mockFetch, __esModule: true };
});

const fetchMock = () => (require('node-fetch') as { default: jest.Mock }).default;

function makeResponse(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

// APPROVAL_SERVICE_URL is read at module load, so set it before the first require.
let createServer: typeof import('../server.js')['createServer'];

beforeAll(() => {
  process.env.APPROVAL_SERVICE_URL = 'http://approval-service:3009';
  process.env.APPROVAL_SERVICE_TOKEN = 'svc-token';
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  ({ createServer } = require('../server.js'));
});

afterAll(() => {
  delete process.env.APPROVAL_SERVICE_URL;
  delete process.env.APPROVAL_SERVICE_TOKEN;
});

beforeEach(() => jest.resetAllMocks());

type Routes = Record<string, (body: Record<string, unknown>) => unknown>;

// Routes by method and path. Anything unexpected fails the call.
function routeFetch(routes: Routes) {
  fetchMock().mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const key = Object.keys(routes).find(k => {
      const [method, path] = k.split(' ');
      return (init?.method ?? 'GET') === method && new URL(url).pathname === path;
    });
    if (!key) throw new Error(`unexpected fetch ${init?.method ?? 'GET'} ${url}`);
    return routes[key](JSON.parse(init?.body ?? '{}'));
  });
}

const VALUES = { name: 'my-e2e', owner: 'group:default/qa-team', repoUrl: 'github.com?owner=org&repo=my-e2e' };

async function scaffold(args: Record<string, unknown> = {}, userRef = '') {
  const server = createServer('qa-agent', userRef);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  const result = await client.callTool({
    name: 'scaffold_test_suite',
    arguments: { template_ref: 'template:default/playwright-e2e-suite', values: VALUES, ...args },
  }) as { content: Array<{ text?: string }> };
  return JSON.parse(result.content[0].text ?? '{}') as Record<string, unknown>;
}

const scaffolded = () => fetchMock().mock.calls.some(c => String(c[0]).includes('/api/scaffolder/'));
const approval = (over: Record<string, unknown> = {}) => makeResponse({
  status: 'approved', action: 'scaffold_test_suite', target: 'default/playwright-e2e-suite', context: { values: VALUES }, ...over,
});

describe('scaffold_test_suite approval gate', () => {
  it('files an approval showing the exact values, and creates nothing', async () => {
    let filed: Record<string, unknown> = {};
    routeFetch({
      'POST /policy/check': () => makeResponse({ requires_approval: true, reason: 'creates a repo' }),
      'POST /approvals': body => { filed = body; return makeResponse({ id: 'appr-1' }, 201); },
    });
    const res = await scaffold({ reason: 'need e2e' });
    expect(res).toMatchObject({ status: 'pending_approval', approval_id: 'appr-1' });
    expect(filed).toMatchObject({ action: 'scaffold_test_suite', target: 'default/playwright-e2e-suite', context: { values: VALUES, reason: 'need e2e' } });
    expect(fetchMock().mock.calls[0][1].headers.Authorization).toBe('Bearer svc-token');
    expect(scaffolded()).toBe(false);
  });

  it('runs once the approval is approved, consuming it first', async () => {
    const order: string[] = [];
    routeFetch({
      'GET /approvals/appr-1': () => approval(),
      'POST /approvals/appr-1/consume': () => { order.push('consume'); return makeResponse({}); },
      'POST /api/scaffolder/v2/tasks': () => { order.push('scaffold'); return makeResponse({ id: 't1' }, 201); },
      'GET /api/scaffolder/v2/tasks/t1': () => makeResponse({ status: 'completed' }),
    });
    expect(await scaffold({ approval_id: 'appr-1' })).toMatchObject({ status: 'completed' });
    expect(order).toEqual(['consume', 'scaffold']);
  });

  it.each([
    ['changed values', { context: { values: { ...VALUES, name: 'other' } } }, 'values differ'],
    ['another template', { target: 'default/zap-dast-suite' }, 'different action or template'],
    ['a pending approval', { status: 'pending' }, 'status is pending'],
  ])('refuses %s', async (_label, over, message) => {
    routeFetch({ 'GET /approvals/appr-1': () => approval(over) });
    const res = await scaffold({ approval_id: 'appr-1' });
    expect(res.error).toBe('approval_not_valid');
    expect(res.message).toContain(message);
    expect(scaffolded()).toBe(false);
  });

  it('refuses an approval that was already used', async () => {
    routeFetch({
      'GET /approvals/appr-1': () => approval(),
      'POST /approvals/appr-1/consume': () => makeResponse({ reason: 'already_used' }, 409),
    });
    expect((await scaffold({ approval_id: 'appr-1' })).message).toContain('already been used');
    expect(scaffolded()).toBe(false);
  });

  it('refuses when the user has not consented', async () => {
    routeFetch({ 'GET /consent/check': () => makeResponse({ granted: false }) });
    expect((await scaffold({}, 'user:default/jane')).error).toBe('consent_required');
    expect(scaffolded()).toBe(false);
  });
});
