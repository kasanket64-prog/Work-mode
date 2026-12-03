# Work-mode / RelateAnything: engineering overview

## Logical architecture

This diagram summarizes the documented system, not a verified runtime trace.

```mermaid
flowchart LR
  A[Authorized image or video] --> B[Detection]
  B --> C[Tracking]
  C --> D[Relation inference]
  D --> E[Temporal candidate events]
  E --> F[Local review workspace]
```

## Roadmap and release gates

Run lightweight tests and optional model checks separately; measure accuracy on independently labeled footage; validate privacy before deployment.

Before releasing, record the exact commit, environment, test commands and actual results; review dependency and asset licenses; verify clean installation; capture authentic redacted screenshots or a demonstration; document remaining limitations. Do not claim production readiness without evidence.
