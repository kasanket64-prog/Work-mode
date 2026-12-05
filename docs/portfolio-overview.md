# System overview

Work-mode is a local image and video analysis prototype. Its observations and candidate events require human review.

```mermaid
flowchart TD
    U[Local upload and review workspace] --> W[Analysis worker]
    I[CLI image or video input] --> P[Analysis pipeline]
    W --> P
    P --> D[Detection or supplied regions]
    D --> T[Tracking for video]
    D --> R[Relation predictor]
    T --> R
    T --> E[Temporal reasoning]
    R --> E
    R --> O[Result records]
    E --> O
    O --> V[Review and export]
```

The diagram is a logical overview; still-image runs do not require tracking or temporal event inference.

## Components

| Component | Responsibility |
| --- | --- |
| src/camera_system/app.py | Local workspace and HTTP API |
| src/camera_system/worker.py | Analysis worker |
| detection.py and tracking.py | Object regions and persistent video track identities |
| relations.py | Relationship prediction |
| reasoning.py and behavior.py | Candidate temporal observations |
| contracts.py | Shared records and interfaces |
| review.py and report.py | Evidence review and reporting |
| benchmark.py and scripts/ | Evaluation and performance diagnostics |

Module paths are relative to src/camera_system unless otherwise stated.

## Deployment and trust boundaries

Local use is the default. Non-loopback hosting requires the documented token configuration. Restrict access to uploads and derived records; configure retention limits. Optional inference, detector and plate dependencies have independent installation requirements. Detection and relation scores are not calibrated real-world probabilities. Do not treat candidate observations as established events.

## Verification and release gates

See [detailed architecture](architecture.md), [local workspace](local-workspace.md), [performance](performance.md) and [verification](verification.md). Run lightweight tests separately from opt-in model tests. Evaluate independently labeled footage, accuracy, false alarms and resource use before deployment. This overview is based on the source inventory and existing documentation, not a new runtime validation.
