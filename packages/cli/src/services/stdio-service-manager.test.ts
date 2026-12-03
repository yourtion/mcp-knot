import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { McpProtocolHandler } from '../protocol/mcp-protocol-handler.js';
import { StdioServiceManager } from './stdio-service-manager.js';

const fixture = fileURLToPath(new URL('../../test-fixtures/stdio-echo.mjs', import.meta.url));

describe('CLI real stdio upstream', () => {
  let manager: StdioServiceManager;
  let directory: string;
  beforeEach(async () => {
    manager = new StdioServiceManager();
    directory = await mkdtemp(join(tmpdir(), 'mcp-cli-echo-'));
  });
  afterEach(async () => {
    await manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  function config(id = 'local') {
    return {
      servers: {
        [id]: {
          command: process.execPath,
          args: [fixture],
          cwd: directory,
          env: {
            MCP_ECHO_LABEL: 'configured-environment',
            MCP_ECHO_TRANSCRIPT: join(directory, 'calls.jsonl'),
          },
        },
      },
    };
  }

  it('discovers actual tools and their input schema, forwards typed arguments and closes the child', async () => {
    await manager.initializeFromConfig(config());
    const tools = await manager.getAllTools();
    expect(tools.map((tool) => tool.name)).toEqual(['local_echo']);
    expect(tools[0].inputSchema?.required).toEqual(['message', 'count', 'enabled']);
    const handler = new McpProtocolHandler(manager);
    expect((await handler.handleListTools()).tools[0].inputSchema).toEqual(tools[0].inputSchema);
    const args = { message: 'real upstream', count: 0, enabled: false };
    const result = await handler.handleCallTool('local_echo', args);
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(args) }]);
    expect(result.structuredContent).toEqual({
      args,
      label: 'configured-environment',
      cwd: directory,
    });
    expect(result._meta).toEqual({ fixture: 'local-echo' });
    const calls = (await readFile(join(directory, 'calls.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(calls.find((call) => call.method === 'tools/call').params).toEqual({
      name: 'echo',
      arguments: args,
    });
    await manager.shutdown();
    expect(manager.getServiceStatus().activeConnections).toBe(0);
    expect(await manager.getAllTools()).toEqual([]);
  });

  it('keeps tools with the same upstream name isolated by server', async () => {
    await manager.initializeFromConfig({
      servers: { ...config('first').servers, ...config('second').servers },
    });
    expect((await manager.getAllTools()).map((tool) => tool.name).toSorted()).toEqual([
      'first_echo',
      'second_echo',
    ]);
    const args = { message: 'second only', count: 2, enabled: true };
    expect((await manager.executeToolCall('second_echo', args)).mcpResult?.content).toEqual([
      { type: 'text', text: JSON.stringify(args) },
    ]);
  });

  it('does not start a disabled upstream or expose placeholder tools', async () => {
    await manager.initializeFromConfig({
      servers: { disabled: { command: 'unused-disabled-command', disabled: true } },
    });
    expect(await manager.getAllTools()).toEqual([]);
    expect(manager.getServiceStatus().activeConnections).toBe(0);
    expect(await manager.isToolAvailable('disabled_tool_1')).toBe(false);
  });

  it('reports a failed normal connection and permits a subsequent retry', async () => {
    await expect(
      manager.initializeFromConfig({
        servers: { missing: { command: join(directory, 'missing-executable') } },
      }),
    ).rejects.toThrow('No CLI upstream connected');
    expect(manager.getServiceStatus().activeConnections).toBe(0);
    await manager.initializeFromConfig(config());
    expect(await manager.isToolAvailable('local_echo')).toBe(true);
  });

  it('preserves ordinary upstream tool errors', async () => {
    await manager.initializeFromConfig(config());
    const result = await new McpProtocolHandler(manager).handleCallTool('local_echo', {
      message: 'failure',
      count: 0,
      enabled: false,
      fail: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Ordinary tool failure' }]);
  });
});
