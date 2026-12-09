# moa-agent-plugin (ak-moa)

Mixture of Agents for Claude Code and other coding agents.

Several reference models advise in parallel. Each one is a small agent: it can
search the web and call tools from other MCP servers. An aggregator model then
merges the advice into consensus, disagreements, risks and ranked
recommendations. Claude still decides and acts.

## Components

| Kind | Name | Use it |
| --- | --- | --- |
| MCP server | `moa` | Runs the advisers and the aggregator |
| Skill | `get-advice-from-several-models` | Tells Claude when to call each tool and how to read the result |

## Tools

| Tool | Use it |
| --- | --- |
| `moa_plan` | At the start of a non-trivial task |
| `moa_critique` | Before calling work done |
| `moa_advise` | For one focused question |
| `moa_debate` | For a hard choice: two rounds, models rebut each other |

Each takes `task` (required), `context` and an optional `models` list.

## Roles

`planner`, `critic` (adversarial), `devil` (devil's advocate), `researcher`,
`verifier`. References without a role cycle planner, critic, devil.

## Install (Claude Code)

```text
/plugin marketplace add chirag127/agent-plugins
/plugin install ak-moa@agent-plugins
```

Then set the plugin options:

| Option | Example |
| --- | --- |
| `base_url` | Any OpenAI-compatible URL ending in `/v1` |
| `api_key` | Bearer token, if your gateway needs one |
| `references` | `model-a:planner,model-b:critic,model-c:devil` |
| `aggregator` | The model that merges the advice |
| `search_model` | A search-grounded model for `web_search`, or empty |
| `mcp_config` | Path to a `.mcp.json`-style file of stdio servers, or empty |
| `aggregator_retries` | Extra tries with the same aggregator when it fails, 0 to 10 (default 3) |

Optional environment variables: `MOA_MAX_STEPS` (default 8), `MOA_TIMEOUT_MS`
(600000), `MOA_RETRIES` (6), `MOA_MAX_TOOL_CHARS` (20000),
`MOA_MAX_RETRY_WAIT_MS` (30000, the longest wait between retries, even when
`retry-after` asks for more).

The MCP server sets no `alwaysLoad`, so its tools load as names only.

## Behaviour

- Each answer gets a status from its `finish_reason`:
  - `ok`: a complete answer.
  - `truncated`: `finish_reason` was `length`. It still goes to the
    aggregator, flagged as possibly incomplete.
  - `unknown`: no `finish_reason`. It is not sent to the aggregator.
  - `error`: a failed request, an empty answer or a content filter.
- Only `ok` and `truncated` answers reach the aggregator. The rest are listed
  in the `Notes` section.
- An empty reference list, a blank model name or a duplicate `model:role`
  pair is rejected before any model request.
- Debate round 2 runs only for advisers that succeeded in round 1. It is
  skipped, with a note, when fewer than 2 succeeded.
- Advisers and the aggregator see anonymous labels (Adviser A, B, C), never
  model names or roles. The label order is a shuffle seeded by the task text,
  so the same task gives the same labels. Only the `Raw answers` section
  returned to Claude maps labels to models.
- Requests retry on HTTP 429, 5xx and network errors, honouring `retry-after`.
- If a model rejects tool round trips, it is asked once more without tools,
  with the research gathered so far.
- If no answer is usable, the tool returns an error and the aggregator is not
  called.
- A nested server named `moa` is skipped, so it never calls itself.

## Develop

Needs Node 23.6 or newer (native TypeScript).

```text
npm install
npm run typecheck
npm run lint
npm test
```

## Credits

- Mixture-of-Agents method: Wang et al.,
  [Mixture-of-Agents Enhances Large Language Model Capabilities](https://arxiv.org/abs/2406.04692).
- Reliable reference handling (skip failed and empty answers, never aggregate
  when all fail, send the original question to the aggregator) and the
  anonymous LLM panel idea:
  [Shubhamsaboo/awesome-llm-apps](https://github.com/Shubhamsaboo/awesome-llm-apps),
  commit [23fb1d1d](https://github.com/Shubhamsaboo/awesome-llm-apps/commit/23fb1d1d),
  Apache-2.0. Ideas only; no code was copied.

## License

MIT
