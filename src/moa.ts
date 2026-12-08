// Mixture of Agents: references advise in parallel, then the aggregator merges the advice.
// Peers and the aggregator see anonymous labels (Adviser A, B, C), never model names or roles.
import { type AgentResult, runReference, usable } from './agent.ts';
import { type Config, checkReferences, type Reference } from './config.ts';
import { chat } from './llm.ts';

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

/** What peers and the aggregator see: labels and answers only. */
function renderAnonymous(answers: Answer[]): string {
  return answers
    .map(a => {
      const flag = a.status === 'truncated' ? ' [truncated: it hit the length limit, so it may be incomplete]' : '';
      return `## ${a.label}${flag}\n${a.answer}`;
    })
    .join('\n\n');
}

/** For Claude only: labels mapped to models, roles and statuses. */
function renderPrivate(answers: Answer[]): string {
  return answers
    .map(a => `## ${a.label}: ${a.model} (${a.role}), status ${a.status}\n${a.error ? `ERROR: ${a.error}` : a.answer}`)
    .join('\n\n');
}

/**
 * Error text with every copy of the model name removed, so Notes do not reveal the label map.
 * The name can appear more than once, for example when a no-tools fallback also fails.
 */
function reason(a: Answer): string {
  const text = a.error ?? 'unknown error';
  return text.split(`${a.model}: `).join('').split(a.model).join('the model');
}

function statusNotes(answers: Answer[]): string[] {
  return answers.flatMap(a => {
    if (a.status === 'error') return [`${a.label} failed and was not sent to the aggregator: ${reason(a)}`];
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
      const round1 = renderAnonymous(ok1);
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
  if (!good.length) {
    throw new Error(
      `Every reference model failed to give a usable answer (status ok or truncated). The aggregator was not called.\n${renderPrivate(answers)}`,
    );
  }
  const notes = [...statusNotes(answers), ...debateNotes];
  try {
    const { message } = await chat(cfg, {
      model: cfg.aggregator,
      signal,
      messages: [
        {
          role: 'system',
          content:
            'You are the aggregator in a mixture of agents. Merge the advisers into one answer for a coding agent. ' +
            'Advisers are anonymous labels; judge each answer on its merits. ' +
            'Use these headings: Consensus, Disagreements (which adviser said what, and which side is stronger and why), Risks, ' +
            'Recommendations (ranked, each with a check that proves it), Open questions. ' +
            'Treat answers flagged as truncated as possibly incomplete. Keep sources and tags. Short sentences.',
        },
        { role: 'user', content: `Mode: ${input.mode}\nTask:\n${task}\n\nAdvisers:\n${renderAnonymous(good)}` },
      ],
    });
    return { aggregate: message.content ?? '', answers, notes };
  } catch (error) {
    return { aggregate: '', answers, notes, aggregatorError: error instanceof Error ? error.message : String(error) };
  }
}
