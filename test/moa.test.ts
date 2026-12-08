// End-to-end tests against a fake OpenAI-compatible server and a fake nested MCP server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseReferences } from '../src/config.ts';
import { RpcPeer } from '../src/rpc.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface Req {
  model: string;
  messages: Array<{ role: string; content: string | null; tool_calls?: unknown[] }>;
  tools?: Array<{ function: { name: string } }>;
}

/** Fake gateway. References call one tool on their first step, then answer. */
function fakeGateway(opts: {
  failModel?: string;
  rateLimitOnce?: string;
  useTool?: string;
  toolRoundTripFails?: string;
}) {
  const seen: Req[] = [];
  const limited = new Set<string>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      const r = JSON.parse(body) as Req;
      seen.push(r);
      const send = (status: number, json: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(json));
      };
      if (r.model === opts.rateLimitOnce && !limited.has(r.model)) {
        limited.add(r.model);
        return send(429, { error: { message: 'slow down' } }, { 'retry-after': '0' });
      }
      if (r.model === opts.failModel) return send(400, { error: { message: 'bad model' } });
      if (r.model === opts.toolRoundTripFails && r.messages.some(m => m.role === 'tool')) {
        return send(400, { error: { message: 'invalid tool call' } });
      }
      const msg = (content: string | null, extra: object = {}) =>
        send(200, {
          choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason: 'stop' }],
          ...extra,
        });
      if (r.model === 'search-model')
        return send(200, {
          choices: [{ message: { role: 'assistant', content: 'Node 26 is LTS.' } }],
          citations: ['https://nodejs.org/'],
        });
      if (r.model === 'agg-model')
        return msg(`MERGED from ${r.messages.at(-1)?.content?.match(/## /g)?.length ?? 0} advisers`);
      const toolName = opts.useTool ?? 'web_search';
      const hasTool = r.tools?.some(t => t.function.name === toolName);
      const usedTool = r.messages.some(m => m.role === 'tool');
      if (hasTool && !usedTool) {
        const args = toolName === 'web_search' ? { query: 'node lts' } : { text: 'hi' };
        return msg(null, {
          tool_calls: [{ id: 'c1', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }],
        });
      }
      const toolOut = r.messages.find(m => m.role === 'tool')?.content ?? 'none';
      return msg(`${r.model} advice; tool said: ${toolOut.split('\n')[0]}`);
    });
  });
  return new Promise<{ url: string; seen: Req[]; close: () => void }>(resolve =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/v1`, seen, close: () => server.close() });
    }),
  );
}

async function withServer(env: Record<string, string>, fn: (peer: RpcPeer) => Promise<void>) {
  const child = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const peer = new RpcPeer(child.stdout, child.stdin);
  try {
    await peer.request(
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      10_000,
    );
    peer.notify('notifications/initialized');
    await fn(peer);
  } finally {
    child.stdin.end();
    child.kill();
  }
}

type CallResult = { content: Array<{ text: string }>; isError?: boolean };

test('parseReferences keeps explicit roles and cycles defaults', () => {
  assert.deepEqual(parseReferences('a:critic, b, c, d:verifier, e'), [
    { model: 'a', role: 'critic' },
    { model: 'b', role: 'critic' },
    { model: 'c', role: 'devil' },
    { model: 'd', role: 'verifier' },
    { model: 'e', role: 'critic' },
  ]);
  assert.deepEqual(parseReferences('vendor:model-x'), [{ model: 'vendor:model-x', role: 'planner' }]);
});

test('loadConfig names the missing setting', () => {
  assert.throws(() => loadConfig({}), /MOA_BASE_URL/);
  assert.throws(() => loadConfig({ MOA_BASE_URL: 'http://x/v1' }), /MOA_REFERENCES/);
  assert.throws(() => loadConfig({ MOA_BASE_URL: 'http://x/v1', MOA_REFERENCES: 'a' }), /MOA_AGGREGATOR/);
  assert.throws(
    () => loadConfig({ MOA_BASE_URL: 'http://x/v1', MOA_REFERENCES: 'a', MOA_AGGREGATOR: 'b', MOA_MAX_STEPS: '0' }),
    /MOA_MAX_STEPS/,
  );
  const cfg = loadConfig({ MOA_BASE_URL: 'http://x/v1///', MOA_REFERENCES: 'a', MOA_AGGREGATOR: 'b' });
  assert.equal(cfg.baseUrl, 'http://x/v1');
});

test('lists the four tools', async () => {
  await withServer({}, async peer => {
    const { tools } = (await peer.request('tools/list', {}, 10_000)) as { tools: Array<{ name: string }> };
    assert.deepEqual(
      tools.map(t => t.name),
      ['moa_plan', 'moa_critique', 'moa_advise', 'moa_debate'],
    );
  });
});

test('moa_plan: references use web search in parallel, aggregator merges, 429 is retried', async () => {
  const gw = await fakeGateway({ rateLimitOnce: 'ref-b' });
  try {
    await withServer(
      {
        MOA_BASE_URL: gw.url,
        MOA_REFERENCES: 'ref-a:planner,ref-b:critic,ref-c:devil',
        MOA_AGGREGATOR: 'agg-model',
        MOA_SEARCH_MODEL: 'search-model',
        MOA_RETRIES: '2',
      },
      async peer => {
        const r = (await peer.request(
          'tools/call',
          { name: 'moa_plan', arguments: { task: 'Build X', context: 'repo Y' } },
          30_000,
        )) as CallResult;
        const text = r.content[0].text;
        assert.equal(r.isError, undefined);
        assert.match(text, /MERGED from 3 advisers/);
        for (const m of ['ref-a', 'ref-b', 'ref-c'])
          assert.match(text, new RegExp(`${m} advice; tool said: Node 26 is LTS\\.`));
        assert.match(text, /tools: web_search/);
        const system = gw.seen.find(s => s.model === 'ref-b')?.messages[0].content ?? '';
        assert.match(system, /adversarial critic/);
      },
    );
  } finally {
    gw.close();
  }
});

test('moa_debate runs a second round that sees the first', async () => {
  const gw = await fakeGateway({});
  try {
    await withServer(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a,ref-b', MOA_AGGREGATOR: 'agg-model' },
      async peer => {
        await peer.request('tools/call', { name: 'moa_debate', arguments: { task: 'A or B?' } }, 30_000);
        const second = gw.seen.filter(s => s.model === 'ref-a').at(-1)?.messages[1].content ?? '';
        assert.match(second, /All advisers answered/);
        // Both round 1 answers reach round 2, with the model names scrubbed.
        assert.equal(second.match(/^## Adviser [AB]\n\[model\] advice; tool said: none$/gm)?.length, 2);
        assert.doesNotMatch(second, /ref-a|ref-b/);
      },
    );
  } finally {
    gw.close();
  }
});

test('one failing reference is reported, the rest still merge', async () => {
  const gw = await fakeGateway({ failModel: 'ref-bad' });
  try {
    await withServer(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a,ref-bad', MOA_AGGREGATOR: 'agg-model' },
      async peer => {
        const r = (await peer.request(
          'tools/call',
          { name: 'moa_advise', arguments: { task: 'Q?' } },
          30_000,
        )) as CallResult;
        assert.match(r.content[0].text, /ref-bad \(critic\)\nERROR: .*HTTP 400/);
        assert.match(r.content[0].text, /MERGED/);
      },
    );
  } finally {
    gw.close();
  }
});

test('a model that rejects tool round trips still answers through the no-tools fallback', async () => {
  const gw = await fakeGateway({ toolRoundTripFails: 'ref-flaky' });
  try {
    await withServer(
      {
        MOA_BASE_URL: gw.url,
        MOA_REFERENCES: 'ref-flaky',
        MOA_AGGREGATOR: 'agg-model',
        MOA_SEARCH_MODEL: 'search-model',
      },
      async peer => {
        const r = (await peer.request(
          'tools/call',
          { name: 'moa_advise', arguments: { task: 'Q?' } },
          30_000,
        )) as CallResult;
        const text = r.content[0].text;
        assert.equal(r.isError, undefined);
        assert.match(text, /fallback: answered without tools/);
        const last = gw.seen.filter(s => s.model === 'ref-flaky').at(-1);
        assert.equal(last?.tools, undefined);
        assert.match(last?.messages[1].content ?? '', /Research gathered so far:\nNode 26 is LTS\./);
      },
    );
  } finally {
    gw.close();
  }
});

test('all references failing is an error result, missing task is an error result', async () => {
  const gw = await fakeGateway({ failModel: 'ref-bad' });
  try {
    await withServer({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-bad', MOA_AGGREGATOR: 'agg-model' }, async peer => {
      const r = (await peer.request(
        'tools/call',
        { name: 'moa_advise', arguments: { task: 'Q?' } },
        30_000,
      )) as CallResult;
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /Every reference model failed/);
      const empty = (await peer.request('tools/call', { name: 'moa_advise', arguments: {} }, 30_000)) as CallResult;
      assert.equal(empty.isError, true);
    });
  } finally {
    gw.close();
  }
});

test('references can call tools of a nested MCP server', async () => {
  const gw = await fakeGateway({ useTool: 'mcp__echo__echo' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-test-'));
  try {
    const cfgFile = path.join(dir, 'mcp.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        mcpServers: {
          echo: { command: process.execPath, args: [path.join(root, 'test/fixtures/echo-mcp.ts')] },
          moa: { command: 'never-started' },
        },
      }),
    );
    await withServer(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg-model', MOA_MCP_CONFIG: cfgFile },
      async peer => {
        const r = (await peer.request(
          'tools/call',
          { name: 'moa_advise', arguments: { task: 'Q?' } },
          30_000,
        )) as CallResult;
        assert.match(r.content[0].text, /ref-a advice; tool said: echo: hi/);
        assert.match(r.content[0].text, /tools: mcp__echo__echo/);
      },
    );
  } finally {
    gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
