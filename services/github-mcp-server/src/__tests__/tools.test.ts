import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../server.js';

jest.mock('node-fetch', () => {
  const mockFetch = jest.fn();
  return { default: mockFetch, __esModule: true };
});

const fetchMock = () => (require('node-fetch') as { default: jest.Mock }).default;

function makeResponse(body: unknown, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

async function buildClient() {
  const server = createServer('test-agent');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  return client;
}

function parseResult(result: { content: Array<{ type: string; text?: string }> }): unknown {
  return JSON.parse(result.content.find(c => c.type === 'text')?.text ?? '{}');
}

type ErrorResult = { isError?: boolean; content: Array<{ text?: string }> };

beforeEach(() => jest.resetAllMocks());

// ── get_pr_diff ───────────────────────────────────────────────────────────────

describe('get_pr_diff', () => {
  const MOCK_FILES = [
    { filename: 'src/main.ts', status: 'modified', additions: 10, deletions: 2, patch: '@@ ...' },
    { filename: 'src/utils.ts', status: 'added', additions: 30, deletions: 0 },
  ];

  it('returns changed file list with total count', async () => {
    fetchMock().mockResolvedValueOnce(makeResponse(MOCK_FILES));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'get_pr_diff',
      arguments: { repo: 'org/my-service', pr_number: 42 },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as {
      repo: string;
      pr_number: number;
      total: number;
      changed_files: Array<{ filename: string; status: string }>;
    };
    expect(data.repo).toBe('org/my-service');
    expect(data.pr_number).toBe(42);
    expect(data.total).toBe(2);
    expect(data.changed_files[0].filename).toBe('src/main.ts');
    expect(data.changed_files[0].status).toBe('modified');
    expect(data.changed_files[1].filename).toBe('src/utils.ts');
  });

  it('returns isError on GitHub API error', async () => {
    fetchMock().mockResolvedValueOnce(makeResponse('Not Found', 404));
    const client = await buildClient();
    const result = await client.callTool({ name: 'get_pr_diff', arguments: { repo: 'org/my-service', pr_number: 99 } }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('404');
  });
});

// ── add_pr_comment ────────────────────────────────────────────────────────────

describe('add_pr_comment', () => {
  it('POSTs to /issues/:pr/comments and returns comment_id and url', async () => {
    const mockComment = { id: 12345, html_url: 'https://github.com/org/my-service/issues/42#issuecomment-12345' };
    fetchMock().mockResolvedValueOnce(makeResponse(mockComment));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'add_pr_comment',
      arguments: { repo: 'org/my-service', pr_number: 42, body: '## Test Results\nAll tests passed!' },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as {
      comment_id: number;
      url: string;
    };
    expect(data.comment_id).toBe(12345);
    expect(data.url).toContain('github.com');

    // Verify it called the issues endpoint (not pulls endpoint)
    const calledUrl: string = fetchMock().mock.calls[0][0];
    expect(calledUrl).toContain('/issues/42/comments');
    const calledInit = fetchMock().mock.calls[0][1];
    expect(calledInit.method).toBe('POST');
  });

  it('returns isError on GitHub API error', async () => {
    fetchMock().mockResolvedValueOnce(makeResponse('Forbidden', 403));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'add_pr_comment',
      arguments: { repo: 'org/my-service', pr_number: 42, body: 'comment' },
    }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('403');
  });
});

// ── get_ci_status ─────────────────────────────────────────────────────────────

describe('get_ci_status', () => {
  const MOCK_PR = { head: { sha: 'deadbeef1234' } };

  it('all_passed=true when all checks succeed', async () => {
    const mockChecks = {
      check_runs: [
        { name: 'unit-tests', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'completed', conclusion: 'success' },
      ],
    };
    fetchMock()
      .mockResolvedValueOnce(makeResponse(MOCK_PR))
      .mockResolvedValueOnce(makeResponse(mockChecks));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'get_ci_status',
      arguments: { repo: 'org/my-service', pr_number: 42 },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as {
      sha: string;
      all_passed: boolean;
      failed_checks: unknown[];
    };
    expect(data.sha).toBe('deadbeef1234');
    expect(data.all_passed).toBe(true);
    expect(data.failed_checks).toHaveLength(0);
  });

  it('all_passed=false with failed_checks when any check fails', async () => {
    const mockChecks = {
      check_runs: [
        { name: 'unit-tests', status: 'completed', conclusion: 'success' },
        { name: 'integration', status: 'completed', conclusion: 'failure' },
      ],
    };
    fetchMock()
      .mockResolvedValueOnce(makeResponse(MOCK_PR))
      .mockResolvedValueOnce(makeResponse(mockChecks));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'get_ci_status',
      arguments: { repo: 'org/my-service', pr_number: 42 },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as {
      all_passed: boolean;
      failed_checks: Array<{ name: string; conclusion: string }>;
    };
    expect(data.all_passed).toBe(false);
    expect(data.failed_checks).toHaveLength(1);
    expect(data.failed_checks[0].name).toBe('integration');
  });

  it('returns isError on PR fetch error', async () => {
    fetchMock().mockResolvedValueOnce(makeResponse('Not Found', 404));
    const client = await buildClient();
    const result = await client.callTool({ name: 'get_ci_status', arguments: { repo: 'org/my-service', pr_number: 999 } }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('404');
  });
});

// ── approve_pr ─────────────────────────────────────────────────────────────────

describe('approve_pr', () => {
  const SHA = 'a'.repeat(40);

  it('defaults to dry_run and does not call the GitHub API', async () => {
    const client = await buildClient();
    const result = await client.callTool({
      name: 'approve_pr',
      arguments: { repo: 'org/my-service', pr_number: 42 },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as { dry_run: boolean; event: string };
    expect(data.dry_run).toBe(true);
    expect(data.event).toBe('APPROVE');
    expect(fetchMock()).not.toHaveBeenCalled();
  });

  it('POSTs an APPROVE review when dry_run is false', async () => {
    const mockReview = { id: 555, html_url: 'https://github.com/org/my-service/pull/42#pullrequestreview-555' };
    fetchMock().mockResolvedValueOnce(makeResponse({ head: { sha: SHA } })).mockResolvedValueOnce(makeResponse(mockReview));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'approve_pr',
      arguments: { repo: 'org/my-service', pr_number: 42, dry_run: false, head_sha: SHA },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as { review_id: number };
    expect(data.review_id).toBe(555);
    const calledUrl: string = fetchMock().mock.calls[1][0];
    expect(calledUrl).toContain('/pulls/42/reviews');
    const calledInit = fetchMock().mock.calls[1][1];
    expect(JSON.parse(calledInit.body as string).event).toBe('APPROVE');
  });

  it('returns isError on GitHub API error', async () => {
    fetchMock().mockResolvedValueOnce(makeResponse('Forbidden', 403));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'approve_pr',
      arguments: { repo: 'org/my-service', pr_number: 42, dry_run: false, head_sha: SHA },
    }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('403');
  });
});

// ── request_changes ──────────────────────────────────────────────────────────

describe('request_changes', () => {
  it('defaults to dry_run and does not call the GitHub API', async () => {
    const client = await buildClient();
    const result = await client.callTool({
      name: 'request_changes',
      arguments: { repo: 'org/my-service', pr_number: 42, body: 'Please add tests' },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as { dry_run: boolean; event: string };
    expect(data.dry_run).toBe(true);
    expect(data.event).toBe('REQUEST_CHANGES');
    expect(fetchMock()).not.toHaveBeenCalled();
  });

  it('POSTs a REQUEST_CHANGES review when dry_run is false', async () => {
    const mockReview = { id: 556, html_url: 'https://github.com/org/my-service/pull/42#pullrequestreview-556' };
    fetchMock().mockResolvedValueOnce(makeResponse(mockReview));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'request_changes',
      arguments: { repo: 'org/my-service', pr_number: 42, body: 'Please add tests', dry_run: false },
    });
    const data = parseResult(result as { content: Array<{ type: string; text?: string }> }) as { review_id: number };
    expect(data.review_id).toBe(556);
    const calledInit = fetchMock().mock.calls[0][1];
    expect(JSON.parse(calledInit.body as string).event).toBe('REQUEST_CHANGES');
    expect(JSON.parse(calledInit.body as string).body).toBe('Please add tests');
  });

  it('returns isError on GitHub API error', async () => {
    fetchMock().mockResolvedValueOnce(makeResponse('Forbidden', 403));
    const client = await buildClient();
    const result = await client.callTool({
      name: 'request_changes',
      arguments: { repo: 'org/my-service', pr_number: 42, body: 'nope', dry_run: false },
    }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('403');
  });
});

// ── repo validation ──────────────────────────────────────────────────────────

describe('repo argument', () => {
  it.each(['../user/repos?x=', 'org/..', 'org/.', 'org/app/pulls/7/reviews?x=', 'org/app#', 'org'])('rejects %s without calling GitHub', async repo => {
    const client = await buildClient();
    const result = await client.callTool({ name: 'add_pr_comment', arguments: { repo, pr_number: 1, body: 'x' } }) as ErrorResult;
    expect(result.isError).toBe(true);
    expect(fetchMock()).not.toHaveBeenCalled();
  });

  it.each(['org/my-service', 'org/.github', 'org/a.b_c'])('accepts %s', async repo => {
    fetchMock().mockResolvedValueOnce(makeResponse([]));
    const client = await buildClient();
    const result = await client.callTool({ name: 'get_pr_diff', arguments: { repo, pr_number: 1 } }) as ErrorResult;
    expect(result.isError).toBeFalsy();
  });
});
