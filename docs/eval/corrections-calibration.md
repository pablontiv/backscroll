# F3 Correction Detection — Calibration Procedure

> **Status:** Detector, extractor, and F3b classification mechanics are shipped.
> Real calibration remains a gate for operating the loop at scale. No prior
> signed calibration report or human-labeled reference sample was available in
> the checked-in materials reviewed for #310; this does not rule out an external artifact.

## Objective

Establish baseline precision per detector on real correction windows from an
approved indexed corpus. v1 confidences (lexicon 0.8, interrupt 0.5, denial 0.4,
rephrase 0.6) are heuristic scores, not measured probabilities.

## Offline smoke test (no calibration)

From the repository root, with Go dependencies already available:

```bash
CGO_ENABLED=0 GOPROXY=off go test ./cmd/backscroll -run '^TestCorrectionsCalibrationSynthetic$' -count=1
```

The test indexes the [synthetic Claude transcript](../../tests/fixtures/corrections-calibration/claude.jsonl)
with the shipped preset under a temporary HOME, config and SQLite database.
It invokes the actual extractor with `--database` pointing at that database,
checks the blank-label worksheet (one row per detector) and expected quota
shortfalls, opens exact indexed context, writes fixture-only labels through
`annotate` using both UUID and path/ordinal, and verifies the remaining human
`--pending` queue.
The test uses `--min-confidence 0.4` for the queue to include all four scores.
Neither the fixture nor `fixture-reviewed` is ground truth. No private data,
production thresholds or production labels are involved.

For a standalone offline probe, build the same extractor with:

```bash
CGO_ENABLED=0 GOPROXY=off go build -mod=readonly -o "$SCRATCH/calibration-extract" ./scripts/calibration-extract
```

Use an existing disposable `$SCRATCH` and always pass `--database` with the
fixture index and `--output` with a scratch CSV path. Set `CGO_ENABLED=0`
explicitly for the offline build: although SQLite is pure Go, the default Go
build can select cgo for standard-library dependencies and fail when no C
compiler is on `PATH`. A compiler lookup failure in that default build is a
probe setup error, not evidence of extraction failure.

This is the automated pipeline check to rerun when the old artifact is
unavailable or the extractor changes. The detector tests in
[`internal/corrections`](../../internal/corrections) separately exercise matching,
chat-export suppression, the interrupt length guard and prose/tool filtering.
Neither test suite measures precision, recall, or label quality.

## Outstanding prerequisites

- **Measurement:** Agree on the corpus, detector version, eligibility and
  sampling plan before human review. Validate the worksheet first. The current
  extractor has no origin filter, whereas the production review queue can use
  `--origin human`; record the population explicitly and do not silently treat
  historical/unknown origin as human. The next automated check for a real run
  should report unique identities, detector counts, overlaps, origin eligibility
  and shortfalls before handing the worksheet to a reviewer.
- **Label provenance:** Keep the reviewed identities, detector evidence, reviewer
  or reviewer ID, human vs. agent authorship, date, rubric and corpus/build version
  in a private review artifact. The CSV starts with empty labels, and `annotate`
  stores a free-form label keyed by canonical message coordinate and kind. An
  upsert replaces the previous label; it is not a reviewer log or audit trail.
- **Taxonomy:** Review real labeled examples under the approved rubric, agree on
  label meanings and handling of ambiguous cases, then specify compatibility and
  migration for a future `label_enum`. Detector names and synthetic labels are
  not a taxonomy. No freeze or clustering follows from this smoke test.

## Procedure

### Phase 1: Candidate Extraction (automated)

1. For a separately authorized real run, use a prepared, fixed corpus snapshot.
   Keep `context` on the same snapshot, with no live input mounts or ongoing
   ingestion that could change the windows during review.

2. Assemble a worksheet using the read-only extractor. For example, start with
   up to 13 rows per detector, at most 10 from each source path *per detector*:
   ```bash
   go run ./scripts/calibration-extract \
     --database "$SNAPSHOT_DB" \
     --total 50 \
     --per-detector 13 \
     --per-session 10 \
     --output ~/calibration/corrections-labeling-$(date +%Y-%m-%d).csv
   ```
   This is a deterministic quota sampler at a minimum score of 0.4, not a random
   draw. Explicit `--per-detector` overrides the quota computed from `--total`;
   the extractor does not enforce an overall total, redistribute shortfalls, or
   deduplicate candidates that fire multiple detectors. A missing detector does
   not get a stratum. Count and deduplicate exact identities, retain detector
   membership, and document any shortfall or prespecified supplemental selection
   before calling this a 50-candidate review. The CSV has one `detector` per row
   and `confidence` is the candidate's maximum score, not that detector's score.
   Keep the worksheet **outside the repository**; it contains private session text.

3. For each candidate in the CSV:
   - Note `uuid`, `source_path`, `ordinal`, `detector`, and `confidence`. For context commands, set `BACKSCROLL_DATABASE_PATH` to the same prepared snapshot and use isolated configuration without active ingestion.
   - Retrieve the exact window with `context`. Use the opaque UUID when present; otherwise use the exact `source_path` and `ordinal`.
   - For **lexicon**, request `--before 0 --after 0`. For **rephrase**, **interrupt**, and **denial**, start with `--before 5 --after 5`.
   ```bash
   backscroll context --uuid "$UUID" --before 5 --after 5 --json --max-tokens 2000
   backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL" --before 5 --after 5 --json --max-tokens 2000
   ```

### Labeling Windows

