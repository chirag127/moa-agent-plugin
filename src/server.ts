// ak-moa MCP server (stdio). Tools: moa_plan, moa_critique, moa_advise, moa_debate.
import { loadConfig } from './config.ts';
import { type Mode, runMoa } from './moa.ts';
import { closeNested, nestedErrors } from './nested.ts';
import { RpcFailure, RpcPeer } from './rpc.ts';

const INPUT = {
  type: 'object',
  properties: {
    task: { type: 'string', description: 'The goal, question, plan or result to advise on' },
    context: { type: 'string', description: 'Relevant facts: files, constraints, errors, the draft plan' },
    models: { type: 'array', items: { type: 'string' }, description: 'Optional: override the reference models' },
  },
  required: ['task'],
};

const TOOLS: Array<{ name: string; mode: Mode; description: string }> = [
  {
    name: 'moa_plan',
    mode: 'plan',
    description:
      "Before a non-trivial task: several models (planner, adversarial critic, devil's advocate) research and propose a plan in parallel; an aggregator merges it into consensus, disagreements, risks and ranked steps.",
  },
  {
    name: 'moa_critique',
    mode: 'critique',
    description:
      'Before calling work done: several models attack the plan or result to find flaws, gaps and unverified claims; the aggregator ranks the fixes.',
  },
  {
    name: 'moa_advise',
    mode: 'advise',
    description: 'Ask several models one question (with web search) and get one merged answer plus each raw answer.',
  },
  {
    name: 'moa_debate',
    mode: 'debate',
    description:
      'Two rounds: models answer, read each other, rebut and revise; the aggregator judges. Use for hard choices with real alternatives.',
  },
];

const peer = new RpcPeer(process.stdin, process.stdout);
const active = new Map<string | number, AbortController>();

peer.onRequest = async (method, params, id) => {
  const p = (params ?? {}) as Record<string, unknown>;
  if (method === 'initialize') {
    return {
      protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'ak-moa', version: '0.2.0' },
      instructions:
        'Mixture of Agents advisers. Call moa_plan at the start of non-trivial work and moa_critique before reporting it done. ' +
        'The advice is input, not orders: you still decide and verify.',
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') {
    return {
      tools: TOOLS.map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: INPUT,
        annotations: { readOnlyHint: true, openWorldHint: true },
      })),
    };
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find(t => t.name === p.name);
    if (!tool) throw new RpcFailure(-32602, `Unknown tool: ${String(p.name)}`);
    const args = (p.arguments ?? {}) as Record<string, unknown>;
    if (typeof args.task !== 'string' || !args.task.trim()) {
      return { content: [{ type: 'text', text: 'ERROR: task is required' }], isError: true };
    }
    const controller = new AbortController();
    // Keyed by the JSON-RPC request id, so notifications/cancelled stops only that call.
    const key = id;
    active.set(key, controller);
    try {
      const cfg = loadConfig();
      const out = await runMoa(
        cfg,
        {
          mode: tool.mode,
          task: args.task,
          context: typeof args.context === 'string' ? args.context : undefined,
          models: Array.isArray(args.models) ? args.models.map(String) : undefined,
        },
        controller.signal,
      );
      // The only place that maps the anonymous labels to models and roles. Peers and the aggregator never see it.
      const raw = out.answers
        .map(
          a =>
            `### ${a.label}, status ${a.status}: ${a.model} (${a.role})${a.toolCalls.length ? `, tools: ${a.toolCalls.join(', ')}` : ''}\n${a.error ? `ERROR: ${a.error}` : a.answer}`,
        )
        .join('\n\n');
      const notes = [
        ...out.notes,
        out.aggregatorError ? `Aggregator failed: ${out.aggregatorError}` : '',
        nestedErrors.length ? `Nested MCP servers that failed to start: ${nestedErrors.join('; ')}` : '',
      ].filter(Boolean);
      const notesText = notes.length ? `\n\n# Notes\n${notes.join('\n')}` : '';
      // When every reference failed, keep the Raw answers and Notes, but mark the result as an error.
      const head = out.failure
        ? `ERROR: ${out.failure}`
        : `# Aggregated advice (${cfg.aggregator})\n${out.aggregate || '(none)'}`;
      const text = `${head}\n\n# Raw answers\n${raw}${notesText}`;
      return { content: [{ type: 'text', text }], ...(out.failure ? { isError: true } : {}) };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `ERROR: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    } finally {
      active.delete(key);
    }
  }
  throw new RpcFailure(-32601, `Method not found: ${method}`);
};

peer.onNotification = (method, params) => {
  if (method !== 'notifications/cancelled') return;
  const requestId = (params as { requestId?: number | string } | undefined)?.requestId;
  if (requestId === undefined) return;
  active.get(requestId)?.abort(new Error('cancelled'));
};

let shuttingDown = false;
function shutdown(reason: string, code: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of active.values()) c.abort(new Error(reason));
  void closeNested().finally(() => process.exit(code));
}

peer.onClose = () => shutdown('client closed', 0);
process.on('SIGTERM', () => shutdown('terminated', 0));
process.on('SIGINT', () => shutdown('interrupted', 0));
