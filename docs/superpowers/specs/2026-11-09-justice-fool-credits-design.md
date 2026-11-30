# C_11 Justice + C_0 Fool — Embedded Credits (Slice #6i) — Design Spec + Plan

Date: 2026-11-09 · Status: ruled in the campaign directive ("ok do it") · Both are embedded
credits on moments that already machine-exist — the C_20/C_21 and C_17 idioms, no new ops.

## Design (spec)

**C_11 Justice — the fairness-audit credit.**
At a completed `audit_round` op, the driving member's C_11 tally += `dimensionDeltaFor(11, 1) ×
alphaFor(11)` (match 1; spine ops carry no harm — no harmFactor term; the per-mille accumulate
idiom verbatim: declare-first the register, raw prev read, `prev + toRegisterUnits(delta)`
with the signer tag). Placed in `makeAuditRoundHandler` after the existing writes — the C_20
block's exact shape, one handler over. DIMENSIONS[11] `implemented: true`, `pickable: false`:
fa stay in the site's audit rows.

**C_0 Fool — the first-crossing credit.**
At a contribution's FINAL verify completion, if the SUBMITTER's first-proven-work register is
STILL UNSET, the submitter's C_0 tally += `dimensionDeltaFor(0, 1) × alphaFor(0)` — the entry
credit for the first work that a third party validated. The once-condition SHARES the
first-proven register the C_17 hook stamps: re-order so the shared read/stamp happens in ONE
place at the verify handler's tally block — (1) the C_0 credit to the submitter, (2) the C_17
hook (oriented guide, unchanged), (3) the stamp. Un-oriented members earn C_0 only; oriented
ones earn both. DIMENSIONS[0] `implemented: true`, `pickable: false`. Registry test pins
([0,1,2,5,7,9,11,15,17,18,19,20,21] implemented) update.

## Testing

- TDD (the round + a new justice/fool suite or riding the established ones): J-A the audit
  credit (unset- and seeded-alpha arcs; the op's standing effects untouched); J-B the C_0
  credit at the first verify (an oriented member earns BOTH C_0 + C_17 at the same event; an
  un-oriented member C_0 only); J-C the once-guard (the second verify credits NEITHER again);
  J-D the seeded-alpha scaling arcs; J-E the $RES invariant (neither credit moves $RES).
- e2e: a fresh member's first contribution verified → their `C_0 … — 1` chip pinned; the
  round's audit driven → alice's `C_11 …` chip pinned; the once-guards hold.
- No picker/lifecycle/client changes (embedded, non-pickable; tallies surface automatically;
  the site tag follows the push).

## Plan (tasks)

**Task 1 — protocol (TDD)**: the two credit blocks + the C_0/C_17 shared first-proven
re-order. Commit: `feat(state): C_11 credits the fair audit; C_0 credits the first proven work (TDD)`.

**Task 2 — e2e + verification**: the pins + the standing recipe. Commit:
`test(e2e): the justice and fool credits pinned`.

**Task 3 — the de-wonk close** (last, per the decree), then the site tag + push.
