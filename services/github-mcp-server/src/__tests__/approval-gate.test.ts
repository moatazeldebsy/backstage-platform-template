import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

jest.mock('node-fetch', () => {
  const mockFetch = jest.fn();
  return { default: mockFetch, __esModule: true };
});

const fetchMock = () => (require('node-fetch') as { default: jest.Mock }).default;

function makeResponse(body: unknown, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

type ErrorResult = { isError?: boolean; content: Array<{ text?: string }> };

const APPROVAL_SERVICE = 'http://approval-service.services-dev.svc.cluster.local:3009';

// APPROVAL_SERVICE_URL is read as a module-level const, so it must be set BEFORE
// the module is first required.
let createServer: typeof import('../server.js')['createServer'];

beforeAll(() => {
  process.env.APPROVAL_SERVICE_URL = APPROVAL_SERVICE;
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

async function buildClient() {
  const server = createServer('release-agent');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  return client;
}

const SHA = 'a'.repeat(40);
const TARGET = `org/svc#7@${SHA}`;
const prHead = (sha = SHA) => makeResponse({ head: { sha } });
const args = { repo: 'org/svc', pr_number: 7, dry_run: false, head_sha: SHA, approval_id: 'abc-1' };

describe('approve_pr approval gate (APPROVAL_SERVICE_URL set)', () => {
  it('consumes the approval, then posts the review', async () => {
    fetchMock()
      .mockResolvedValueOnce(prHead())
      .mockResolvedValueOnce(makeResponse({ status: 'approved', action: 'approve_pr', target: TARGET }))
      .mockResolvedValueOnce(makeResponse({ id: 'abc-1', status: 'approved', consumed_by: 'release-agent' }))
      .mockResolvedValueOnce(makeResponse({ id: 42, html_url: 'https://github.com/org/svc/pull/7#pullrequestreview-42' }));
    const client = await buildClient();
    const result = await client.callTool({ name: 'approve_pr', arguments: args }) as ErrorResult;
    expect(result.isError).toBeFalsy();
    const [consumeUrl, consumeInit] = fetchMock().mock.calls[2];
    expect(consumeUrl).toBe(`${APPROVAL_SERVICE}/approvals/abc-1/consume`);
    expect(JSON.parse(consumeInit.body)).toEqual({ action: 'approve_pr', target: TARGET, consumed_by: 'release-agent' });
    // Both approval-service calls carry the service token.
    expect(fetchMock().mock.calls[1][1].headers.Authorization).toBe('Bearer svc-token');
    expect(consumeInit.headers.Authorization).toBe('Bearer svc-token');
    expect(fetchMock()).toHaveBeenCalledTimes(4);
    // The review is pinned to the approved commit.
    expect(JSON.parse(fetchMock().mock.calls[3][1].body).commit_id).toBe(SHA);
  });

  it('refuses to reuse an approval that was already consumed', async () => {
    fetchMock()
      .mockResolvedValueOnce(prHead())
      .mockResolvedValueOnce(makeResponse({ status: 'approved', action: 'approve_pr', target: TARGET }))
      .mockResolvedValueOnce(makeResponse({ error: "approval can't be used: already_used", reason: 'already_used' }, 409));
    const client = await buildClient();
    const result = await client.callTool({ name: 'approve_pr', arguments: args }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('already been used');
    // The review is never posted.
    expect(fetchMock()).toHaveBeenCalledTimes(3);
  });

  it('refuses when a commit was pushed after the review', async () => {
    fetchMock().mockResolvedValueOnce(prHead('b'.repeat(40)));
    const client = await buildClient();
    const result = await client.callTool({ name: 'approve_pr', arguments: args }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('has moved to');
    // The approval isn't consumed.
    expect(fetchMock()).toHaveBeenCalledTimes(1);
  });

  it('requires head_sha', async () => {
    const client = await buildClient();
    const result = await client.callTool({ name: 'approve_pr', arguments: { ...args, head_sha: undefined } }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('head_sha is required');
    expect(fetchMock()).not.toHaveBeenCalled();
  });
});
