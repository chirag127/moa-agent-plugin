# moa-agent-plugin (ak-moa)

Mixture of Agents for Claude Code and other coding agents.

Several reference models advise in parallel. Each one is a small agent: it can
search the web and call tools from other MCP servers. An aggregator model then
merges the advice into consensus, disagreements, risks and ranked
recommendations. Claude still decides and acts.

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

Optional environment variables: `MOA_MAX_STEPS` (default 8), `MOA_TIMEOUT_MS`
(600000), `MOA_RETRIES` (6), `MOA_MAX_TOOL_CHARS` (20000),
`MOA_MAX_RETRY_WAIT_MS` (30000, the longest wait between retries, even when
`retry-after` asks for more).

## Behaviour

- Requests retry on HTTP 429, 5xx and network errors, honouring `retry-after`.
- If a model rejects tool round trips, it is asked once more without tools,
  with the research gathered so far.
- One failing reference is reported; the rest still merge. If all fail, the
  tool returns an error.
- A nested server named `moa` is skipped, so it never calls itself.

## Develop

Needs Node 23.6 or newer (native TypeScript).

```text
npm install
npm run typecheck
npm run lint
npm test
```

## License

MIT
