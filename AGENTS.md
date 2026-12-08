# AGENTS.md (ak-moa)

Rules for coding agents working in this repository.

## What it is

A Claude Code plugin. It ships one stdio MCP server (`src/server.ts`) and one
skill (`skills/get-advice-from-several-models`).

## Layout

- `src/server.ts`: MCP tools and the result text (aggregate, raw answers,
  notes).
- `src/moa.ts`: roster checks, anonymous labels, debate rounds, aggregation.
- `src/agent.ts`: one reference model as a tool loop, and its typed status.
- `src/llm.ts`: OpenAI-compatible chat call with retry.
- `src/nested.ts`, `src/mcp-client.ts`, `src/rpc.ts`: nested MCP servers and
  JSON-RPC.
- `test/`: Node test runner tests with a fake gateway and fake MCP servers.
- `evals/`: `claude plugin eval` cases.

## Commands

Each exits non-zero on failure.

| Job | Command | Healthy output |
| --- | --- | --- |
| Install | `npm install` | `found 0 vulnerabilities` |
| Typecheck | `npm run typecheck` | no output after the `tsc --noEmit` line |
| Lint | `npm run lint` | `Checked 14 files ... No fixes applied.` |
| Test | `npm test` | `ℹ fail 0` (one test skips on Windows) |
| Validate | `claude plugin validate .` | `✔ Validation passed` |

## Rules

- Public repo. No private hosts, ports, user paths, internal model ids or
  tokens in code, tests or docs. Use placeholders and `userConfig`.
- Hooks, if any are ever added, must be `"async": true`.
- No `alwaysLoad` on the MCP server.
- Peers and the aggregator must never see model names or roles. Keep the
  label-to-model map only in `Raw answers`.
- Never weaken or delete a test to pass. Fix the code.
- Short sentences in all docs.
