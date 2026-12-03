import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const inputSchema = {
  type: 'object',
  required: ['message', 'count', 'enabled'],
  properties: {
    message: { type: 'string' },
    count: { type: 'number' },
    enabled: { type: 'boolean' },
    fail: { type: 'boolean' },
  },
};
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (process.env.MCP_ECHO_TRANSCRIPT) {
    appendFileSync(process.env.MCP_ECHO_TRANSCRIPT, `${JSON.stringify(request)}\n`);
  }
  if (!('id' in request)) continue;
  let result;
  switch (request.method) {
    case 'initialize':
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'ordinary-local-echo', version: '1.0.0' },
      };
      break;
    case 'tools/list':
      result = { tools: [{ name: 'echo', description: 'Actual local echo', inputSchema }] };
      break;
    case 'tools/call': {
      const args = request.params.arguments;
      result = args.fail
        ? { content: [{ type: 'text', text: 'Ordinary tool failure' }], isError: true }
        : {
            content: [{ type: 'text', text: JSON.stringify(args) }],
            structuredContent: { args, label: process.env.MCP_ECHO_LABEL, cwd: process.cwd() },
            _meta: { fixture: 'local-echo' },
            isError: false,
          };
      break;
    }
    default:
      result = {};
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
}
