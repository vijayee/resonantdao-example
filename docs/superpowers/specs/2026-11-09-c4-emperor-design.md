# C_4 Emperor — Adopted-Governance Credit (Slice #6k) — Design Spec + Plan

Date: 2026-11-16 · Status: ruled in the campaign directive · An embedded credit on the exec op —
the C_11 idiom, one handler over.

## Design (spec)

- **The credit**: at a completed `execute` op (proposalExecuted flips), the proposal's CREATOR's
  C_4 tally += `dimensionDeltaFor(4, 1) × alphaFor(4)` (no harm; declare-first + raw prev +
  per-mille accumulate — the C_11 shape). "Proposing alone earns nothing": a proposal that
  never EXECUTES never credits (the exec register is the natural once-guard).
- **Scope**: BOTH proposal types execute through the same op — the governance act is the
  adoption itself (veto: if only direct/rule proposals should count, the branch filters on the
  proposal type register).
- **DIMENSIONS[4]** `implemented: true`, `pickable: false` (embedded; the tally surfaces via
  the panels; the site tag follows).
- **NO $RES** (contribution-token credits only).

## Plan (tasks)

**Task 1 — protocol (TDD; riding server/test/contribution.test.ts's exec fixtures)**:
contracts: E-A the execute op credits the creator's C_4 tally (default- and seeded-alpha arcs);
E-B the once-guard (an already-executed re-proposal is rejected — no double credit); E-C the
$RES invariant; E-D non-executed proposals never credit. Commit:
`feat(state): C_4 credits adopted governance — tally to the proposal's creator (TDD)`.

**Task 2 — verification**: the standing recipe. **Task 3 — the de-wonk close**, then the SITE
tag (c04 live) + push.

