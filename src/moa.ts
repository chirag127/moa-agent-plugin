// Mixture of Agents: references advise in parallel, then the aggregator merges the advice.
import { type AgentResult, runReference } from './agent.ts';
import type { Config, Reference } from './config.ts';
import { chat } from './llm.ts';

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

export interface MoaInput {
  mode: Mode;
  task: string;
  context?: string;
  models?: string[];
}

export interface MoaOutput {
  aggregate: string;
  answers: AgentResult[];
  aggregatorError?: string;
}

function systemFor(ref: Reference, mode: Mode): string {
  return `${BASE}\n${ROLE_TEXT[ref.role] ?? ROLE_TEXT.planner}\n${MODE_TEXT[mode]}`;
}

function taskText(input: MoaInput): string {
  return input.context ? `${input.task}\n\nContext:\n${input.context}` : input.task;
}

function pickRefs(cfg: Config, models?: string[]): Reference[] {
  if (!models?.length) return cfg.references;
  return models.map(
    (model, i) =>
      cfg.references.find(r => r.model === model) ?? { model, role: cfg.references[i % cfg.references.length].role },
  );
}

function render(answers: AgentResult[]): string {
  return answers.map(a => `## ${a.model} (${a.role})\n${a.error ? `ERROR: ${a.error}` : a.answer}`).join('\n\n');
}

export async function runMoa(cfg: Config, input: MoaInput, signal?: AbortSignal): Promise<MoaOutput> {
  const refs = pickRefs(cfg, input.models);
  const task = taskText(input);
  let answers = await Promise.all(refs.map(ref => runReference(cfg, ref, systemFor(ref, input.mode), task, signal)));
  if (input.mode === 'debate') {
    const round1 = render(answers);
    answers = await Promise.all(
      refs.map(ref =>
        runReference(
          cfg,
          ref,
          systemFor(ref, 'debate'),
          `${task}\n\nAll advisers answered as below. Rebut weak points, concede strong ones, and give your revised answer.\n\n${round1}`,
          signal,
        ),
      ),
    );
  }
  const good = answers.filter(a => !a.error && a.answer.trim());
  if (!good.length) throw new Error(`Every reference model failed:\n${render(answers)}`);
  try {
    const { message } = await chat(cfg, {
      model: cfg.aggregator,
      signal,
      messages: [
        {
          role: 'system',
          content:
            'You are the aggregator in a mixture of agents. Merge the advisers into one answer for a coding agent. ' +
            'Use these headings: Consensus, Disagreements (who said what, and which side is stronger and why), Risks, ' +
            'Recommendations (ranked, each with a check that proves it), Open questions. Keep sources and tags. Short sentences.',
        },
        { role: 'user', content: `Mode: ${input.mode}\nTask:\n${task}\n\nAdvisers:\n${render(answers)}` },
      ],
    });
    return { aggregate: message.content ?? '', answers };
  } catch (error) {
    return { aggregate: '', answers, aggregatorError: error instanceof Error ? error.message : String(error) };
  }
}
