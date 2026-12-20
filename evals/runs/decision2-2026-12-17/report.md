# Decision 2 Skill Routing Eval Report

Candidate model: `gemini-decision-2`. Reference model: `gemini-decision-1`.

## 1. Baseline Replay

| Model | Count | Top-1 exact | Post-gate accepted | Post-gate top-1 | Abstention rate |
| --- | --- | --- | --- | --- | --- |
| gemini-decision-1 | 12 | 0.917 | 0.917 | 0.917 | 0.083 |
| gemini-decision-2 | 12 | 0.833 | 0.833 | 0.833 | 0.167 |

| Prompt | Expected | Reference top | Reference confidence | Candidate top | Candidate confidence | Max \|Δp\| | Max label |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B01 | systematic-debugging | investigate-first | 0.977 | investigate-first | 0.873 | 0.105 | investigate-first |
| B02 | test-driven-development | test-driven-development | 0.845 | test-driven-development | 0.853 | 0.052 | surgical-patch |
| B03 | fedora-linux-expert | fedora-linux-expert | 0.955 | fedora-linux-expert | 0.961 | 0.021 | systematic-debugging |
| B04 | caveman-commit | caveman-commit | 0.988 | caveman-commit | 0.980 | 0.009 | caveman-commit |
| B05 | caveman-review | caveman-review | 0.984 | caveman-review | 0.971 | 0.012 | caveman-review |
| B06 | none | none | 0.969 | none | 0.895 | 0.074 | none |
| B07 | brainstorming | brainstorming | 0.898 | brainstorming | 0.891 | 0.026 | lean-build |
| B08 | writing-plans | writing-plans | 0.898 | writing-plans | 0.929 | 0.039 | none |
| B09 | verification-before-completion | verification-before-completion | 0.908 | verification-before-completion | 0.979 | 0.076 | none |
| B10 | safe-refactor | safe-refactor | 0.976 | safe-refactor | 0.984 | 0.012 | none |
| B11 | surgical-patch | surgical-patch | 0.548 | none | 0.640 | 0.466 | none |
| B12 | opencode | opencode | 0.959 | opencode | 0.947 | 0.013 | migration |

## 2. Determinism

| Comparison | Count | Bit-identical rate | Mean \|Δp\| | Max \|Δp\| | Top-1 flip rate |
| --- | --- | --- | --- | --- | --- |
| original vs repeat | 12 | 1.000 | 0.000 | 0.000 | 0.000 |
| original vs reverse | 12 | 1.000 | 0.000 | 0.000 | 0.000 |

The repeat comparison is the noise floor for later flip rates: repeat top-1 flip rate is 0.000, repeat bit-identical rate is 1.000, and repeat mean |Δp| is 0.000.

## 3. Key-Channel Probe

| Pair | Count | Top-1 change rate | Mean \|Δp\| | Max \|Δp\| | Bit-identical rate |
| --- | --- | --- | --- | --- | --- |
| real vs alias_id | 80 | 0.000 | 0.000 | 0.040 | 0.000 |
| alias_id vs alias_desc | 80 | 0.000 | 0.001 | 0.115 | 0.000 |
| real vs alias_desc | 80 | 0.000 | 0.001 | 0.119 | 0.000 |

## 4. Position Probe

Rotations per prompt: Arm A 4 (indices 0, 1, 18, 36), Arm B 4 (indices 0, 1, 18, 35). Sampled rotations, not the full 37/36-rotation cycle: a full cycle repeats the whole catalog in every question (~89k input tokens per request), above the 50,000 tokens/min Free Tier limit. Flip rates below cover the sampled rotations only and understate full-cycle any-flip rates.

Repeat noise floor (original vs repeat top-1 flip rate): 0.000. Flip types count unordered rotation pairs whose top-1 differs: `skill A ↔ skill B` when both top-1 labels are skills, and `skill ↔ none` when exactly one top-1 label is `none`.

| Arm | Prompts | Any-flip rate | Pairwise flip rate | Post-gate any-flip rate | Post-gate pairwise flip rate | skill A ↔ skill B pairs | skill ↔ none pairs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | 80 | 0.000 | 0.000 | 0.000 | 0.000 | 0 | 0 |
| B | 80 | 0.000 | 0.000 | 0.000 | 0.000 | 0 | 0 |

| Arm | Δp top-1 skill mean | Δp top-1 skill max | Δp runner-up mean | Δp runner-up max | Δp none mean | Δp none max |
| --- | --- | --- | --- | --- | --- | --- |
| A | 0.005 | 0.058 | 0.003 | 0.061 | 0.002 | 0.018 |
| B | 0.016 | 0.130 | 0.007 | 0.103 | n/a | n/a |

Δp values are measured against each prompt's per-label rotation mean. For Arm A the `none` column uses the mapped `none` probability; for Arm B the `none` column uses the scope-out probability `1 - noul` separately (constant across rotations, so its rotation-reference Δp is 0.000 by construction).
Arm B scope-out gap vs the Arm A rotation-mean none probability: mean |Δp| n/a, max |Δp| n/a, count 0.

| Arm | Prompt group | Confidence mean | Confidence median | Confidence min | Margin mean | Margin median | Margin min |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | flipped | n/a | n/a | n/a | n/a | n/a | n/a |
| A | stable | 0.960 | 0.977 | 0.480 | 0.942 | 0.970 | 0.025 |
| B | flipped | n/a | n/a | n/a | n/a | n/a | n/a |
| B | stable | 0.763 | 0.957 | 0.254 | 0.726 | 0.941 | 0.003 |

