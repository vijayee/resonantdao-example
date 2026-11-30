# C_16 Tower — Crisis Chain (Slice #6j) — Design Spec + Plan

Date: 2026-11-16 · Status: ruled in the campaign directive ("ok do the rest") · The CLAIM-CHAIN
shape: a response claim pinned to a VERIFIED crisis, severity-sized by its reviewer.

## Design (spec)

- **C_16 is a submittable claim type** (both phases ride one dimension — the payloads
  distinguish): schema `[submit → verify(single, targeted) → settle]`, `implemented: true`,
  `pickable: true`.
- **The DETECTION claim** (dims `{16:1}`, no `crisisId`): "reporting a live crisis." It pays
  NOTHING to the filer ("spotting one earns nothing") — its purpose is to be VERIFIED, at which
  its reviewers SIZE the crisis: the verify payload for a 16-detection gains `severity?` (an
  integer 1..5, required when a pass would complete the step; absent/invalid → -1). At final
  verify the SEVERITY REGISTER stamps: `CONTRIB_NAMES.crisisSeverity(id)`.
- **The RESPONSE claim** (dims `{16:1}` + `crisisId: string`): "stabilized the verified crisis."
  Gates: (a) submit — the crisisId must be an EXISTING contribution with dims 16 whose SEVERITY
  register is set (i.e. verified-sized); (b) verify — the re-carried `crisisId` pinned against
  the stamps (C_19 pattern).
- **The credit**: a RESPONSE claim's final verify pays the FILER's C_16 tally
  `match × alphaFor(16) × severity × 0.5` (severity 1 → ×0.5 … 5 → ×2.5; severity 3 = the
  neutral ×1 — the demo's sizing knob; flag for veto). NO $RES. The DETECTION claim never
  credits ("causing it earns nothing" — causation is unmachineable; we simply pay nothing).
- **The penalty**: NO new penalty (C_15's gateway covers distortion claims); a falsified
  response simply fails its gate/review.

## Plan (tasks)

**Task 1 — protocol (TDD)**: flags + the C_16 schema + `CONTRIB_NAMES.crisisSeverity(id)` + the
CLAIM_RULES 16 branches (the two payload shapes; the severity stamp at the detection's final
verify; the response's severity-scaled credit; the tie pin). Contracts: T-A detection arc (the
severity stamps; NO tally/credit to the filer); T-B response arc (the credit scales by the
crisis's severity; a severity-3 default arc = ×1.5; severity-1 arc = ×0.5); T-C submit gates
(response against a missing/unverified/un-sized crisis → -1); T-D the forged re-carry pin;
T-E $RES invariant. Commit: `feat(state): C_16 Tower — crisis chains sized by verified severity (TDD)`.

**Task 2 — client/flow**: the claim derivation (dims 16 → the crisis pick — members-kind count 1
whose options are VERIFIED-SIZED 16-claims (ids labeled by summary); NO options → count 0 → the
"crisis pick is optional for the DETECTION shape" — RESOLUTION: the flow is dynamic on a
`chainPick` answer? SIMPLER: the C_16 wizard asks a choice first: 'Report a crisis' → the plain
5-step walk (no crisis pick, no — the detection = submit/verify/settle with a severity at
verify — the VERIFIER'S severity entry rides the verify step: the verify form gains a severity
input for 16-detections? The verify step form is the standard decision radio + reason — the
severity rides the STEP as a members/choice kind? The verify turn is embedded by the lifecycle
page via verifyFlow... RESOLUTION (data-only): the verify payload's severity is the VERIFYING
member's input via the verify form's NEW severity kind (a small 1..5 choice step appended to the
verify turn's flow for 16-detection claims — the verifyFlow factory's dynamic steps per the
entry's dims). Commit: `feat(contribute): the crisis chain — detection sized at verify, response credited`.

**Task 3 — e2e**: the chain arc (bob detects → carol verifies Uphold + severity 4 → the severity
register surfaced; dave's response ties bob's crisis → eve or a fresh pair verifies severity-neutral
(the response's verifier doesn't size; the credit reads the crisis's register) → dave's C_16 chip
pinned at ×2.0 → the filer-no-credit assert (bob's C_16 absent); the response against an UNVERIFIED
crisis is not driverable from the UI (machine-tested). Commit:
`test(e2e): the crisis chain — verified detection, sized response`.

**Task 4 — verification + the de-wonk close** (the standing recipe; the audit LAST), then the
site tag + push.

