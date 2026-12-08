# Changelog

## 0.2.0

### Renamed

- Skill `moa` is now `get-advice-from-several-models`. The plugin name stays
  `ak-moa`.

### Fixed

- Each reference answer has a typed status: `ok`, `truncated`
  (`finish_reason` length), `unknown` (no `finish_reason`) or `error`.
- Only `ok` and `truncated` answers go to the aggregator. Truncated ones are
  flagged. Failed and unknown answers are listed in `Notes`.
- An empty reference list, blank model names and duplicate `model:role` pairs
  are rejected with a clear error.
- Debate round 2 runs only for advisers that succeeded in round 1. It is
  skipped, with a note, when fewer than 2 succeeded.
- Advisers and the aggregator see anonymous labels (Adviser A, B, C) from a
  shuffle seeded by the task text. Only `Raw answers` maps labels to models.
- `Notes` remove every copy of a model name from error text. Before, a second
  failure in the no-tools fallback still named the model.
- Hitting the step limit is now an error, not a fake answer.
- When every reference fails, the error result still has `Raw answers` and
  `Notes`. The skipped debate round note is kept. The error head names no
  model.
- Answers are scrubbed before peers and the aggregator see them. Any
  reference model name becomes `[model]`. A role the adviser claims ("As the
  critic") becomes "adviser". `Raw answers` keep the original text.
- `Notes` also remove peer model names from gateway errors.

### Added

- `test/reliability.test.ts` covers zero successes, duplicates, length and
  missing `finish_reason`, failed-reference exclusion and prompts free of
  model names.
- An eval case under `evals/`, plus `AGENTS.md` and `okf/index.md`.

### Credit

- Idea from Shubhamsaboo/awesome-llm-apps commit 23fb1d1d (Apache-2.0).

## 0.1.0

- First release: `moa_plan`, `moa_critique`, `moa_advise`, `moa_debate`, with
  web search and nested MCP tools.
