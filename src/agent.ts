// One reference model run as a small agent: a tool loop with web search and nested MCP tools.
import type { Config, Reference } from './config.ts';
import { type ChatMessage, chat, type ToolDef } from './llm.ts';
import { type NestedTool, nestedTools } from './nested.ts';

/**
 * ok: a complete answer. truncated: finish_reason length, so the answer may be cut off.
 * unknown: the gateway sent no finish_reason. error: no usable answer.
 */
export type Status = 'ok' | 'error' | 'truncated' | 'unknown';

export interface AgentResult {
  model: string;
  role: string;
  status: Status;
  finishReason: string | null;
  answer: string;
  toolCalls: string[];
  citations: string[];
  error?: string;
}

/** Only ok and truncated answers go to the aggregator (truncated ones flagged). */
export const usable = (r: AgentResult): boolean => r.status === 'ok' || r.status === 'truncated';

/** Classify a final reply by its finish_reason and text. */
export function classify(finishReason: string | null, answer: string): { status: Status; error?: string } {
  if (finishReason === 'content_filter') {
    return { status: 'error', error: 'the reply was blocked by a content filter (finish_reason content_filter)' };
  }
  if (!answer.trim()) return { status: 'error', error: `empty answer (finish_reason ${finishReason ?? 'missing'})` };
  if (finishReason === 'length' || finishReason === 'max_tokens') return { status: 'truncated' };
  if (!finishReason) return { status: 'unknown' };
  return { status: 'ok' };
}

function settle(result: AgentResult, content: string | null, finishReason: string | null): AgentResult {
  result.answer = content ?? '';
  result.finishReason = finishReason;
  const { status, error } = classify(finishReason, result.answer);
  result.status = status;
  if (error) result.error = error;
  return result;
}

function fail(result: AgentResult, error: string): AgentResult {
  result.status = 'error';
  result.error = error;
  return result;
}

const WEB_SEARCH: ToolDef = {
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the live web and get a cited answer. Use for current facts, versions, docs and prior art.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'A focused search question' } },
      required: ['query'],
    },
  },
};

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[truncated ${text.length - max} characters]` : text;
}

export async function runReference(
  cfg: Config,
  ref: Reference,
  system: string,
  task: string,
  signal?: AbortSignal,
): Promise<AgentResult> {
  const result: AgentResult = {
    model: ref.model,
    role: ref.role,
    status: 'error',
    finishReason: null,
    answer: '',
    toolCalls: [],
    citations: [],
  };
  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: task },
  ];
  let nested: NestedTool[];
  try {
    nested = await nestedTools(cfg, signal);
  } catch (error) {
    return fail(result, error instanceof Error ? error.message : String(error));
  }
  const byName = new Map(nested.map(t => [t.def.function.name, t]));
  const tools: ToolDef[] = [...(cfg.searchModel ? [WEB_SEARCH] : []), ...nested.map(t => t.def)];
  try {
    for (let step = 0; step < cfg.maxSteps; step++) {
      const last = step === cfg.maxSteps - 1;
      const { message, citations, finishReason } = await chat(cfg, {
        model: ref.model,
        messages,
        tools,
        toolChoice: last ? 'none' : 'auto',
        signal,
      });
      result.citations.push(...citations);
      messages.push(message);
      if (!message.tool_calls?.length) return settle(result, message.content, finishReason);
      const outputs = await Promise.all(
        message.tool_calls.map(async call => {
          result.toolCalls.push(call.function.name);
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            return { id: call.id, text: 'ERROR: tool arguments were not valid JSON' };
          }
          try {
            if (call.function.name === 'web_search') {
              const found = await chat(cfg, {
                model: cfg.searchModel,
                messages: [{ role: 'user', content: String(args.query ?? '') }],
                signal,
              });
              result.citations.push(...found.citations);
              const sources = found.citations.length ? `\nSources:\n${found.citations.join('\n')}` : '';
              return { id: call.id, text: `${found.message.content ?? ''}${sources}` };
            }
            const tool = byName.get(call.function.name);
            if (!tool) return { id: call.id, text: `ERROR: unknown tool ${call.function.name}` };
            return { id: call.id, text: await tool.run(args, signal) };
          } catch (error) {
            return { id: call.id, text: `ERROR: ${error instanceof Error ? error.message : String(error)}` };
          }
        }),
      );
      for (const out of outputs) {
        messages.push({ role: 'tool', tool_call_id: out.id, content: clip(out.text, cfg.maxToolChars) });
      }
    }
    return fail(result, `no final answer within the step limit (MOA_MAX_STEPS ${cfg.maxSteps})`);
  } catch (error) {
    const errorText = error instanceof Error ? error.message : String(error);
    // Only a failure after a tool round trip suggests the model rejects tool use. Do not
    // match on the error text: it starts with the model name, which may contain "tool".
    const afterToolUse = messages.some(m => m.role === 'tool');
    if (signal?.aborted || !afterToolUse) return fail(result, errorText);
    // Some gateway models reject tool round trips (for example HTTP 502 invalid tool call).
    // Ask once more with no tools, passing any tool output gathered so far as plain text.
    const gathered = messages
      .filter(m => m.role === 'tool' && m.content)
      .map(m => m.content)
      .join('\n\n');
    try {
      const { message, finishReason } = await chat(cfg, {
        model: ref.model,
        signal,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: gathered ? `${task}\n\nResearch gathered so far:\n${gathered}` : task },
        ],
      });
      result.toolCalls.push('(fallback: answered without tools)');
      return settle(result, message.content, finishReason);
    } catch (fallbackError) {
      const second = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      return fail(result, `${errorText}; fallback without tools also failed: ${second}`);
    }
  }
}
