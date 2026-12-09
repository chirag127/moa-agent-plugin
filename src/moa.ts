// Mixture of Agents: references advise in parallel, then the aggregator merges the advice.
// Peers and the aggregator see anonymous labels (Adviser A, B, C), never model names or roles.
import { type AgentResult, runReference, usable } from './agent.ts';
import { type Config, checkReferences, type Reference } from './config.ts';
import { chat, sleep } from './llm.ts';

export { checkReferences };

export type Mode = 'plan' | 'critique' | 'advise' | 'debate';

const BASE =
  'You advise a coding agent. You have web_search and possibly other tools; use them for facts you are not sure of. ' +
  'Cite sources. Tag claims [VERIFIED], [LIKELY] or [GUESS]. Be concrete: files, commands, checks. Short sentences.';

const ROLE_TEXT: Record<string, string> = {
  planner:
    'Your role: planner. Propose the best plan: ordered steps, acceptance checks, risks, and what to research first.',
  critic:
    'Your role: adversarial critic. Find what is wrong, missing, unsafe or unverified. Assume there is a flaw and find it.',
  devil:
    "Your role: devil's advocate. Argue for the strongest alternative approach and the case against the obvious one.",
  researcher: 'Your role: researcher. Find current facts, prior art and docs on the web, with sources.',
  verifier: 'Your role: verifier. List the exact checks that would prove the work is done, and what would fail them.',
};

const MODE_TEXT: Record<Mode, string> = {
  plan: 'The agent is about to start this task. Advise on how to do it.',
  critique: 'The agent has a draft plan or result. Critique it before it is called done.',
  advise: 'The agent asks for advice on this question.',
  debate: 'Answer the question. You will then see the other advisers and may revise.',
};

const DEFAULT_ROLE_ORDER = ['planner', 'critic', 'devil'];

export interface MoaInput {
  mode: Mode;
  task: string;
  context?: string;
  models?: string[];
}

/** A reference result with the anonymous label that peers and the aggregator saw. */
export interface Answer extends AgentResult {
  label: string;
}

export interface MoaOutput {
  aggregate: string;
  /** In label order. The label-to-model map belongs only in the Raw answers section. */
  answers: Answer[];
  /** Failed, truncated and unknown references, skipped debate rounds. Labels only. */
  notes: string[];
  aggregatorError?: string;
  /** Set when no reference gave a usable answer. The aggregator was not called. */
  failure?: string;
}

export interface Adviser {
  ref: Reference;
  label: string;
}

function systemFor(ref: Reference, mode: Mode): string {
  return `${BASE}\n${ROLE_TEXT[ref.role] ?? ROLE_TEXT.planner}\n${MODE_TEXT[mode]}`;
}

function taskText(input: MoaInput): string {
  return input.context ? `${input.task}\n\nContext:\n${input.context}` : input.task;
}

function pickRefs(cfg: Config, models?: string[]): Reference[] {
  if (!models?.length) return cfg.references;
  const names = models.map(m => m.trim());
  if (names.some(n => !n)) {
    throw new Error('models has a blank entry. List model names, or omit models to use the configured references.');
  }
  const roles = cfg.references.length ? cfg.references.map(r => r.role) : DEFAULT_ROLE_ORDER;
  return names.map(
    (model, i) => cfg.references.find(r => r.model === model) ?? { model, role: roles[i % roles.length] },
  );
}

/** 32-bit FNV-1a hash, used as the shuffle seed. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (const ch of text) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Small seeded PRNG (mulberry32) returning numbers in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 0 -> A, 25 -> Z, 26 -> AA. */
export function labelName(n: number): string {
  let s = '';
  for (let k = n + 1; k > 0; k = Math.floor((k - 1) / 26)) s = String.fromCharCode(65 + ((k - 1) % 26)) + s;
  return s;
}

/** Shuffle the references with a seed from the task text, then label them Adviser A, B, C in that order. */
export function assignLabels(refs: Reference[], seedText: string): Adviser[] {
  const order = refs.map((_, i) => i);
  const rand = mulberry32(fnv1a(seedText));
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order.map((refIndex, n) => ({ ref: refs[refIndex], label: `Adviser ${labelName(n)}` }));
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replace every model name in one pass, case-insensitive, as a whole token.
 * One pass means a replacement is never matched again. Longer names win over their prefixes.
 */
export function replaceNames(text: string, names: string[], to: (lowerName: string) => string): string {
  const unique = [...new Set(names.map(n => n.trim()).filter(Boolean))].sort((x, y) => y.length - x.length);
  if (!unique.length) return text;
  const re = new RegExp(`(?<![\\w-])(?:${unique.map(escapeRegex).join('|')})(?![\\w-])`, 'gi');
  return text.replace(re, m => to(m.toLowerCase()));
}

/**
 * An adviser naming its own role, for example "As the critic", "I am acting as planner" or "playing devil's advocate".
 * Only self-references match, so domain words such as "query planner" stay.
 */
const SELF_ROLE =
  /\b(as|am|i'm|playing|role(?:\s+is|:)?)(\s+(?:the|a|an|your|my)\s+|\s+)(?:adversarial\s+critic|devil['’]?s\s+advocate|planner|critic|devil|researcher|verifier)\b/gi;

/**
 * Answer text as peers and the aggregator see it.
 * Any reference model name becomes "[model]", and a role the adviser claims becomes "adviser".
 */
export function scrubAnswer(text: string, models: string[]): string {
  return replaceNames(text, models, () => '[model]').replace(
    SELF_ROLE,
    (_m, lead: string, gap: string) => `${lead}${gap}adviser`,
  );
}

