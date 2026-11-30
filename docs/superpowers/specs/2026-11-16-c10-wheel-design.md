# C_10 Wheel — Fair-Cycle Credit (Slice #6o) — Design Spec + Plan

Date: 2026-11-16 · Status: ruled ("Wire C_10") · The 20th dimension: the audit driver's tally,
credited ONLY on the FAIR close (the designed debt-retry asymmetry).

## Design (spec)

- **The credit**: at a completed `audit_round` op with **fair=true**, the driving member's C_10
  tally += `dimensionDeltaFor(10, 1) × alphaFor(10)` (the spine idiom — no harm factor).
  **fair=false earns NOTHING on C_10**: an unfair close records the round debt and retries —
  the retry is the designed recovery, and only a FAIR cycle completes the wheel.
- The C_11 block sits in the same handler (the C_11 credit regardless of fair/unfair — the
  AUDIT itself is the Just act; C_10 requires the round be FAIR). Both blocks co-exist: the
  C_11 tally for the audit, the C_10 tally for the fair close.
- **DIMENSIONS[10]** `implemented: true`, `pickable: false`.

## Plan

**Task 1 — protocol (TDD)**: contracts W-A the fair audit credits BOTH C_11 (unconditional)
and C_10 (the fair gate); W-B the UNFAIR audit credits C_11 but NOT C_10; W-C the seeded-alpha
scaling arc; W-D $RES invariant; W-E the accumulation on a re-driven rewind replay. Commit:
`feat(state): C_10 Wheel — the fair cycle's tally, credited on the fair close only (TDD)`.

**Task 2 — e2e + verification**: the spine arc's pins gain the C_10 chip (alice's
`C_10 Cycling — 1` alongside the standing C_11/C_20/C_21 pins); the standing recipe; the
de-wonk close (last); the SITE tag (c10 — the penultimate tag; 20 of 22) + push.
