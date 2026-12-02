# Synapse Cross-Ecosystem Swarm Demo

Reproducible, zero-dependency showcase proving Synapse's cross-ecosystem Swarm Board (`/mcp/swarm` + REST API) against a seeded timezone-bucketing defect (`00:05Z` UTC landing on the prior calendar day in `America/Los_Angeles`).

## Run Against Any Live Synapse Instance

```bash
SYNAPSE_URL=http://localhost:8080 \
SYNAPSE_TOKEN=<your-operator-token> \
node examples/swarm-demo/run-demo.mjs
```

## What It Proves (End-to-End, Zero Manual Prompts)
1. **Deterministic baseline failure:** `fixture-orders.csv` fails on exactly 1 row (`ord_1003`).
2. **Scoped least-privilege RBAC:** Mints 3 project-scoped `reviewer` keys (`peer-alpha`, `peer-beta`, `peer-gamma`); proves global swarm config returns `403`.
3. **CAS slice fencing:** `peer-alpha` claims `gen=1`; racing `peer-beta` is rejected; after handoff (`gen=2`), former owner's stale `gen=1` completion is fenced.
4. **Anti-self-handoff & hop-budget fail-closed:** Self-handoff is rejected; spending the last hop blocks further handoffs without stranding the slice ownerless.
5. **Deterministic green proof & clean teardown:** Completes at `gen=4` with `4/4` rows passing and cleans up its temporary project and keys.
