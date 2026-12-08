// Regression tests for bugs found in review: bad JSON-RPC lines, cancel scope, nested
// tool cancel, nested spawn errors, unbounded retry-after, and over-eager fallback.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RpcPeer } from '../src/rpc.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
type CallResult = { content: Array<{ text: string }>; isError?: boolean };
interface Req {
  model: string;
  messages: Array<{ role: string; content: string | null }>;
  tools?: Array<{ function: { name: string } }>;
}

/** Fake gateway driven by a per-request handler. */
function gateway(
  handle: (r: Req, n: number) => Promise<{ status: number; json: unknown; headers?: Record<string, string> }>,
) {
  const seen: Req[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', async () => {
      const r = JSON.parse(body) as Req;
      seen.push(r);
      const out = await handle(r, seen.filter(s => s.model === r.model).length);
      res.writeHead(out.status, { 'content-type': 'application/json', ...(out.headers ?? {}) });
      res.end(JSON.stringify(out.json));
    });
  });
  return new Promise<{ url: string; seen: Req[]; close: () => void }>(resolve =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/v1`, seen, close: () => server.close() });
    }),
  );
}

const reply = (content: string | null, extra: object = {}) => ({
  status: 200,
  json: { choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason: 'stop' }] },
});
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function startServer(env: Record<string, string>) {
  const child = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const exited = new Promise<number | null>(r => child.on('exit', code => r(code)));
  const peer = new RpcPeer(child.stdout, child.stdin);
  return { child, peer, exited };
}

async function init(peer: RpcPeer) {
  await peer.request(
    'initialize',
    { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    10_000,
  );
  peer.notify('notifications/initialized');
}

test('a bare null or array line does not crash the server', async () => {
  const s = startServer({});
  try {
    await init(s.peer);
    s.child.stdin.write('null\n[1,2]\n42\n');
    const { tools } = (await s.peer.request('tools/list', {}, 10_000)) as { tools: unknown[] };
    assert.equal(tools.length, 4);
  } finally {
    s.child.kill();
  }
});

test('cancelling one call leaves another running call alone', async () => {
  const gw = await gateway(async r => {
    await sleep(1500);
    return reply(r.model === 'agg' ? 'MERGED' : `${r.model} ok`);
  });
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg' });
  try {
    await init(s.peer); // request id 1
    const a = s.peer.request('tools/call', { name: 'moa_advise', arguments: { task: 'A' } }, 30_000); // id 2
    const b = s.peer.request('tools/call', { name: 'moa_advise', arguments: { task: 'B' } }, 30_000); // id 3
    await sleep(300);
    s.peer.notify('notifications/cancelled', { requestId: 2 });
    const rb = (await b) as CallResult;
    assert.equal(rb.isError, undefined, rb.content[0].text);
    assert.match(rb.content[0].text, /MERGED/);
    const ra = (await a) as CallResult;
    assert.equal(ra.isError, true);
  } finally {
    s.child.kill();
    gw.close();
  }
});

test('cancel stops a running nested tool call quickly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-rb-'));
  const cfg = path.join(dir, 'mcp.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      mcpServers: { slow: { command: process.execPath, args: [path.join(root, 'test/fixtures/slow-mcp.ts')] } },
    }),
  );
  const gw = await gateway(async r =>
    r.messages.some(m => m.role === 'tool')
      ? reply('after tool')
      : reply(null, {
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'mcp__slow__slow', arguments: '{"ms":20000}' } },
          ],
        }),
  );
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg', MOA_MCP_CONFIG: cfg });
  try {
    await init(s.peer);
    const call = s.peer.request('tools/call', { name: 'moa_advise', arguments: { task: 'Q' } }, 60_000); // id 2
    await sleep(2500);
    const t0 = performance.now();
    s.peer.notify('notifications/cancelled', { requestId: 2 });
    await call;
    assert.ok(performance.now() - t0 < 5000, `reply took ${Math.round(performance.now() - t0)} ms after cancel`);
  } finally {
    s.child.kill();
    gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a nested server whose spawn throws does not break the other nested servers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-rb-'));
  const cfg = path.join(dir, 'mcp.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      mcpServers: {
        broken: { command: 'bad\u0000command' },
        echo: { command: process.execPath, args: [path.join(root, 'test/fixtures/echo-mcp.ts')] },
      },
    }),
  );
  const gw = await gateway(async r => {
    if (r.model === 'agg') return reply('MERGED');
    return r.messages.some(m => m.role === 'tool')
      ? reply(`tool said: ${r.messages.find(m => m.role === 'tool')?.content}`)
      : reply(null, {
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'mcp__echo__echo', arguments: '{"text":"hi"}' } },
          ],
        });
  });
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg', MOA_MCP_CONFIG: cfg });
  try {
    await init(s.peer);
    const r = (await s.peer.request(
      'tools/call',
      { name: 'moa_advise', arguments: { task: 'Q' } },
      30_000,
    )) as CallResult;
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.match(r.content[0].text, /tool said: echo: hi/);
    assert.match(r.content[0].text, /broken:/);
  } finally {
    s.child.kill();
    gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a nested server that writes a null line does not kill the moa server', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-rb-'));
  const cfg = path.join(dir, 'mcp.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      mcpServers: { slow: { command: process.execPath, args: [path.join(root, 'test/fixtures/slow-mcp.ts')] } },
    }),
  );
  const gw = await gateway(async r => {
    if (r.model === 'agg') return reply('MERGED');
    return r.messages.some(m => m.role === 'tool')
      ? reply('after spam')
      : reply(null, {
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mcp__slow__spam', arguments: '{}' } }],
        });
  });
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg', MOA_MCP_CONFIG: cfg });
  try {
    await init(s.peer);
    const r = (await s.peer.request(
      'tools/call',
      { name: 'moa_advise', arguments: { task: 'Q' } },
      30_000,
    )) as CallResult;
    assert.match(r.content[0].text, /after spam/);
  } finally {
    s.child.kill();
    gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a huge retry-after is capped by MOA_MAX_RETRY_WAIT_MS', async () => {
  const gw = await gateway(async (r, n) =>
    r.model === 'ref-a' && n === 1
      ? { status: 503, json: { error: { message: 'busy' } }, headers: { 'retry-after': '3600' } }
      : reply(r.model === 'agg' ? 'MERGED' : 'ok'),
  );
  const s = startServer({
    MOA_BASE_URL: gw.url,
    MOA_REFERENCES: 'ref-a',
    MOA_AGGREGATOR: 'agg',
    MOA_MAX_RETRY_WAIT_MS: '300',
  });
  try {
    await init(s.peer);
    const t0 = performance.now();
    const r = (await s.peer.request(
      'tools/call',
      { name: 'moa_advise', arguments: { task: 'Q' } },
      30_000,
    )) as CallResult;
    assert.match(r.content[0].text, /MERGED/);
    assert.ok(performance.now() - t0 < 5000);
  } finally {
    s.child.kill();
    gw.close();
  }
});

test('no no-tools fallback when the model fails before any tool round trip', async () => {
  const gw = await gateway(async r =>
    r.model === 'ref-bad'
      ? { status: 400, json: { error: { message: 'bad' } } }
      : reply(r.model === 'agg' ? 'MERGED' : 'ok'),
  );
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a,ref-bad', MOA_AGGREGATOR: 'agg' });
  try {
    await init(s.peer);
    await s.peer.request('tools/call', { name: 'moa_advise', arguments: { task: 'Q' } }, 30_000);
    assert.equal(gw.seen.filter(x => x.model === 'ref-bad').length, 1);
  } finally {
    s.child.kill();
    gw.close();
  }
});

test('the server exits on SIGTERM', {
  skip: process.platform === 'win32' ? 'signals are not delivered on Windows' : false,
}, async () => {
  const s = startServer({});
  await init(s.peer);
  s.child.kill('SIGTERM');
  // With the handler the server calls process.exit(0); without it the exit code is null.
  assert.equal(await s.exited, 0);
});

function hangConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-rb-'));
  const cfg = path.join(dir, 'mcp.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      mcpServers: { hang: { command: process.execPath, args: [path.join(root, 'test/fixtures/hang-mcp.ts')] } },
    }),
  );
  return { dir, cfg };
}

test('cancel works while nested servers are still starting', async () => {
  const { dir, cfg } = hangConfig();
  const gw = await gateway(async r => reply(r.model === 'agg' ? 'MERGED' : 'ok'));
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg', MOA_MCP_CONFIG: cfg });
  try {
    await init(s.peer);
    const call = s.peer.request('tools/call', { name: 'moa_advise', arguments: { task: 'Q' } }, 90_000); // id 2
    await sleep(1000);
    const t0 = performance.now();
    s.peer.notify('notifications/cancelled', { requestId: 2 });
    await call;
    assert.ok(performance.now() - t0 < 5000, `reply took ${Math.round(performance.now() - t0)} ms after cancel`);
  } finally {
    s.child.kill();
    gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shutdown does not wait for nested servers that are still starting', async () => {
  const { dir, cfg } = hangConfig();
  const gw = await gateway(async r => reply(r.model === 'agg' ? 'MERGED' : 'ok'));
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg', MOA_MCP_CONFIG: cfg });
  try {
    await init(s.peer);
    void s.peer.request('tools/call', { name: 'moa_advise', arguments: { task: 'Q' } }, 90_000).catch(() => {});
    await sleep(1000);
    const t0 = performance.now();
    s.child.stdin.end();
    await s.exited;
    assert.ok(performance.now() - t0 < 10_000, `exit took ${Math.round(performance.now() - t0)} ms`);
  } finally {
    s.child.kill();
    gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a null server entry in the nested config does not break the other servers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-rb-'));
  const cfg = path.join(dir, 'mcp.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      mcpServers: {
        x: null,
        echo: { command: process.execPath, args: [path.join(root, 'test/fixtures/echo-mcp.ts')] },
      },
    }),
  );
  const gw = await gateway(async r => {
    if (r.model === 'agg') return reply('MERGED');
    return r.messages.some(m => m.role === 'tool')
      ? reply(`tool said: ${r.messages.find(m => m.role === 'tool')?.content}`)
      : reply(null, {
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'mcp__echo__echo', arguments: '{"text":"hi"}' } },
          ],
        });
  });
  const s = startServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg', MOA_MCP_CONFIG: cfg });
  try {
    await init(s.peer);
    const r = (await s.peer.request(
      'tools/call',
      { name: 'moa_advise', arguments: { task: 'Q' } },
      30_000,
    )) as CallResult;
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.match(r.content[0].text, /tool said: echo: hi/);
  } finally {
    s.child.kill();
    gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a request whose method is not a string gets an Invalid Request reply with its id', async () => {
  const s = startServer({});
  try {
    await init(s.peer);
    let raw = '';
    s.child.stdout.on('data', (d: string) => (raw += d));
    s.child.stdin.write('{"jsonrpc":"2.0","id":99,"method":7}\n');
    for (let i = 0; i < 50 && !raw.includes('"id":99'); i++) await sleep(100);
    assert.match(raw, /"id":99,"error":\{"code":-32600/);
  } finally {
    s.child.kill();
  }
});

test('a model with "tool" in its name gets no fallback when it fails before tool use', async () => {
  const gw = await gateway(async r =>
    r.model === 'tool-model'
      ? { status: 500, json: { error: { message: 'busy' } } }
      : reply(r.model === 'agg' ? 'MERGED' : 'ok'),
  );
  const s = startServer({
    MOA_BASE_URL: gw.url,
    MOA_REFERENCES: 'ref-a,tool-model',
    MOA_AGGREGATOR: 'agg',
    MOA_RETRIES: '0',
  });
  try {
    await init(s.peer);
    await s.peer.request('tools/call', { name: 'moa_advise', arguments: { task: 'Q' } }, 30_000);
    assert.equal(gw.seen.filter(x => x.model === 'tool-model').length, 1);
  } finally {
    s.child.kill();
    gw.close();
  }
});
