---
name: get-advice-from-several-models
description: Get merged advice from several models. Use moa_plan before non-trivial work, moa_critique before calling it done, moa_debate for hard choices.
---

# Get advice from several models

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

The result has up to three parts:

1. `Aggregated advice`: consensus, disagreements, risks, ranked
   recommendations with a check for each, and open questions.
2. `Raw answers`: one entry per adviser. Each shows its label (Adviser A, B,
   C), its status, the model and role behind it, and the tools it used.
3. `Notes`: failed, truncated or unknown answers, and skipped debate rounds.

Advisers and the aggregator see only the labels, never model names. Only
`Raw answers` maps labels to models.

Each answer has a status:

- `ok`: a complete answer. It went to the aggregator.
- `truncated`: it hit the length limit. It went to the aggregator, flagged.
- `unknown`: the gateway sent no finish reason. It was left out.
- `error`: no usable answer. It was left out and listed in `Notes`.

Then:

- Act on the consensus and the top recommendations.
- For each disagreement, check the facts yourself before you pick a side.
- Treat `[GUESS]` claims and truncated answers as unverified.
- If a tool result starts with `ERROR`, read it. Fix bad arguments (an empty
  or duplicate model list) before you call again. Report other errors and
  carry on without the advice.

## Cost and speed

Each call makes about 4 to 20 model requests and can take 1 to 5 minutes.
`moa_debate` costs about twice as much as the others.
