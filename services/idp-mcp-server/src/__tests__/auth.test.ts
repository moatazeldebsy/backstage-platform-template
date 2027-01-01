import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { requireGateway } from '../auth.js';

const ORIGINAL_SECRET = process.env.MCP_GATEWAY_TOKEN;
let server: Server;
let url: string;

beforeAll((done) => {
  const app = express();
  app.post('/mcp', requireGateway, express.json(), (_req, res) => res.json({ ok: true }));
  server = app.listen(0, '127.0.0.1', () => {
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    done();
  });
});

afterAll((done) => {
  if (ORIGINAL_SECRET === undefined) delete process.env.MCP_GATEWAY_TOKEN;
  else process.env.MCP_GATEWAY_TOKEN = ORIGINAL_SECRET;
  server.close(done);
});

function post(secret: string | undefined, header: string | undefined, body = '{}') {
  if (secret === undefined) delete process.env.MCP_GATEWAY_TOKEN;
  else process.env.MCP_GATEWAY_TOKEN = secret;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (header !== undefined) headers.Authorization = header;
  return fetch(url, { method: 'POST', headers, body });
}

it.each([
  ['no secret configured', undefined, 'Bearer x', 503],
  ['empty secret configured', '', 'Bearer ', 503],
  ['no header', 's3cret', undefined, 401],
  ['wrong secret', 's3cret', 'Bearer nope00', 401],
  ['different length', 's3cret', 'Bearer a-much-longer-value', 401],
  ['secret without the scheme', 's3cret', 's3cret', 401],
  ['right secret', 's3cret', 'Bearer s3cret', 200],
  ['lowercase scheme', 's3cret', 'bearer s3cret', 200],
])('%s', async (_name, secret, header, status) => {
  const res = await post(secret, header);
  expect(res.status).toBe(status);
});

it('rejects before parsing the body', async () => {
  const res = await post('s3cret', undefined, '{not json');
  expect(res.status).toBe(401);
});
