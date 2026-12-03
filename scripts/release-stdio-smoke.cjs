const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { copyFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

/** Exercise only ordinary initialize/list/echo traffic against a local fixture. */
async function checkStdioConsumer(consumer, output, verbose = false) {
  const fixture = join(output, 'echo.mjs');
  copyFileSync(join(__dirname, '../packages/cli/test-fixtures/stdio-echo.mjs'), fixture);
  const config = join(output, 'cli-config.json');
  writeFileSync(
    config,
    JSON.stringify({
      servers: {
        local: {
          command: process.execPath,
          args: [fixture],
          cwd: output,
          env: { MCP_ECHO_LABEL: 'packed-consumer' },
        },
      },
      transport: { type: 'stdio' },
      logging: { level: 'error' },
    }),
  );
  const child = spawn(
    process.execPath,
    [
      join(consumer, 'node_modules/@mcp-core/mcp-knot-cli/bin/mcp-knot.js'),
      '--config',
      config,
      ...(verbose ? ['--verbose'] : []),
    ],
    { cwd: consumer, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const closed = new Promise((resolve) => {
    child.once('close', resolve);
  });
  const pending = new Map();
  const invalidFrames = [];
  let stderr = '';
  let frames = 0;
  child.stderr.on('data', (data) => {
    stderr += data.toString();
  });
  child.on('error', (error) => {
    for (const request of pending.values()) request.reject(error);
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      invalidFrames.push(line);
      return;
    }
    if (message?.jsonrpc !== '2.0') {
      invalidFrames.push(line);
      return;
    }
    frames++;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  });
  function request(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CLI ${method} timed out`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  try {
    const initialized = await request(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'release-smoke', version: '1' },
    });
    assert.equal(initialized.protocolVersion, '2025-11-25');
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    const listed = await request(2, 'tools/list', {});
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ['local_echo'],
    );
    assert.deepEqual(listed.tools[0].inputSchema.required, ['message', 'count', 'enabled']);
    const args = { message: 'clean-install echo', count: 0, enabled: false };
    const called = await request(3, 'tools/call', { name: 'local_echo', arguments: args });
    assert.equal(called.isError, false);
    assert.deepEqual(called.content, [{ type: 'text', text: JSON.stringify(args) }]);
    assert.deepEqual(called.structuredContent, { args, label: 'packed-consumer', cwd: output });
    assert.deepEqual(called._meta, { fixture: 'local-echo' });
  } finally {
    for (const request of pending.values()) clearTimeout(request.timer);
    child.kill('SIGTERM');
    let timer;
    await Promise.race([
      closed,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5000);
      }),
    ]);
    clearTimeout(timer);
    lines.close();
  }
  assert.deepEqual(invalidFrames, [], 'CLI stdout must contain only JSON-RPC frames');
  assert.equal(frames >= 3, true);
  assert.match(stderr, /启动MCP Knot CLI服务器/);
  return {
    mode: verbose ? 'verbose' : 'default',
    frames,
    stdout: 'protocol-only',
    upstream: 'actual-local-echo',
  };
}
module.exports = { checkStdioConsumer };
