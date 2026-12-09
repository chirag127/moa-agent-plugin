// Reliability tests: typed reference status, roster checks, debate gating and anonymous peers.
// Idea credit: Shubhamsaboo/awesome-llm-apps commit 23fb1d1d (Apache-2.0).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classify } from '../src/agent.ts';
import { assignLabels, checkReferences, labelName } from '../src/moa.ts';
import { RpcPeer } from '../src/rpc.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
type CallResult = { content: Array<{ text: string }>; isError?: boolean };
interface Req {
  model: string;
  messages: Array<{ role: string; content: string | null }>;
}
type Out = { status: number; json: unknown };

/** Fake gateway driven by a per-request handler. */
function gateway(handle: (r: Req) => Out) {
  const seen: Req[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      const r = JSON.parse(body) as Req;
      seen.push(r);
      const out = handle(r);
      res.writeHead(out.status, { 'content-type': 'application/json' });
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

/** A reply with a finish_reason; null leaves the field out. */
const reply = (content: string, finish: string | null = 'stop'): Out => ({
  status: 200,
  json: {
    choices: [{ message: { role: 'assistant', content }, ...(finish === null ? {} : { finish_reason: finish }) }],
  },
});
const bad: Out = { status: 400, json: { error: { message: 'bad model' } } };

async function call(env: Record<string, string>, name: string, args: Record<string, unknown>): Promise<CallResult> {
  const child = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, MOA_RETRIES: '0', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const peer = new RpcPeer(child.stdout, child.stdin);
  try {
    await peer.request(
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      10_000,
    );
    peer.notify('notifications/initialized');
    return (await peer.request('tools/call', { name, arguments: args }, 30_000)) as CallResult;
  } finally {
    child.stdin.end();
    child.kill();
  }
}

const aggPrompt = (seen: Req[]) =>
  seen
    .filter(r => r.model === 'agg')
    .flatMap(r => r.messages.map(m => m.content ?? ''))
    .join('\n');

test('classify maps finish_reason to a typed status', () => {
  assert.deepEqual(classify('stop', 'hi'), { status: 'ok' });
  assert.deepEqual(classify('length', 'hi'), { status: 'truncated' });
  assert.deepEqual(classify(null, 'hi'), { status: 'unknown' });
  assert.equal(classify('stop', '  ').status, 'error');
  assert.equal(classify('content_filter', 'hi').status, 'error');
});

test('checkReferences rejects an empty list, blank models and duplicate model:role pairs', () => {
  assert.throws(() => checkReferences([]), /No reference models/);
  assert.throws(() => checkReferences([{ model: ' ', role: 'planner' }]), /blank model name/);
  assert.throws(
    () =>
      checkReferences([
        { model: 'a', role: 'critic' },
        { model: 'b', role: 'planner' },
        { model: 'a', role: 'critic' },
      ]),
    /Duplicate reference a:critic/,
  );
  // The same model in two roles is allowed.
  checkReferences([
    { model: 'a', role: 'critic' },
    { model: 'a', role: 'planner' },
  ]);
});

test('labels come from a reproducible shuffle seeded by the task text', () => {
  const refs = 'abcdefgh'.split('').map(model => ({ model, role: 'planner' }));
  const one = assignLabels(refs, 'task one');
  assert.deepEqual(assignLabels(refs, 'task one'), one);
  assert.deepEqual(
    one.map(a => a.label),
    'ABCDEFGH'.split('').map(l => `Adviser ${l}`),
  );
  assert.deepEqual(new Set(one.map(a => a.ref.model)), new Set('abcdefgh'));
  const orders = new Set(
    ['t1', 't2', 't3', 't4', 't5'].map(t =>
      assignLabels(refs, t)
        .map(a => a.ref.model)
        .join(''),
    ),
  );
  assert.ok(orders.size > 1, 'different tasks should give different orders');
  assert.equal(labelName(0), 'A');
  assert.equal(labelName(25), 'Z');
  assert.equal(labelName(26), 'AA');
});

test('zero successes: error result, and the aggregator is never called', async () => {
  const gw = await gateway(r => (r.model === 'agg' ? reply('MERGED') : bad));
  try {
    const r = await call({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-x,ref-y', MOA_AGGREGATOR: 'agg' }, 'moa_advise', {
      task: 'Q',
    });
    assert.equal(r.isError, true);
    const text = r.content[0].text;
    assert.match(text, /^ERROR: Every reference model failed/);
    assert.equal(gw.seen.filter(s => s.model === 'agg').length, 0);
    const [head, rest = ''] = text.split('# Raw answers');
    assert.ok(!/ref-x|ref-y/.test(head), `error head names a model: ${head}`);
    const [raw, notes = ''] = rest.split('# Notes');
    assert.match(raw, /### Adviser [AB], status error: ref-x \(/);
    assert.match(notes, /Adviser A failed and was not sent to the aggregator: HTTP 400/);
    assert.match(notes, /Adviser B failed and was not sent to the aggregator: HTTP 400/);
    assert.ok(!/ref-x|ref-y/.test(notes), `Notes name a model: ${notes}`);
  } finally {
    gw.close();
  }
});

test('a debate where every reference fails keeps Raw answers and the skipped-round note', async () => {
  const gw = await gateway(r => (r.model === 'agg' ? reply('MERGED') : bad));
  try {
    const r = await call({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-x,ref-y', MOA_AGGREGATOR: 'agg' }, 'moa_debate', {
      task: 'A or B?',
    });
    assert.equal(r.isError, true);
    const text = r.content[0].text;
    assert.match(text, /Every reference model failed/);
    assert.match(text, /# Raw answers\n/);
    const notes = text.split('# Notes\n')[1] ?? '';
    assert.match(notes, /Debate round 2 skipped: 0 of 2 advisers succeeded/);
    assert.match(notes, /Adviser [AB] failed/);
    assert.equal(gw.seen.filter(s => s.model === 'ref-x').length, 1);
    assert.equal(gw.seen.filter(s => s.model === 'agg').length, 0);
  } finally {
    gw.close();
  }
});

test('an adviser naming itself, its role or a peer is scrubbed before peers and the aggregator see it', async () => {
  const say: Record<string, string> = {
    haiku: 'I am haiku, acting as critic. As the critic I say sonnet is wrong.',
    sonnet: "Playing devil's advocate: SONNET thinks option two. Keep the query planner.",
    opus: 'My role is planner. Ship option one.',
  };
  const gw = await gateway(r => reply(r.model === 'agg' ? 'MERGED' : (say[r.model] ?? 'x')));
  try {
    const r = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'haiku:critic,sonnet:devil,opus:planner', MOA_AGGREGATOR: 'agg' },
      'moa_debate',
      { task: 'Which option?' },
    );
    assert.equal(r.isError, undefined, r.content[0].text);
    const round2 = gw.seen.filter(s => s.model !== 'agg' && s.messages[1]?.content?.includes('All advisers answered'));
    assert.equal(round2.length, 3);
    const outgoing = [...round2.map(s => s.messages[1].content ?? ''), aggPrompt(gw.seen)];
    for (const text of outgoing) {
      assert.doesNotMatch(text, /haiku|sonnet|opus/i);
      assert.doesNotMatch(text, /as critic|the critic|devil's advocate|role is planner/i);
      assert.match(text, /I am \[model\], acting as adviser/);
      assert.match(text, /\[model\] is wrong/);
      // A domain word that is not a self-claimed role stays.
      assert.match(text, /query planner/);
    }
    // Raw answers returned to Claude keep the original text.
    assert.match(r.content[0].text.split('# Raw answers')[1], /I am haiku, acting as critic/);
  } finally {
    gw.close();
  }
});

test('a gateway error that names a peer model does not leak it into Notes', async () => {
  const gw = await gateway(r => {
    if (r.model === 'agg') return reply('MERGED');
    if (r.model === 'ref-bad') {
      return { status: 400, json: { error: { message: 'ref-bad and ref-ok are unavailable for planner tasks' } } };
    }
    return reply('GOOD-TEXT');
  });
  try {
    const r = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-ok,ref-bad', MOA_AGGREGATOR: 'agg' },
      'moa_advise',
      { task: 'Q' },
    );
    assert.equal(r.isError, undefined, r.content[0].text);
    const notes = r.content[0].text.split('# Notes')[1] ?? '';
    assert.match(notes, /the model and another model are unavailable/);
    assert.ok(!/ref-ok|ref-bad/.test(notes), `Notes name a model: ${notes}`);
  } finally {
    gw.close();
  }
});

test('only unknown answers (no finish_reason) count as zero successes', async () => {
  const gw = await gateway(r => (r.model === 'agg' ? reply('MERGED') : reply('maybe cut', null)));
  try {
    const r = await call({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-x', MOA_AGGREGATOR: 'agg' }, 'moa_advise', {
      task: 'Q',
    });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /status unknown/);
    assert.equal(gw.seen.filter(s => s.model === 'agg').length, 0);
  } finally {
    gw.close();
  }
});

test('duplicate references are rejected before any model request', async () => {
  const gw = await gateway(() => reply('ok'));
  try {
    const dup = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a:critic,ref-a:critic', MOA_AGGREGATOR: 'agg' },
      'moa_advise',
      { task: 'Q' },
    );
    assert.equal(dup.isError, true);
    assert.match(dup.content[0].text, /Duplicate reference ref-a:critic/);
    const viaModels = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a:planner,ref-b:critic', MOA_AGGREGATOR: 'agg' },
      'moa_advise',
      { task: 'Q', models: ['ref-a', 'ref-a'] },
    );
    assert.equal(viaModels.isError, true);
    assert.match(viaModels.content[0].text, /Duplicate reference ref-a:planner/);
    const blank = await call({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a', MOA_AGGREGATOR: 'agg' }, 'moa_advise', {
      task: 'Q',
      models: [' '],
    });
    assert.equal(blank.isError, true);
    assert.match(blank.content[0].text, /blank entry/);
    assert.equal(gw.seen.length, 0);
  } finally {
    gw.close();
  }
});

