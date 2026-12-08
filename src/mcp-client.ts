// Minimal MCP client over stdio, so reference models can use the tools of other MCP servers.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { RpcPeer } from './rpc.ts';

export interface ServerSpec {
  type?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}
export interface RemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}
interface CallResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

export class McpClient {
  readonly name: string;
  tools: RemoteTool[] = [];
  #child: ChildProcess;
  #peer: RpcPeer;
  #startError: Error | undefined;
  #closed = false;

  /** Throws at once if the command cannot be spawned (for example an invalid path). */
  constructor(name: string, spec: ServerSpec) {
    this.name = name;
    this.#child = spawn(spec.command, spec.args ?? [], {
      env: { ...process.env, ...spec.env },
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.#child.on('error', error => {
      this.#startError = error;
    });
    this.#child.stderr?.resume();
    if (!this.#child.stdout || !this.#child.stdin) throw new Error(`${name}: no stdio pipes`);
    this.#peer = new RpcPeer(this.#child.stdout, this.#child.stdin);
  }

  async start(timeoutMs: number): Promise<void> {
    try {
      await this.#peer.request(
        'initialize',
        { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ak-moa', version: '0.1.0' } },
        timeoutMs,
      );
    } catch (error) {
      throw this.#startError ?? error;
    }
    this.#peer.notify('notifications/initialized');
    const tools: RemoteTool[] = [];
    let cursor: string | undefined;
    do {
      const page = (await this.#peer.request('tools/list', cursor ? { cursor } : {}, timeoutMs)) as {
        tools?: RemoteTool[];
        nextCursor?: string;
      };
      tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor);
    this.tools = tools;
  }

  async call(tool: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    const result = (await this.#peer.request(
      'tools/call',
      { name: tool, arguments: args },
      timeoutMs,
      signal,
    )) as CallResult;
    const text = (result.content ?? [])
      .map(c => (c.type === 'text' ? (c.text ?? '') : `[${c.type} content]`))
      .join('\n');
    return result.isError ? `ERROR: ${text}` : text;
  }

  /** Stop the server. On Windows, end the whole process tree, since kill() ends only the direct child. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#child.stdin?.end();
    const pid = this.#child.pid;
    if (process.platform === 'win32' && pid !== undefined && this.#child.exitCode === null) {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    }
    this.#child.kill();
  }
}
