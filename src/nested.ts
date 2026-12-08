// Nested MCP servers that reference models may call ("MCP inside MCP").
// MOA_MCP_CONFIG points to a JSON file shaped like .mcp.json: { "mcpServers": { name: spec } }.
// Only stdio servers are used. A server named "moa" (this server) is skipped to avoid recursion.
import fs from 'node:fs';
import type { Config } from './config.ts';
import type { ToolDef } from './llm.ts';
import { McpClient, type ServerSpec } from './mcp-client.ts';

export interface NestedTool {
  def: ToolDef;
  run: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
}

let started: Promise<McpClient[]> | undefined;
/** Every client ever created, so shutdown can close them without waiting for startup. */
const created = new Set<McpClient>();
export const nestedErrors: string[] = [];

/** Wait for a promise, but reject at once if the signal aborts. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** OpenAI function names allow [a-zA-Z0-9_-], at most 64 characters. */
export function toolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function startAll(cfg: Config): Promise<McpClient[]> {
  if (!cfg.mcpConfig) return [];
  let servers: Record<string, ServerSpec>;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfg.mcpConfig, 'utf8')) as { mcpServers?: Record<string, ServerSpec> };
    servers = parsed.mcpServers ?? {};
  } catch (error) {
    nestedErrors.push(`MOA_MCP_CONFIG (${cfg.mcpConfig}): ${message(error)}`);
    return [];
  }
  const entries = Object.entries(servers).filter(([name, spec]) => {
    if (name === 'moa') return false;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || typeof spec.command !== 'string') {
      nestedErrors.push(`${name}: not a stdio server entry with a command; skipped`);
      return false;
    }
    return spec.type === undefined || spec.type === 'stdio';
  });
  const list = await Promise.all(
    entries.map(async ([name, spec]) => {
      let client: McpClient | undefined;
      try {
        client = new McpClient(name, spec);
        created.add(client);
        await client.start(60_000);
        return client;
      } catch (error) {
        nestedErrors.push(`${name}: ${message(error)}`);
        client?.close();
        return null;
      }
    }),
  );
  return list.filter((c): c is McpClient => c !== null);
}

export async function nestedTools(cfg: Config, signal?: AbortSignal): Promise<NestedTool[]> {
  started ??= startAll(cfg);
  const clients = await untilAborted(started, signal);
  return clients.flatMap(client =>
    client.tools.map(tool => ({
      def: {
        type: 'function' as const,
        function: {
          name: toolName(client.name, tool.name),
          description: `[${client.name}] ${tool.description ?? tool.name}`.slice(0, 1000),
          parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        },
      },
      run: (args: Record<string, unknown>, signal?: AbortSignal) => client.call(tool.name, args, cfg.timeoutMs, signal),
    })),
  );
}

/** Close every nested server now, including ones still starting. */
export async function closeNested(): Promise<void> {
  for (const client of created) client.close();
}
