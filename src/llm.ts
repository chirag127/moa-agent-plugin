// OpenAI-compatible chat completions, with retry on HTTP 429, 5xx and network errors.
import type { Config } from './config.ts';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
export interface ToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  toolChoice?: 'auto' | 'none';
  maxTokens?: number;
  signal?: AbortSignal;
}
export interface ChatResult {
  message: ChatMessage;
  citations: string[];
  /** The first choice's finish_reason, or null when the gateway sent none. */
  finishReason: string | null;
}
interface Completion {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string | null }>;
  citations?: string[];
  search_results?: Array<{ url?: string }>;
}

class FatalHttpError extends Error {}

/** Wait ms, or reject with the abort reason as soon as the signal aborts. */
export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

export async function chat(cfg: Config, req: ChatRequest): Promise<ChatResult> {
  const url = `${cfg.baseUrl}/chat/completions`;
  const body = JSON.stringify({
    model: req.model,
    messages: req.messages,
    ...(req.tools?.length ? { tools: req.tools, tool_choice: req.toolChoice ?? 'auto' } : {}),
    ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
  });
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let lastError = '';
  for (let attempt = 0; attempt <= cfg.retries; attempt++) {
    let retryAfterMs = 0;
    try {
      const signals = [AbortSignal.timeout(cfg.timeoutMs), ...(req.signal ? [req.signal] : [])];
      const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.any(signals) });
      const raw = await res.text();
      if (res.ok) {
        const json = JSON.parse(raw) as Completion;
        const choice = json.choices?.[0];
        const message = choice?.message;
        if (!message) throw new Error(`no choices in response: ${raw.slice(0, 200)}`);
        const citations = [
          ...(json.citations ?? []),
          ...(json.search_results ?? []).map(r => r.url ?? '').filter(Boolean),
        ];
        return {
          message: {
            role: 'assistant',
            content: message.content ?? null,
            ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
          },
          citations,
          finishReason: typeof choice.finish_reason === 'string' && choice.finish_reason ? choice.finish_reason : null,
        };
      }
      lastError = `HTTP ${res.status}: ${raw.slice(0, 300)}`;
      if (res.status !== 429 && res.status < 500) throw new FatalHttpError(lastError);
      retryAfterMs = Math.min(cfg.maxRetryWaitMs, (Number(res.headers.get('retry-after')) || 0) * 1000);
    } catch (error) {
      if (error instanceof FatalHttpError || req.signal?.aborted) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < cfg.retries) {
      const backoff = Math.min(cfg.maxRetryWaitMs, 1000 * 2 ** attempt + Math.floor(Math.random() * 500));
      await sleep(retryAfterMs || backoff, req.signal);
    }
  }
  throw new Error(`${req.model}: failed after ${cfg.retries + 1} attempts: ${lastError}`);
}
