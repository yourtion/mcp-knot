import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import type { McpServerConfig, ServiceStatus, ToolInfo, ToolResult } from '@mcp-core/mcp-knot-core';
import type { CallToolResult, Tool } from '@modelcontextprotocol/client';

export interface CliToolInfo extends ToolInfo {
  inputSchema?: Tool['inputSchema'];
}

export interface CliToolResult extends ToolResult {
  mcpResult?: CallToolResult;
}

export interface CliToolService {
  initializeFromConfig(config: McpServerConfig): Promise<void>;
  getAllTools(): Promise<CliToolInfo[]>;
  isToolAvailable(name: string): Promise<boolean>;
  executeToolCall(name: string, args: unknown): Promise<CliToolResult>;
  getServiceStatus(): ServiceStatus;
  shutdown(): Promise<void>;
}

/** The CLI's ordinary stdio upstream path; backend transports remain separate. */
export class StdioServiceManager implements CliToolService {
  private connections = new Map<
    string,
    {
      client: Client;
      tools: Map<string, { info: CliToolInfo; upstreamName: string }>;
    }
  >();
  private initialized = false;
  private serverCount = 0;

  async initializeFromConfig(config: McpServerConfig): Promise<void> {
    if (this.initialized) return;
    this.serverCount = Object.keys(config.servers).length;
    const enabled = Object.entries(config.servers).filter(
      ([, server]) => !('disabled' in server && server.disabled === true),
    );
    const settled = await Promise.allSettled(
      enabled.map(async ([serverId, server]) => {
        if (!('command' in server))
          throw new Error(`CLI server ${serverId} requires a stdio command`);
        const client = new Client({ name: 'mcp-knot-cli', version: '1.0.0' }, { capabilities: {} });
        const transport = new StdioClientTransport({
          command: server.command,
          args: server.args ?? [],
          cwd: server.cwd,
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
            ...server.env,
          },
          stderr: 'inherit',
        });
        try {
          await client.connect(transport, { timeout: server.timeout ?? 30000 });
          const tools = new Map<string, { info: CliToolInfo; upstreamName: string }>();
          let cursor: string | undefined;
          do {
            const page = await client.listTools(cursor ? { cursor } : undefined);
            for (const tool of page.tools) {
              const name = `${serverId}_${tool.name}`;
              tools.set(name, {
                upstreamName: tool.name,
                info: {
                  name,
                  description: tool.description ?? '',
                  serverId,
                  inputSchema: tool.inputSchema,
                },
              });
            }
            cursor = page.nextCursor;
          } while (cursor);
          const connection = { client, tools };
          this.connections.set(serverId, connection);
          client.onclose = () => {
            if (this.connections.get(serverId) === connection) this.connections.delete(serverId);
          };
        } catch (error) {
          await client.close().catch(() => {});
          await transport.close().catch(() => {});
          throw error;
        }
      }),
    );
    const failures = settled.filter((item) => item.status === 'rejected');
    if (failures.length && failures.length === enabled.length) {
      await this.shutdown();
      throw new AggregateError(
        failures.map((item) => item.reason),
        'No CLI upstream connected',
      );
    }
    for (const failure of failures)
      console.error('CLI upstream connection failed:', failure.reason);
    this.initialized = true;
  }

  async getAllTools(): Promise<CliToolInfo[]> {
    return [...this.connections.values()].flatMap((connection) =>
      [...connection.tools.values()].map((tool) => tool.info),
    );
  }

  async isToolAvailable(name: string): Promise<boolean> {
    return [...this.connections.values()].some((connection) => connection.tools.has(name));
  }

  async executeToolCall(name: string, args: unknown): Promise<CliToolResult> {
    const connection = [...this.connections.values()].find((item) => item.tools.has(name));
    const tool = connection?.tools.get(name);
    if (!connection || !tool) throw new Error(`Tool '${name}' is not connected`);
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      throw new Error('Tool arguments must be an object');
    }
    const start = Date.now();
    const mcpResult = await connection.client.callTool({
      name: tool.upstreamName,
      arguments: (args ?? {}) as Record<string, unknown>,
    });
    return {
      success: !mcpResult.isError,
      data: mcpResult,
      mcpResult,
      executionTime: Date.now() - start,
    };
  }

  getServiceStatus(): ServiceStatus {
    return {
      initialized: this.initialized,
      serverCount: this.serverCount,
      activeConnections: this.connections.size,
      lastUpdated: new Date(),
    };
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(
      [...this.connections.values()].map((connection) => connection.client.close()),
    );
    this.connections.clear();
    this.initialized = false;
  }
}
