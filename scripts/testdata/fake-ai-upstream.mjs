// Fake upstream for scripts/check-ai-gateway.sh: an MCP server on /mcp and an
// Anthropic API on /v1/messages, on every port in PORTS. Only the first port has
// tools, because tool names must be unique across ports. Any other path is a 404,
// so a wrong base URL fails the check. GET /requests returns the requests so far,
// one JSON line each.
import http from 'node:http';

const ports = process.env.PORTS.split(',').map(Number);
const requests = [];

const tools = ['allowed_tool', 'forbidden_tool'].map(name => ({
  name, description: name, inputSchema: { type: 'object', properties: {} },
}));

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

function mcp(res, msg, port) {
  if (msg.id === undefined) return json(res, 202);
  const ok = result => json(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return ok({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } });
    case 'tools/list': return ok({ tools: port === ports[0] ? tools : [] });
    case 'tools/call': return ok({ content: [{ type: 'text', text: `ran ${msg.params.name}` }] });
    default: return ok({});
  }
}

function messages(res, msg) {
  const reply = {
    id: 'msg_1', type: 'message', role: 'assistant', model: msg.model,
    content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!msg.stream) return json(res, 200, reply);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, body) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
  event('message_start', { message: { ...reply, content: [], stop_reason: null } });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hello' } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  event('message_stop', {});
  return res.end();
}

function handle(req, res) {
  if (req.url === '/requests') return res.end(requests.join('\n'));
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    let msg = {};
    try { msg = JSON.parse(body || '{}'); } catch { /* recorded without a method */ }
    const h = req.headers;
    const port = req.socket.localPort;
    requests.push(JSON.stringify({
      port, path: req.url, method: msg.method, tool: msg.params?.name, authorization: h.authorization,
      'x-agent-id': h['x-agent-id'], 'x-backstage-user': h['x-backstage-user'], 'x-api-key': h['x-api-key'],
    }));
    const path = req.url.split('?')[0];
    if (path === '/mcp') return req.method === 'POST' ? mcp(res, msg, port) : json(res, 405, {});
    if (path === '/v1/messages') return messages(res, msg);
    return json(res, 404, {});
  });
}

for (const port of ports) http.createServer(handle).listen(port);
