# C_8 Strength + C_6 Lovers — The Multi-Party Pair (Slice #6n) — Design Spec + Plan

Date: 2026-11-16 · Status: ruled ("ok do it" to the combined slice) · The last buildable shapes:
PARALLEL ACCEPTANCES — both dims new machinery sharing ONE generic op.

## Design (spec)

**The shared machinery: `accept_claim`** (the ONE new op, both dims' gate):
`{claimId}` signed by an accepting party. Gates: the claim exists; the signer ∈ the claim's
stamp-registered PARTIES set (per-dim: C_8 = the resolution's two disputants;
C_6 = the co-author); not already accepted (setAdd `CONTRIB_NAMES.accepted(claimId)`, signer
tagged); the claim not terminal. Policy: member OR custodian (paired setPolicy). Feed row:
`claim_accepted` ("Y accepts X's Z claim"). Consequential.

**The settle blockers** (the SETTLE handler): a claim whose schema/dims rule requires
acceptances (CLAIM_RULES gains `acceptanceParties?: 'resolutionParties' | 'jointWith'`) must
have ALL its registered parties ∈ accepted(claimId) — else the SETTLE op returns -1 (the whole
op; no partial). Single-accepter claims (every other dim) unchanged (byte-identical).

---

## C_8 Strength — dispute resolution

- **Schema** `[submit → verify(single, targeted) → settle]`, implemented, pickable.
- **The claim payload**: dims `{8:1}`, `partyA`, `partyB` (members, ≠ each other, ≠ the
  resolver), `severitySized?`... the RESOLUTION's size = the resolver's claimed severity
  (an integer 1..5 REQUIRED on the resolution payload — the C_16 raw-register pattern).
- **The stamps**: the parties set (`CONTRIB_NAMES.resolutionParties(id)`: setAdd partyA, partyB)
  + the severity register stamped at the RESOLUTION'S final verify
  (`CONTRIB_NAMES.resolutionSeverity(id)` = raw 1..5 — the verifying member's severity input via
  the verify turn's severity step, the C_16 verifyFlow pattern).
- **The turn-taking**: submit (the resolver) → verify (the targeted reviewer: checks non-party
  neutrality? Machine bar: the reviewer must be NEITHER party — the targeted-set + the
  parties-set cross-check at the verify gate: setContains(resolutionParties(id), op.signerId)
  → -1... the reviewer was NAMED at submit — the verifiers pick screens the parties out; the
  machine gate adds the belt) → **the parties accept** (parallel, each from their own tab) →
  **settle (the resolver)** → the C_8 tally at SETTLE: the resolver's C_8 +=
  `match × alphaFor(8) × (resolutionSeverity × 0.5)` — paid ONCE at settle (the acceptance-
  gated moment; a NEW credit-site: the settle handler's claim-rule branch — the ClaimRule
  gains `creditOnSettle?: { dim, scale }`).
- **The lifecycle**: the parties' acceptance renders as a waiting phase line ("awaiting both
  parties' acceptance: none yet / one" — from the accepted set's known members), the settle
  turn gated behind it.

## C_6 Lovers — the joint build

- **Schema** `[submit → verify(single, targeted) → settle]`, implemented, pickable.
- **The claim payload**: dims `{6:1}`, `jointWith: string` (the co-builder, ≠ filer, member).
- **The stamps**: the joint set (`CONTRIB_NAMES.jointWith(id)`: setAdd filer, jointWith) —
  the accept-set machinery covers BOTH co-builers; the co-author's acceptance REQUIRED before
  settle (the same settler-gate: acceptanceParties 'jointWith').
- **The verification**: the targeted reviewer verifies the JOINT build (the re-carry `jointWith`
  pinned, C_19 pattern).
- **The credit at SETTLE**: the filer's C_6 += half, the co-author's C_6 += half
  (`match × alphaFor(6) × harm` / 2 each — "the shared credit split by verified attribution":
  the machine's honest attribution is the two ACCEPTED owners; even split flagged for veto).
  Both tallies declared-first + accumulated at the settle handler's rule branch
  (`creditOnSettle: { dim: 6, splitHalf: true }` — the ClaimRule shape carries the mode; the
  co-author's name from the jointWith re-carry + the pin).

## Plan (tasks)

**Task 1 — protocol (TDD)**: `accept_claim` (gates/the accept-set/the feed row/policy pairs) +
the settle-blocker machinery (`acceptanceParties` on the ClaimRule; the settle handler's gate)
+ the C_8 resolution rule (parties/severity/tie-free) + the C_6 joint rule (jointWith/the
half-splits at settle). Contracts: M-A the acceptance op (gates: a party, not twice, not a
non-party, not terminal; the feed row); M-B the C_8 arc (the resolution → verify (severity) →
the parties' TWO acceptances → the settle → the resolver's C_8 severity-scaled chip; the settle
WITHOUT both → -1 all-or-nothing); M-C the C_6 arc (the joint filing → the co-author accepts →
verify → settle → BOTH C_6 tallies half each); M-D the pre-slice dims byte-green (no
acceptance requirements); M-E $RES invariant. Commit:
`feat(state): the claim-acceptance op — C_8 resolutions and C_6 joint builds settle only on signed acceptances (TDD)`.

**Task 2 — client/flow**: the accept surface (the resolution/joint claim's lifecycle page gains
the **Accept** turn for registered parties — a mini confirm flow via ds.acceptClaim (boolean
contract)); the C_8/C_6 submit flows (the party picks: members kind ×2 for the resolution;
the jointWith pick for C_6; the C_8 verify turn's severity step); DIM_DESCS 8/6; the store
spreads (partyA/partyB/jointWith/severity + the accepters read for the waiting lines). Gates.
Commit: `feat(contribute): the dispute and joint-build claims — the parties sign in their tabs`.

**Task 3 — e2e**: the C_8 arc (carol+eve the disputants; dave's resolution names them +
severity; each accepts from their own tab (the Accept turn visible); dave settles → carol/eve
see nothing, dave's C_8 chip ×1.5 (severity 3); the settle-before-both rejection leg);
the C_6 arc (bob+carol's joint build: the co-author accepts; both C_6 chips = half each;
without the acceptance the settle fails). Commit: `test(e2e): the multi-party arcs — resolutions signed, joint builds split`.

**Task 4 — verification + the de-wonk close** (the standing recipe; the audit LAST), then the
SITE tags (c08, c06) + push.

## Open calls (auto-resolved, veto in review)

- The C_8 severity: the resolver claims it at submit (1..5), machine-stamped at verify (the
  reviewer's own sizing would double-count); the factor ×0.5..×2.5 (the C_16 convention).
- The C_6 split: EVEN (half each) — the "verified attribution" is the two accepted owners at
  the machine level; uneven splits await real need.
- The acceptance is per-CLAIM, one-shot, and blocks only the settle — verification proceeds
  regardless (a party can't veto verification, only finalization).
