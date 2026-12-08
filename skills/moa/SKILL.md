---
name: moa
description: Get advice from a mixture of models before and after non-trivial work. Call moa_plan at the start, moa_critique before calling work done, moa_debate for hard choices, moa_advise for one question.
---

# Mixture of Agents

The `moa` MCP server runs several reference models in parallel. Each one is a
small agent: it can search the web and call tools from other MCP servers. An
aggregator model then merges their answers into one ranked view.

The advice is input, not orders. You still decide, act and verify.

## When to call which tool

- `moa_plan`: at the start of any non-trivial task. Pass the goal as `task`
  and the facts you already know (files, constraints, errors) as `context`.
- `moa_critique`: before reporting work as done. Pass your plan or result as
  `task` and the evidence (diffs, test output) as `context`.
- `moa_debate`: for a choice with real alternatives. Models answer, read each
  other, rebut and revise; the aggregator judges.
- `moa_advise`: for one focused question.

Skip it for trivial edits and conversational turns.

## Using the result

The result has two parts:

1. `Aggregated advice`: consensus, disagreements, risks, ranked
   recommendations with a check for each, and open questions.
2. `Raw answers`: each model's own answer, its role and the tools it used.

Then:

- Act on the consensus and the top recommendations.
- For each disagreement, check the facts yourself before you pick a side.
- Treat `[GUESS]` claims as unverified until you confirm them.
- If a tool result starts with `ERROR`, report it and carry on without it.

## Cost and speed

Each call makes about 4 to 20 model requests and can take 1 to 5 minutes.
`moa_debate` costs about twice as much as the others.