test('length answers go to the aggregator flagged; missing finish_reason answers do not', async () => {
  const gw = await gateway(r => {
    if (r.model === 'agg') return reply('MERGED');
    if (r.model === 'ref-trunc') return reply('TRUNC-TEXT', 'length');
    if (r.model === 'ref-unknown') return reply('UNKNOWN-TEXT', null);
    return reply('OK-TEXT');
  });
  try {
    const r = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-ok,ref-trunc,ref-unknown', MOA_AGGREGATOR: 'agg' },
      'moa_advise',
      { task: 'Q' },
    );
    assert.equal(r.isError, undefined, r.content[0].text);
    const prompt = aggPrompt(gw.seen);
    assert.match(prompt, /OK-TEXT/);
    assert.match(prompt, /\[truncated: [^\]]*\]\nTRUNC-TEXT/);
    assert.doesNotMatch(prompt, /UNKNOWN-TEXT/);
    assert.equal(prompt.match(/^## Adviser /gm)?.length, 2);
    const text = r.content[0].text;
    assert.match(text, /# Notes\n[\s\S]*hit the length limit/);
    assert.match(text, /sent no finish_reason/);
    assert.match(text, /status truncated: ref-trunc/);
    assert.match(text, /status unknown: ref-unknown/);
  } finally {
    gw.close();
  }
});

test('a failed reference is left out of the aggregator prompt and listed in Notes', async () => {
  const gw = await gateway(r => {
    if (r.model === 'agg') return reply('MERGED');
    if (r.model === 'ref-bad') return bad;
    return reply('GOOD-TEXT');
  });
  try {
    const r = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a,ref-bad', MOA_AGGREGATOR: 'agg' },
      'moa_advise',
      { task: 'Q' },
    );
    const prompt = aggPrompt(gw.seen);
    assert.match(prompt, /GOOD-TEXT/);
    assert.doesNotMatch(prompt, /ERROR|HTTP 400|bad model/);
    assert.equal(prompt.match(/^## Adviser /gm)?.length, 1);
    assert.match(r.content[0].text, /# Notes\n[\s\S]*Adviser [AB] failed and was not sent to the aggregator: HTTP 400/);
  } finally {
    gw.close();
  }
});

test('debate round 2 runs only for references that succeeded in round 1', async () => {
  const gw = await gateway(r => {
    if (r.model === 'agg') return reply('MERGED');
    if (r.model === 'ref-bad') return bad;
    return reply(`answer ${r.messages.length}`);
  });
  try {
    await call({ MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a,ref-b,ref-bad', MOA_AGGREGATOR: 'agg' }, 'moa_debate', {
      task: 'A or B?',
    });
    assert.equal(gw.seen.filter(s => s.model === 'ref-a').length, 2);
    assert.equal(gw.seen.filter(s => s.model === 'ref-b').length, 2);
    assert.equal(gw.seen.filter(s => s.model === 'ref-bad').length, 1);
  } finally {
    gw.close();
  }
});

test('debate round 2 is skipped when fewer than 2 references succeeded, and Notes say so', async () => {
  const gw = await gateway(r => {
    if (r.model === 'agg') return reply('MERGED');
    if (r.model === 'ref-bad') return bad;
    return reply('ONLY-ONE');
  });
  try {
    const r = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a,ref-bad', MOA_AGGREGATOR: 'agg' },
      'moa_debate',
      { task: 'A or B?' },
    );
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.equal(gw.seen.filter(s => s.model === 'ref-a').length, 1);
    assert.match(r.content[0].text, /# Notes\n[\s\S]*Debate round 2 skipped: 1 of 2 advisers succeeded/);
  } finally {
    gw.close();
  }
});

test('no model names or peer roles inside the prompts sent to advisers and the aggregator', async () => {
  const names = ['alpha-model', 'bravo-model', 'charlie-model'];
  const say: Record<string, string> = {
    'alpha-model': 'Pick option one.',
    'bravo-model': 'Option two is safer.',
    'charlie-model': 'Consider a third path.',
  };
  const gw = await gateway(r => reply(r.model === 'agg' ? 'MERGED' : (say[r.model] ?? 'x')));
  try {
    const r = await call(
      {
        MOA_BASE_URL: gw.url,
        MOA_REFERENCES: 'alpha-model:planner,bravo-model:critic,charlie-model:devil',
        MOA_AGGREGATOR: 'agg',
      },
      'moa_debate',
      { task: 'Which option should we ship?' },
    );
    assert.equal(r.isError, undefined, r.content[0].text);
    for (const req of gw.seen) {
      const text = req.messages.map(m => m.content ?? '').join('\n');
      for (const n of names) assert.ok(!text.includes(n), `${req.model} prompt contains ${n}`);
    }
    // Round 2 user prompts and every aggregator message: no roles of any adviser.
    const round2 = gw.seen.filter(s => s.model !== 'agg' && s.messages[1]?.content?.includes('All advisers answered'));
    assert.equal(round2.length, 3);
    const peerText = [...round2.map(s => s.messages[1].content ?? ''), aggPrompt(gw.seen)].join('\n');
    assert.doesNotMatch(peerText, /planner|critic|devil/i);
    assert.match(peerText, /## Adviser A\n/);
    // The private label-to-model map is only in the Raw answers section returned to Claude.
    const text = r.content[0].text;
    const [aggregated, raw] = text.split('# Raw answers');
    for (const n of names) assert.ok(!aggregated.includes(n), `aggregated section names ${n}`);
    for (const n of names) assert.match(raw, new RegExp(`### Adviser [ABC], status ok: ${n} \\(`));
  } finally {
    gw.close();
  }
});

test('a double failure (tool round trip, then no-tools fallback) keeps model names out of Notes', async () => {
  let secretCalls = 0;
  const gw = await gateway(r => {
    if (r.model === 'agg') return reply('MERGED');
    if (r.model === 'search') return reply('FOUND');
    if (r.model === 'secret-model-x') {
      secretCalls++;
      if (secretCalls === 1) {
        return {
          status: 200,
          json: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 't1', type: 'function', function: { name: 'web_search', arguments: '{"query":"q"}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        };
      }
      return { status: 502, json: { error: { message: 'invalid tool call' } } };
    }
    return reply('GOOD-TEXT');
  });
  try {
    const r = await call(
      {
        MOA_BASE_URL: gw.url,
        MOA_REFERENCES: 'secret-model-x,ref-ok',
        MOA_AGGREGATOR: 'agg',
        MOA_SEARCH_MODEL: 'search',
      },
      'moa_advise',
      { task: 'Q' },
    );
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.equal(secretCalls, 3, 'first call, tool round trip, then the no-tools fallback');
    const text = r.content[0].text;
    const notes = text.split('# Notes')[1] ?? '';
    assert.match(notes, /Adviser [AB] failed and was not sent to the aggregator: .*fallback without tools also failed/);
    assert.ok(!notes.includes('secret-model-x'), `Notes leak the model name: ${notes}`);
    assert.ok(!aggPrompt(gw.seen).includes('secret-model-x'), 'aggregator prompt leaks the model name');
    assert.match(text.split('# Notes')[0], /: secret-model-x \(/);
  } finally {
    gw.close();
  }
});

test('a failing aggregator is retried, and Notes say how many attempts it took', async () => {
  let aggCalls = 0;
  const gw = await gateway(r => {
    if (r.model === 'agg') {
      aggCalls++;
      return aggCalls <= 2 ? { status: 500, json: { error: { message: 'busy' } } } : reply('MERGED-AFTER-RETRY');
    }
    return reply('GOOD-TEXT');
  });
  try {
    const r = await call(
      { MOA_BASE_URL: gw.url, MOA_REFERENCES: 'ref-a,ref-b', MOA_AGGREGATOR: 'agg', MOA_MAX_RETRY_WAIT_MS: '5' },
      'moa_advise',
      { task: 'Q' },
    );
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.equal(aggCalls, 3);
    const text = r.content[0].text;
    const [head, rest = ''] = text.split('# Raw answers');
    assert.match(head, /MERGED-AFTER-RETRY/);
    const notes = rest.split('# Notes')[1] ?? '';
    assert.match(notes, /The aggregator failed 2 times and succeeded on attempt 3/);
    assert.doesNotMatch(notes, /Aggregator failed:/);
  } finally {
    gw.close();
  }
});

test('an aggregator that always fails is tried 1 + MOA_AGGREGATOR_RETRIES times, and raw answers stay', async () => {
  const gw = await gateway(r =>
    r.model === 'agg' ? { status: 500, json: { error: { message: 'down' } } } : reply('GOOD-TEXT'),
  );
  try {
    const env = {
      MOA_BASE_URL: gw.url,
      MOA_REFERENCES: 'ref-a,ref-b',
      MOA_AGGREGATOR: 'agg',
      MOA_MAX_RETRY_WAIT_MS: '5',
    };
    const r = await call(env, 'moa_advise', { task: 'Q' });
    // Default MOA_AGGREGATOR_RETRIES is 3, so 4 attempts in all.
    assert.equal(gw.seen.filter(s => s.model === 'agg').length, 4);
    const text = r.content[0].text;
    const [head, rest = ''] = text.split('# Raw answers');
    assert.match(head, /\(none\)/);
    const [raw, notes = ''] = rest.split('# Notes');
    assert.match(raw, /GOOD-TEXT/);
    assert.match(notes, /The aggregator failed after 4 attempts/);
    assert.match(notes, /Aggregator failed: .*HTTP 500/);

    gw.seen.length = 0;
    await call({ ...env, MOA_AGGREGATOR_RETRIES: '1' }, 'moa_advise', { task: 'Q' });
    assert.equal(gw.seen.filter(s => s.model === 'agg').length, 2);
  } finally {
    gw.close();
  }
});