`backscroll context` returns contiguous positions from the indexed sequence, ordered by `(ordinal, id)`. It does not search for the last assistant message or the next user message, and it does not filter by `role`, `content_type`, tool rows, or short stubs.

| Detector | Initial window | Manual selection |
|----------|----------------|------------------|
| **Lexicon** | `0/0` | Evaluate the record with `is_anchor=true`. |
| **Rephrase** | `5/5` | Locate the rephrase and its antecedent using `role`, `content_type`, and `is_anchor`. |
| **Interrupt** | `5/5` | Locate the interrupted message and resumption using `role`, `content_type`, and `is_anchor`. |
| **Denial** | `5/5` | Locate the denial and response using `role`, `content_type`, and `is_anchor`. |

If a required message is missing, expand progressively up to `--before 50 --after 50`. Record **insufficient context** if it still does not appear or the token budget omits it (`truncated=true` or `omitted>0`); do not fill the gap from raw session files.

`backscroll context` is the only authoritative source for manual review: it reads indexed SQLite rows and never falls back to source files. The extractor's `labeling_window_before` and `labeling_window_after` columns are heuristic previews only; they are neither authoritative nor equivalent to a `context` window.

### Phase 2: Hand Labeling (manual)

4. Create a spreadsheet with columns:
   - **Candidate #** (1–50)
   - **UUID** (opaque, when present)
   - **Source Path** (exact stored path)
   - **Ordinal** (message index)
   - **Detectors Fired** (comma-separated)
   - **Max Confidence** (v1 prior)
   - **Context** (indexed window used for judgment)
   - **True Correction?** (yes/no) — YOUR JUDGMENT: did the user actually correct the agent?
   - **Correction Type** (if yes): lexicon|interrupt|denial|rephrase|unknown
   - **Notes** (any ambiguity, edge case, or false-positive reason)

5. For each candidate, read the labeling window and apply **per-detector judgment criteria** (see below).

### Per-Detector Judgment Criteria

| Detector | "Correction" is TRUE when | FALSE when | Example True | Example False |
|----------|---------------------------|-----------|--------------|---------------|
| **Lexicon** | User explicitly steers toward **different action** due to agent misunderstanding. Es ej., "no, not X, do Y instead." | User expresses preference, disagreement, or heated tone without changing instruction. Example: "no, eso no es un bug, es esperado" (user says it's NOT a bug—information, not correction). | Message: "No, I need you to search for files named X, not Y" | Message: "No thanks, I prefer X to Y" |
| **Rephrase** | User re-phrased **because agent misunderstood**, and follow-up shows changed instruction or clarification of intent. | User restates same preference, asks the same question again, or polishes wording without changing substance. | Initial: "Fix auth"; Agent: "fixed it"; User rephrase: "Actually, I mean fix the JWT validation in the login endpoint" (clarification, different scope). | Initial: "Fix auth"; Agent: "fixing..."; User: "Please fix auth again" (same intent, just repeated). |
| **Denial** | Context window shows permission/access denial from agent, **followed by user pivot to alternative approach** (signals user corrected strategy). Expand the indexed window manually to disambiguate. | Context shows procedural denial (e.g., "I cannot execute root commands") without user strategy change, or user message is unrelated to denial. | Assistant: "That command requires sudo, denied."; User: "OK, let me try a non-root alternative instead." | Assistant: "That requires admin permission, denied."; User: "OK" (acceptance, not correction). |
| **Interrupt** | User's resumed message (after interrupt) **changes instruction or strategy** compared to the paused message. Co-occurrence measure: interruption + new direction = correction signal. | Message resumes same instruction unchanged, or interrupt flag is noise. | Paused: "Implement feature X"; Resumed: "Actually, let me try a different approach for feature Y instead." (changed scope/strategy). | Paused: "Implement feature X"; Resumed: "OK, let me implement feature X now" (same instruction, just resumed). |

### Phase 3: Analysis (automated + manual)

6. After labeling, compute per-detector precision:
   - Within each detector's sampled stratum, count each reviewed identity once:
     true corrections / candidates with a yes-or-no judgment. Report the numerator,
     denominator, insufficient-context exclusions and quota shortfalls separately.
   - Example: 9 true corrections in 12 judged lexicon candidates gives 0.75
     sample precision. Do not pool duplicates into an overall estimate or infer
     recall from detector-positive samples.

7. Document findings:
   - Per-detector precision (target ≥0.7 for v1; document if lower)
   - Confidence threshold recommendations (if data suggests a different split)
   - Known false positives (patterns that are hard to disambiguate)

### Phase 4: Threshold Freeze (manual decision)

8. **Before running F3b at scale**, the team reviews the calibration report and approves:
   - Green-light thresholds (or proposes adjustments)
   - Accept documented false positives as v1 limitations
   - Lock detector version: `internal/corrections` detectors must NOT change until re-calibration

## Output Artifact

Keep the candidate-level human judgments, indexed context and identity mapping in
an approved private location outside the repository. A public-safe summary (for
example `docs/eval/corrections-calibration-v1.md`) may record the sampling scope
and version, per-detector counts and precision, limitations, threshold
recommendations and the review decision. Do not commit session text, private
paths, or the identifying ground-truth table.

## Constraints

- **Labeling must be done by a human** (the user, a domain expert, or domain-knowledgeable reviewer — not the LLM).
- **One-time, pre-loop**: if detectors change significantly, re-run calibration on a fresh 50-candidate sample.
- Preserve the private review artifact for authorized audit; fixture expectations and agent annotations are not human reference judgments.

## Timeline

- Target: 2–3 hours for labeling + analysis
- Complete real calibration and review before operating the classification loop at scale.
