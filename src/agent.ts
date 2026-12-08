// One reference model run as a small agent: a tool loop with web search and nested MCP tools.
import type { Config, Reference } from './config.ts';
import { type ChatMessage, chat, type ToolDef } from './llm.ts';
import { type NestedTool, nestedTools } from './nested.ts';

export interface AgentResult {
  model: string;
  role: string;
  answer: string;
  toolCalls: string[];
  citations: string[];
  error?: string;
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
  const result: AgentResult = { model: ref.model, role: ref.role, answer: '', toolCalls: [], citations: [] };
  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: task },
  ];
  let nested: NestedTool[];
  try {
    nested = await nestedTools(cfg, signal);
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  }
  const byName = new Map(nested.map(t => [t.def.function.name, t]));
  const tools: ToolDef[] = [...(cfg.searchModel ? [WEB_SEARCH] : []), ...nested.map(t => t.def)];
  try {
    for (let step = 0; step < cfg.maxSteps; step++) {
      const last = step === cfg.maxSteps - 1;
      const { message, citations } = await chat(cfg, {
        model: ref.model,
        messages,
        tools,
        toolChoice: last ? 'none' : 'auto',
        signal,
      });
      result.citations.push(...citations);
      messages.push(message);
      if (!message.tool_calls?.length) {
        result.answer = message.content ?? '';
        return result;
      }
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
    result.answer = 'No final answer within the step limit.';
  } catch (error) {
    const errorText = error instanceof Error ? error.message : String(error);
    // Only a failure after a tool round trip suggests the model rejects tool use. Do not
    // match on the error text: it starts with the model name, which may contain "tool".
    const afterToolUse = messages.some(m => m.role === 'tool');
    if (signal?.aborted || !afterToolUse) {
      result.error = errorText;
      return result;
    }
    // Some gateway models reject tool round trips (for example HTTP 502 invalid tool call).
    // Ask once more with no tools, passing any tool output gathered so far as plain text.
    const gathered = messages
      .filter(m => m.role === 'tool' && m.content)
      .map(m => m.content)
      .join('\n\n');
    try {
      const { message } = await chat(cfg, {
        model: ref.model,
        signal,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: gathered ? `${task}\n\nResearch gathered so far:\n${gathered}` : task },
        ],
      });
      result.answer = message.content ?? '';
      result.toolCalls.push('(fallback: answered without tools)');
    } catch (fallbackError) {
      const second = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      result.error = `${errorText}; fallback without tools also failed: ${second}`;
    }
  }
  return result;
}
