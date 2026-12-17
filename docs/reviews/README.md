# Review records

Working records from the internal reviews and test campaigns, most of them run
before the first release. They are kept for traceability: regression tests and source
comments cite finding IDs (B3-*, T2-*, T7-*, T8-*, T9-*) defined here.

These files are not maintained documentation. They describe the code as it was
when each review ran, and some statements in them have since been superseded.
For current behaviour, see the documents in [`docs/`](..) and
[`docs/verification.md`](../verification.md).

| File | Contents |
|---|---|
| [`b3-findings.md`](b3-findings.md) | Adversarial review rounds on the signer boundary, and the production-readiness review. Finding IDs `B3-*` |
| [`battle-test-findings.md`](battle-test-findings.md) | Summary of the nine-task test campaign of October 2026 |
| [`battle/`](battle) | Detailed records for campaign tasks T2, T7, T8 and T9 |
| [`delegation/`](delegation/README.md) | Review of delegated execution, December 2026, with its fuzz and symbolic tests. Finding IDs `D-*` |
| [`pre-trust-review.md`](pre-trust-review.md) | Pre-release checklist of verified and unverified properties, with finding IDs `B*` and `I*` |
| [`research-notes.md`](research-notes.md) | Notes on upstream protocols and libraries gathered during design |

None of these reviews was performed by an independent security firm.
