# C_3 Empress — Nurture Multiplier (Slice #6l) — Design Spec + Plan

Date: 2026-11-16 · Status: ruled in the campaign directive · The last embedded hook: a MENTOR
declares nurture; the mentee's accepted work pays the mentor a capped share.

## Design (spec)

- **The declaration op** `declare_mentoring` (mentor-signed, payload `{mentee}`): both members,
  ≠ self, and NOT already declared by this mentor for this mentee (the pair once-guard via the
  `CONTRIB_NAMES.mentoring(mentor)` OR-set element `mentee`; a mentor may nurture several
  distinct mentees). Policy: member OR custodian (paired setPolicy lines). Feed row:
  `mentoring_declared` ("X nurtures Y's growth").
- **The C_3 hook** (the settle handler, at an ACCEPTED settle where the mentee carries a mentor):
  the mentor's C_3 tally += **a 25% share of the mentee's settle tally credit** — read the
  mentee's credited dims (dims[7]'s loop: delta = match × alpha × harm) summed as the base →
  the mentor's delta = `toRegisterUnits(base × 0.25)` (round to per-mille; document). The mentor
  may be a SINGLE declared mentor per mentee (the pair register once-guards) — multi-mentors:
  each pair declares independently, each takes its share (capped by the per-pair once-guard at
  the settle: a pair credits AT MOST ONCE per round (`CONTRIB_NAMES.nurturePaid(mentor, mentee,
  round)` numeric 0→1; a second settle in the same round → no double share) — the
  "capped/cycle-gated" design terms machine-checked.
- **The credit target**: the MENTOR (the nurturer's C_3 dimension), $RES untouched (tally-only).
- **DIMENSIONS[3]** `implemented: true`, `pickable: false` (embedded).

## Plan (tasks)

**Task 1 — protocol (TDD)**: the declare op + the settle hook + pins [0..3,...]. Contracts:
N-A the declaration (happy, once-guard, self/non-member -1); N-B the share (the mentee's
accepted settle → the mentor's C_3 tally = 25% of the mentee's written credit; the per-pair
same-round once-guard; the NEXT round's mentee settle re-shares); N-C the un-declared mentee →
nothing; N-D $RES + tally-invariant; N-E the pairing policy (both nodes).
Commit: `feat(state): C_3 Empress — the nurture share, capped and cycle-gated (TDD)`.

**Task 2 — client/flow**: the dao accessors (getMentor(mentee) via the member-scan; the paid
pair read), the store op (`declareMentoring`: boolean contract), the /custodians **Mentoring
panel** (the orientation panel's twin: members pick count 1, options = members minus self minus
the mentor's already-declared pairs), the feed row via consequential ops, the lifecycle page
ride (the mentee's settled contribution shows the mentor's share line? LOW). Gates. Commit:
`feat(custodians): the mentoring declaration — nurture pays its capped share`.

**Task 3 — e2e**: the arc (alice declares mentoring bob → bob's contribution settles → alice's
C_3 chip EXACT at 25% of bob's written credit; the same round's settle doesn't double; the next
cycle's re-share). Commit: `test(e2e): the nurture arc — declared, capped, cycle-gated`.

**Task 4 — verification + the de-wonk close** (the standing recipe; the audit LAST), then the
SITE tag (c03) + push.

## Open calls (auto-resolved, veto in review)

- The share = 25% of the mentee's tally credit — the design's "%" (undetermined in the BPMN);
  modest, scale-absorbing via alpha.
- One declared mentor per mentor/mentee PAIR; multiple pairs allowed independently.
- Cycle-gate = once per round per pair (the paid register).
