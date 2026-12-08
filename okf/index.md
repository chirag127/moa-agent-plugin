---
okf_version: "0.3"
title: ak-moa knowledge
description: Durable design notes for the ak-moa Mixture-of-Agents plugin.
license: MIT
---

# ak-moa knowledge

## Design decisions

- 2026-12-09: Each reference answer has a status (`ok`, `truncated`,
  `unknown`, `error`). Only `ok` and `truncated` reach the aggregator. A
  missing `finish_reason` means unknown, not complete.
- 2026-12-09: Empty or duplicate `model:role` rosters are rejected before any
  request.
- 2026-12-09: Debate round 2 runs only for round 1 successes, and needs at
  least 2.
- 2026-12-09: Advisers and the aggregator see anonymous labels. The order is
  an FNV-1a seeded mulberry32 shuffle of the task text, so it is reproducible.
  Only `Raw answers` maps labels to models.
- 2026-12-09: The plugin name stays `ak-moa`. The skill is
  `get-advice-from-several-models`.

## Sources

- Mixture-of-Agents paper: <https://arxiv.org/abs/2406.04692>
- Reference failure handling idea: Shubhamsaboo/awesome-llm-apps commit
  23fb1d1d, Apache-2.0:
  <https://github.com/Shubhamsaboo/awesome-llm-apps/commit/23fb1d1d>
  (checked 2026-12-09).

## See also

- `README.md` for install and behaviour.
- `AGENTS.md` for commands and repo rules.
- `CHANGELOG.md` for releases.
