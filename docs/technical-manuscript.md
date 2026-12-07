# RelateAnything: A Local Visual Intelligence Research Prototype

**Technical manuscript draft — not peer reviewed or published**

Provisional attribution: RelateAnything project contributors. Final author identities, contributions, consent and order require verification.

## Abstract

Isolated object detections do not directly explain spatial relationships or temporal events. The prototype investigates how those observations can be organized for human review. Local image/video analysis combines object regions, optional detection, tracking, relationship prediction and temporal candidate generation. The review workspace presents observations for inspection rather than treating them as verified facts. The system builds on the upstream RelateAnything project. No validated surveillance accuracy or operational suitability is established. Upstream code, weights and sample media need rights review. Privacy-sensitive use requires explicit controls.

## 1. Introduction and research objective

Isolated object detections do not directly explain spatial relationships or temporal events. The prototype investigates how those observations can be organized for human review. The objective is to document the implemented software architecture and establish a reproducible evaluation protocol, not to assert independently demonstrated real-world effectiveness.

## 2. System design and implementation

Local image/video analysis combines object regions, optional detection, tracking, relationship prediction and temporal candidate generation. The review workspace presents observations for inspection rather than treating them as verified facts. The system builds on the upstream RelateAnything project.

## 3. Existing evidence

### 3.1 Phase 1 CPU inference

The verification record dated 5 October 2026 reports real CPU inference on Windows with Python 3.12.14 using a 1280 × 907 photograph and two manually specified regions. Model download/loading/initialization took 75.82 seconds and prediction took 2.23 seconds. The reported person-riding-horse score was 0.551749; the reverse carrying-a-rider score was 0.019899. These are model outputs, not calibrated confidence or accuracy measurements. The record reports 19 lightweight tests and 20 tests including the real-model integration test (17.65 seconds). These are historical Phase 1 results, not current-version test counts.

### 3.2 CPU stage profiling

The 6 October 2026 performance record describes a 40-object office profile processing 12 frames at stride 7.

| Stage | Mean seconds per processed frame |
| --- | ---: |
| Detection | 0.177 |
| Tracking | 0.001 |
| Relationship inference | 0.491 |
| Temporal reasoning | Less than 0.001 |
| Person analysis including pose | 0.078 |
| Preview | 0.018 |
| Complete measured frame | 0.765 |

The full run took 19.37 seconds including startup. Frame counters exclude decoding and JSON writing; timing variation between runs prevents attributing this result to a code optimization.

### 3.3 Scheduling experiment

Four fresh processes ran in interval order 1, 3, 3, 1 on the same office clip, each processing 12 frames at stride 7. Warm averages excluded the first three processed frames.

| Mode | Mean warm seconds/frame | Relationship calls/run |
| --- | ---: | ---: |
| Every processed frame | 2.750 | 12 |
| Every third processed frame | 1.182 | 4 |

Relative reduction: (2.750 − 1.182) / 2.750 = 57.0%, rounded. Detection/tracking records were identical across the four runs. Skipped relation checks were not copied forward as fresh evidence. Two repeats per mode on one clip do not establish general throughput or accuracy; sparse checks may miss brief interactions. The source sampling interval was 0.28 seconds, so neither mode established real-time processing.

All measurements above are transcribed from repository records, not independently reproduced for this manuscript.

### 3.4 Reproduction protocol

Follow the pinned environment and model instructions in [verification.md](verification.md). With an authorized office clip of at least 78 frames, run from the repository root:

```powershell
.\.venv\Scripts\python.exe scripts/benchmark_scheduling.py --video "path/to/office.mp4" --output outputs/scheduling-comparison
```

Use a new output directory. Record hardware, workload, model revision, dependency versions, timing definitions, source frame rate and scheduling interval. Repeat with additional independently labeled clips to assess temporal coverage, not merely latency. See [performance.md](performance.md) for the original protocol and limitations.

### 3.5 Rights and attribution

The external RelateAnything dependency by Maëlic Neau is pinned to commit 06766fdf56752ca535fc9b971fca99ce563676d0 and carries AGPL-3.0-only plus attribution/name terms. Its model weights have separate terms. The included horse photograph is credited to Subhrajyoti07 under CC BY-SA 4.0. Optional Ultralytics components have their own terms. Consult [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the authoritative upstream files before release. No repository-wide MIT license is asserted.

## 4. Evaluation methodology

Use independently annotated sequences; measure detection precision and recall, identity stability, relationship quality, false alarms, stage latency and resource use. Record model weights, device, resolution and configuration.

For each experiment record the commit SHA, dependency versions, input provenance, environment, command, expected and observed outputs, failures and limitations. Freeze acceptance criteria before evaluation. Do not replace missing observations with estimated results.

## 5. Discussion and limitations

No validated surveillance accuracy or operational suitability is established. Upstream code, weights and sample media need rights review. Privacy-sensitive use requires explicit controls.

## 6. Conclusion

The project provides a prototype and a basis for further evaluation. Its software implementation, historical evidence and proposed experiments must remain distinct. This draft is not a claim of peer review, validated operational performance, or publication.

## 7. Repository sources and reproducibility

- [docs/evaluation.md](https://github.com/kasanket64-prog/Work-mode/blob/main/docs/evaluation.md)
- [docs/architecture.md](https://github.com/kasanket64-prog/Work-mode/blob/main/docs/architecture.md)
- [docs/verification.md](https://github.com/kasanket64-prog/Work-mode/blob/main/docs/verification.md)

These are project sources, not an external literature review. Pin references to the archived revision and add verified scholarly sources before submitting a research manuscript. See the repository's release preparation checklist for author, rights, privacy and archive review. DOI and license remain pending.
