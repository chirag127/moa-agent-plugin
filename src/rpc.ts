// Newline-delimited JSON-RPC 2.0 over stdio-style streams, as the MCP stdio transport uses.
// One class serves both sides: this MCP server and the nested MCP clients it talks to.
import type { Readable, Writable } from 'node:stream';

interface RpcErrorBody {
  code: number;
  message: string;
}
interface Message {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: RpcErrorBody;
}
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export class RpcFailure extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const reasonOf = (signal: AbortSignal) =>
  signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'cancelled'));

export class RpcPeer {
  onRequest: (method: string, params: unknown, id: number | string) => Promise<unknown> = async method => {
    throw new RpcFailure(-32601, `Method not found: ${method}`);
  };
  onNotification: (method: string, params: unknown) => void = () => {};
  onClose: () => void = () => {};
  #out: Writable;
  #nextId = 1;
  #pending = new Map<number | string, Pending>();
  #buf = '';
  #closed = false;

  constructor(input: Readable, output: Writable) {
    this.#out = output;
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => this.#onData(chunk));
    input.on('end', () => this.#close(new Error('stream ended')));
    input.on('error', (error: Error) => this.#close(error));
    output.on('error', (error: Error) => this.#close(error));
  }

  /** Send a request. An abort rejects at once and tells the peer with notifications/cancelled. */
  request(method: string, params?: unknown, timeoutMs = 120_000, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error(`${method}: connection is closed`));
    if (signal?.aborted) return Promise.reject(reasonOf(signal));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        this.notify('notifications/cancelled', { requestId: id, reason: 'cancelled by caller' });
        reject(reasonOf(signal as AbortSignal));
      };
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        signal?.removeEventListener('abort', onAbort);
        this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' });
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      this.#pending.set(id, {
        resolve: value => {
          settle();
          resolve(value);
        },
        reject: error => {
          settle();
          reject(error);
        },
      });
      this.#send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.#send({ jsonrpc: '2.0', method, params });
  }

  #send(message: Message): void {
    if (this.#closed) return;
    try {
      this.#out.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.#close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #onData(chunk: string): void {
    this.#buf += chunk;
    for (let i = this.#buf.indexOf('\n'); i >= 0; i = this.#buf.indexOf('\n')) {
      const line = this.#buf.slice(0, i).trim();
      this.#buf = this.#buf.slice(i + 1);
      if (line) this.#onLine(line);
    }
  }

  #onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    // Only single JSON objects are valid here; null, arrays (batches) and scalars are rejected.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.#send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const message = parsed as Message;
    const { id, method } = message;
    // A message with a method field that is not a string is an invalid request, not a reply.
    if ('method' in message && typeof method !== 'string') {
      const replyId = typeof id === 'string' || typeof id === 'number' ? id : null;
      this.#send({ jsonrpc: '2.0', id: replyId, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    if (typeof method === 'string' && id !== undefined && id !== null) {
      Promise.resolve()
        .then(() => this.onRequest(method, message.params, id))
        .then(
          result => this.#send({ jsonrpc: '2.0', id, result }),
          (error: unknown) =>
            this.#send({
              jsonrpc: '2.0',
              id,
              error: {
                code: error instanceof RpcFailure ? error.code : -32603,
                message: error instanceof Error ? error.message : String(error),
              },
            }),
        );
    } else if (typeof method === 'string') {
      try {
        this.onNotification(method, message.params);
      } catch {
        // A bad notification must never take the connection down.
      }
    } else if (id !== undefined && id !== null) {
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else pending.resolve(message.result);
    }
  }

  #close(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.onClose();
  }
}
