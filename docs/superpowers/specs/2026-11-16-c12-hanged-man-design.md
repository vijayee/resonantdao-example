# C_12 Hanged Man — Reframe Claim (Slice #6m) — Design Spec + Plan

Date: 2026-11-16 · Status: ruled ("yes" to continuing the campaign) · The DECISION-DELTA shape:
a claim that pays only when the tied proposal's leading option FLIPPED after the snapshot.

## Design (spec)

- **C_12 is a submittable claim** — schema `[submit → verify(single, targeted) → settle]`
  (single verify — the reframe is one decisive act), `implemented: true`, `pickable: true`.
- **The claim payload**: dims `{12:1}` + `proposalId` (the reframe's target — an EXISTING
  proposal). At SUBMIT, the handler snapshots the tied proposal's decision state:
  `CONTRIB_NAMES.reframeTotal(claimId)` (the proposal's summed option-vote registers) and
  `CONTRIB_NAMES.reframeLeader(claimId)` (the current leading option's INDEX) — numeric
  registers stamped with the machine's own read (the handler loops `proposalOptionCount`).
- **The verify gate (THE decision-changed truth)**: at the claim's final verify the handler
  RECOMPUTES the tied proposal's sum + leader and requires a DELTA: the leader index must
  DIFFER from the snapshot's (the reframe changed the decision's direction — the strong form).
  Leader unchanged (or the proposal voted nothing since) → -1 (sitting in a pause earns
  nothing). A rejected proposal tie → -1... proposals don't reject — the tie exists check
  suffices at submit (members set); the gate's leader-delta covers the "changed" bar.
- **Re-carry pin**: the verify payload re-carries `proposalId`; a mismatch vs the snapshot-era
  stamps (the snapshot registers carry no id — pin the re-carry via
  `CONTRIB_NAMES.reframedTie(claimId)` OR-set: submit setAdds the proposalId, verify
  setContains) — the C_19 pattern verbatim. A claim re-pointed at a DIFFERENT proposal after
  submit → the leader-delta gate reads THAT proposal (forgery: pointing anywhere with a
  flipped leader — the tie set blocks it: the pinned id must match the stamped element).
- **The credit**: the FILER's C_12 tally (match × alphaFor(12) × harm-factor at final verify).
  $RES: none.
- **The claim flow**: dim 12 → the proposal pick (members kind, options = ALL proposals
  ANY-member, ids as values, count 1) → reviewer → summary/evidence → review (the tie line).
  The picker's DIM_DESCS 12 ("a reframe that flips a real decision — the snapshot must move").

## Plan (tasks)

**Task 1 — protocol (TDD)**: flags + the schema + the snapshot registers + the tie set + the
CLAIM_RULES 12 (submitOk: the proposal exists + the snapshot stamps; verifyGate: the
re-carry pin + the leader-delta; the tally credit). Contracts: H-A the happy arc (submit →
votes flip the leader → verify → the filer's C_12 tally; NO $RES); H-B no-flip → -1 (all
registers stand); H-C the nonexistent-tie submit → -1; H-D the forged re-carry pin; H-E the
proposal with zero votes → -1 (the snapshot is all-zero, the delta impossible). Commit:
`feat(state): C_12 Hanged Man — a reframe must flip the snapshot's leader (TDD)`.

**Task 2 — client/flow**: the claim derivation (12 → the proposal pick: a members-kind with the
proposal-id options = ALL proposals any-member, count 1 — extend claimTieWorld + the
derivation), DIM_DESCS 12, the store ties + verify spread. Gates. Commit:
`feat(contribute): the reframe claim — tied to a real decision it must move`.

**Task 3 — e2e**: the arc (alice files a proposal; bob's C_12 claim ties it pre-votes; the
votes flip the leader to a LATER option; the reviewer completes the claim → bob's C_12 chip
EXACT). Commit: `test(e2e): the reframe arc — the snapshot must flip`.

**Task 4 — verification + the de-wonk close** (the standing recipe; the audit LAST), then the
SITE tag (c12) + push.

## Open calls (auto-resolved, veto in review)

- The CHANGED bar = the LEADER flipped (the strong form). A softer "any vote movement" would
  pay on noise.
- The tie target = ANY proposal (not just un-executed ones — a reframe may move the next
  decision too).
- The snapshot is per-CLAIM (each claim carries its own; two reframes on one proposal carry
  independent snapshots — the second's bar is measured from ITS submit, a fair cycle-gate).