/** What peers and the aggregator see: labels and scrubbed answers only. */
function renderAnonymous(answers: Answer[], models: string[]): string {
  return answers
    .map(a => {
      const flag = a.status === 'truncated' ? ' [truncated: it hit the length limit, so it may be incomplete]' : '';
      return `## ${a.label}${flag}\n${scrubAnswer(a.answer, models)}`;
    })
    .join('\n\n');
}

/**
 * Error text with every model name removed, so Notes do not reveal the label map.
 * The failing model becomes "the model", any peer model "another model".
 * A name can appear more than once, for example when a no-tools fallback also fails.
 */
function reason(a: Answer, models: string[]): string {
  const own = a.model.trim().toLowerCase();
  const text = (a.error ?? 'unknown error').split(`${a.model}: `).join('');
  return replaceNames(text, models, m => (m === own ? 'the model' : 'another model'));
}

function statusNotes(answers: Answer[], models: string[]): string[] {
  return answers.flatMap(a => {
    if (a.status === 'error') return [`${a.label} failed and was not sent to the aggregator: ${reason(a, models)}`];
    if (a.status === 'unknown') {
      return [`${a.label} sent no finish_reason, so its answer may be cut off. It was not sent to the aggregator.`];
    }
    if (a.status === 'truncated') {
      return [`${a.label} hit the length limit (finish_reason length). It was sent to the aggregator, flagged.`];
    }
    return [];
  });
}

export async function runMoa(cfg: Config, input: MoaInput, signal?: AbortSignal): Promise<MoaOutput> {
  const refs = pickRefs(cfg, input.models);
  checkReferences(refs);
  const task = taskText(input);
  const advisers = assignLabels(refs, task);
  const byLabel = new Map(advisers.map(a => [a.label, a]));
  const models = refs.map(r => r.model);
  const run = async (adviser: Adviser, mode: Mode, prompt: string): Promise<Answer> => ({
    ...(await runReference(cfg, adviser.ref, systemFor(adviser.ref, mode), prompt, signal)),
    label: adviser.label,
  });
  const debateNotes: string[] = [];
  let answers = await Promise.all(advisers.map(a => run(a, input.mode, task)));
  if (input.mode === 'debate') {
    const ok1 = answers.filter(usable);
    if (ok1.length < 2) {
      debateNotes.push(
        `Debate round 2 skipped: ${ok1.length} of ${answers.length} advisers succeeded in round 1, and a debate needs at least 2.`,
      );
    } else {
      const round1 = renderAnonymous(ok1, models);
      const round2 = new Map<string, Answer>();
      await Promise.all(
        ok1.map(async prev => {
          const adviser = byLabel.get(prev.label);
          if (!adviser) return;
          const prompt =
            `${task}\n\nYou are ${adviser.label}. All advisers answered as below. Labels hide which model wrote each answer. ` +
            `Rebut weak points, concede strong ones, and give your revised answer.\n\n${round1}`;
          round2.set(prev.label, await run(adviser, 'debate', prompt));
        }),
      );
      answers = answers.map(prev => {
        const next = round2.get(prev.label);
        if (!next) return prev;
        if (usable(next)) return next;
        debateNotes.push(
          `${prev.label}: debate round 2 gave no usable answer (status ${next.status}); its round 1 answer is used.`,
        );
        return prev;
      });
    }
  }
  const good = answers.filter(usable);
  const notes = [...statusNotes(answers, models), ...debateNotes];
  if (!good.length) {
    // Return, not throw, so the caller still gets the Raw answers and the Notes (with any skipped debate round).
    return {
      aggregate: '',
      answers,
      notes,
      failure:
        'Every reference model failed to give a usable answer (status ok or truncated). The aggregator was not called.',
    };
  }
  const messages = [
    {
      role: 'system' as const,
      content:
        'You are the aggregator in a mixture of agents. Merge the advisers into one answer for a coding agent. ' +
        'Advisers are anonymous labels; judge each answer on its merits. ' +
        'Use these headings: Consensus, Disagreements (which adviser said what, and which side is stronger and why), Risks, ' +
        'Recommendations (ranked, each with a check that proves it), Open questions. ' +
        'Treat answers flagged as truncated as possibly incomplete. Keep sources and tags. Short sentences.',
    },
    {
      role: 'user' as const,
      content: `Mode: ${input.mode}\nTask:\n${task}\n\nAdvisers:\n${renderAnonymous(good, models)}`,
    },
  ];
  // chat() already retries HTTP 429, 5xx and network errors. These are whole extra attempts with the same model.
  const attempts = 1 + cfg.aggregatorRetries;
  let lastError = '';
  let tried = 0;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    tried = attempt;
    try {
      const { message } = await chat(cfg, { model: cfg.aggregator, signal, messages });
      if (attempt > 1) {
        notes.push(
          `The aggregator failed ${attempt - 1} ${attempt - 1 === 1 ? 'time' : 'times'} and succeeded on attempt ${attempt}.`,
        );
      }
      return { aggregate: message.content ?? '', answers, notes };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (signal?.aborted) break;
    }
    if (attempt < attempts) {
      try {
        await sleep(Math.min(cfg.maxRetryWaitMs, 1000 * 2 ** (attempt - 1)), signal);
      } catch {
        // Aborted while waiting: stop retrying and report the last aggregator error.
        break;
      }
    }
  }
  if (tried > 1) notes.push(`The aggregator failed after ${tried} attempts.`);
  return { aggregate: '', answers, notes, aggregatorError: lastError };
}
