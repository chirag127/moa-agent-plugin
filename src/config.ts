// Settings come from environment variables, which the plugin fills from its userConfig.
// Empty strings count as unset, because unset plugin options arrive as "".

export const ROLES = ['planner', 'critic', 'devil', 'researcher', 'verifier'] as const;
export type Role = (typeof ROLES)[number];

export interface Reference {
  model: string;
  role: string;
}

export interface Config {
  baseUrl: string;
  apiKey: string;
  references: Reference[];
  aggregator: string;
  searchModel: string;
  mcpConfig: string;
  maxSteps: number;
  timeoutMs: number;
  retries: number;
  maxToolChars: number;
  maxRetryWaitMs: number;
  /** Extra aggregator attempts after a failed one, on top of the HTTP retries inside chat(). */
  aggregatorRetries: number;
}

const DEFAULT_ROLE_ORDER: Role[] = ['planner', 'critic', 'devil'];

/** Reject an empty list, blank model names and duplicate model:role pairs. */
export function checkReferences(refs: Reference[]): void {
  if (!refs.length) {
    throw new Error('No reference models. Set the references option to a comma list of model:role.');
  }
  if (refs.some(r => !r.model.trim())) throw new Error('A reference has a blank model name.');
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const r of refs) {
    const key = `${r.model}:${r.role}`;
    if (seen.has(key)) dups.add(key);
    seen.add(key);
  }
  if (dups.size) {
    throw new Error(`Duplicate reference ${[...dups].join(', ')}. Each model:role pair may appear only once.`);
  }
}

/** "model:role,model,model:role". A missing role cycles planner, critic, devil. */
export function parseReferences(value: string): Reference[] {
  return value
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map((part, i) => {
      const at = part.lastIndexOf(':');
      const role = at > 0 ? part.slice(at + 1).trim() : '';
      if (role && (ROLES as readonly string[]).includes(role)) return { model: part.slice(0, at).trim(), role };
      return { model: part, role: DEFAULT_ROLE_ORDER[i % DEFAULT_ROLE_ORDER.length] };
    });
}

function text(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? '').trim();
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = text(env, key);
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be an integer from ${min} to ${max}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const baseUrl = text(env, 'MOA_BASE_URL');
  if (!baseUrl)
    throw new Error(
      'MOA_BASE_URL is not set. Set the plugin option base_url to an OpenAI-compatible URL ending in /v1.',
    );
  const references = parseReferences(text(env, 'MOA_REFERENCES'));
  if (!references.length)
    throw new Error(
      'MOA_REFERENCES is not set. Set the plugin option references, for example "model-a:planner,model-b:critic".',
    );
  checkReferences(references);
  const aggregator = text(env, 'MOA_AGGREGATOR');
  if (!aggregator)
    throw new Error('MOA_AGGREGATOR is not set. Set the plugin option aggregator to the model that merges the advice.');
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey: text(env, 'MOA_API_KEY'),
    references,
    aggregator,
    searchModel: text(env, 'MOA_SEARCH_MODEL'),
    mcpConfig: text(env, 'MOA_MCP_CONFIG'),
    maxSteps: int(env, 'MOA_MAX_STEPS', 8, 1, 50),
    timeoutMs: int(env, 'MOA_TIMEOUT_MS', 600_000, 1_000, 3_600_000),
    retries: int(env, 'MOA_RETRIES', 6, 0, 20),
    maxToolChars: int(env, 'MOA_MAX_TOOL_CHARS', 20_000, 1_000, 500_000),
    maxRetryWaitMs: int(env, 'MOA_MAX_RETRY_WAIT_MS', 30_000, 0, 600_000),
    aggregatorRetries: int(env, 'MOA_AGGREGATOR_RETRIES', 3, 0, 10),
  };
}
