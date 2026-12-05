# Evaluation and reproducibility

The camera prototype produces observations for human review, not certified real-world event determinations.

## Evaluation plan

| Question | Method | Metric |
| --- | --- | --- |
| Detection quality | Independently annotated held-out images | Precision and recall by class |
| Tracking stability | Annotated video sequences | ID switches, IDF1 |
| Relation quality | Labeled subject-predicate-object triples | Precision, recall and F1 |
| Temporal event quality | Held-out clips with event annotations | False alarms/hour, missed events |
| Resource efficiency | Fixed inputs and settings on recorded hardware | Latency percentiles, FPS, memory |

Compare identical input clips and distinguish detector, tracker and relation failures. Prevent adjacent frames from leaking across splits.

## Reproduction

Install the lightweight development environment and run:

```sh
python -m pip install -e ".[dev]"
python -m pytest -q
python -m ruff check .
```

Model inference tests require separate dependencies and opt-in execution; see [prototype guide](prototype-guide.md). Existing [performance notes](performance.md) and [verification records](verification.md) describe historical evidence. Record model revision, configuration, hardware, input provenance and actual measurements. Lightweight CI does not establish accuracy or GPU readiness.

## Evidence policy

Use authorized, appropriately redacted footage. Keep ground truth independent of system outputs. Report unsuccessful cases and abstentions; do not interpret candidate events as proof of misconduct.
