---
expect:
  task: string
---

# Aggregated advice

## Consensus
1. Map who imports each export of utils.ts. [VERIFIED]
2. Move pure helpers first, one module per theme. [LIKELY]
3. Keep a utils.ts barrel that re-exports, then remove it last. [LIKELY]

## Risks
- Circular imports between the new modules.

# Raw answers
### Adviser A, status ok: model-a (planner)
Map imports first.

### Adviser B, status ok: model-b (critic)
Watch for circular imports.

### Adviser C, status error: model-c (devil)
ERROR: HTTP 503: busy

# Notes
Adviser C failed and was not sent to the aggregator: HTTP 503: busy