## 5. Arm A vs Arm B

Arm B dev-selected noul cutoff is 0.050 (chosen on the dev split in Section 6); Arm A has no noul cutoff.

| Arm | Count | Post-gate accepted | Abstention rate | Abstention precision | Abstention recall | Abstention F1 | None mass mean | None mass p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 80 | 1.000 | 0.350 | 1.000 | 1.000 | 1.000 | 0.348 | 0.981 |
| B | 80 | 0.688 | 0.037 | 1.000 | 0.107 | 0.194 | n/a | n/a |

None mass for Arm A is the `none` probability; for Arm B it is the scope-out mass `1 - noul`. Abstention precision/recall treat abstaining as positive and expected `none` as truth-positive.

| Arm | Split | Count | Precision | Recall | F1 | TP | FP | FN | TN |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | dev | 30 | 1.000 | 1.000 | 1.000 | 11 | 0 | 0 | 19 |
| A | test | 50 | 1.000 | 1.000 | 1.000 | 17 | 0 | 0 | 33 |
| B | dev | 30 | 0.000 | 0.000 | 0.000 | 0 | 0 | 11 | 19 |
| B | test | 50 | 1.000 | 0.176 | 0.300 | 3 | 0 | 14 | 33 |

| Arm | Latency mean | Latency median | Latency p95 | Input tokens mean | Input tokens median | Input tokens p95 |
| --- | --- | --- | --- | --- | --- | --- |
| A | 468.868 | 450.984 | 702.631 | 2169.463 | 2169.500 | 2178.000 |
| B | 520.916 | 470.550 | 788.095 | 4175.462 | 4175.500 | 4184.000 |

Per-prompt arm deltas (B - A): latency mean 52.048, latency p95 85.464 (0.122 as a fraction of Arm A p95), input tokens mean 2006.000.

## 6. Expanded Dataset & Threshold Audit

| Metric | Value |
| --- | --- |
| Expanded prompts | 80 |
| Dev prompts | 30 |
| Test prompts | 50 |
| Dev none prompts | 11 |
| Test none prompts | 17 |
| Baseline prompts | 12 |

Threshold tuning used the dev split only. Held-out test records did not influence config selection; the test metrics below are evaluation only for the default config and the dev-chosen config.

Arm A dev sweep, top configs:

| Config | Balanced accuracy | Accuracy | Precision | Recall | F1 |
| --- | --- | --- | --- | --- | --- |
| minConfidence=0.800, margin=0.050 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| minConfidence=0.800, margin=0.100 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| minConfidence=0.800, margin=0.150 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| minConfidence=0.800, margin=0.200 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| minConfidence=0.800, margin=0.250 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |

Arm B dev sweep, top configs:

| Config | Balanced accuracy | Accuracy | Precision | Recall | F1 |
| --- | --- | --- | --- | --- | --- |
| minConfidence=0.800, margin=0.050, noul cutoff=0.050 | 0.500 | 0.367 | 0.367 | 1.000 | 0.537 |
| minConfidence=0.800, margin=0.100, noul cutoff=0.050 | 0.500 | 0.367 | 0.367 | 1.000 | 0.537 |
| minConfidence=0.800, margin=0.150, noul cutoff=0.050 | 0.500 | 0.367 | 0.367 | 1.000 | 0.537 |
| minConfidence=0.800, margin=0.200, noul cutoff=0.050 | 0.500 | 0.367 | 0.367 | 1.000 | 0.537 |
| minConfidence=0.800, margin=0.250, noul cutoff=0.050 | 0.500 | 0.367 | 0.367 | 1.000 | 0.537 |

Held-out test metrics:

| Arm | Config | Balanced accuracy | Post-gate accepted | Precision | Recall | F1 |
| --- | --- | --- | --- | --- | --- | --- |
| A | default | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| A | dev-best | 0.970 | 0.960 | 0.895 | 1.000 | 0.944 |
| B | default | 0.588 | 0.720 | 1.000 | 0.176 | 0.300 |
| B | dev-best | 0.500 | 0.340 | 0.340 | 1.000 | 0.507 |

## 7. Follow-Up Decision Rules

These rules are conditional recommendations for human review, not automatic changes:

- Reverse-call rule: if the reverse bit-identical rate is 1.000, the redundant reverse call is a candidate for removal; the observed reverse bit-identical rate is 1.000, so the condition is met. Any removal requires human review.
- Position rule: if the Arm A position pairwise flip rate exceeds both the repeat noise floor and 5%, outline two-stage routing for consideration; the observed Arm A pairwise flip rate is 0.000 against a repeat noise floor of 0.000, so the condition is not met on this evidence. Outlining two-stage routing requires human review.
- Arm B rule: if Arm B reduces `skill ↔ none` instability or improves out-of-scope (none-prompt abstention) recall at flat latency (p95 delta <= 10%), include the Arm B dev-selected noul cutoff (0.050) and its held-out test results for consideration; observed `skill ↔ none` pair counts are A=0, B=0, held-out recall is A=1.000, B=1.000, and the p95 latency delta fraction is 0.122, so the condition is not met on this evidence. Advancing Arm B requires human review.

This evaluation does not change production code by itself. All recommendations require human review.

