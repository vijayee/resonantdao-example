# C_13 Death + C_14 Temperance — The Resource System (Slice #6p) — Design Spec + Plan

Date: 2026-11-16 · Status: approved in brainstorm (the resource design; "looks right") · The
FINAL dimension slice: the two closes the board.

## Design (spec)

**The resource pool:** `CONTRIB_NAMES.resourcePool()` — a numeric REGISTER, the level of released
resources alive in the DAO. Default [1, 5] healthy band; custodians set the band.

**C_13 Death becomes a pickable claim** (`implemented`, `pickable`): `[submit → verify(single,
targeted) → settle]`. The claim: dims `{13:1}`, summary + evidence. **The preserved-learning
gate**: the payload's `learning: string` (what was learned/preserved by ending) is REQUIRED at
submit (non-empty — an empty closure is machine-rejected: "staged endings earn no credit" gate)
+ the reviewer's judgment at verify. At the FINAL verify: the filer's C_13 tally
(`match × alphaFor(13) × harm` — the standing credit) AND the **release**: the pool
`+= match` (the released unit — toRegisterUnits accumulate, the raw/metered pool read raw).
The release attribution: `CONTRIB_NAMES.releasedIn(closureId)` numeric register = the round at
release (stamped at final verify from ROUND_NAMES.current) — the publish-side attribution
reads it via the complete_round ENTRIES payload (the client adds `released?: 1` to the mirror's
C_13 entries... RESOLUTION: the complete_round entries already carry dims; the handler
computes each dims[13] entry's C_14 share directly — no new payload fields; the pool level is
read handler-side (getRegister(resourcePool)).

**The band:** `CALIBRATIONS.healthMin/healthMax` registers (defaults 1/5, stamped by a NEW
custodian op `set_health_band {min,max}` — the Weights panel gains the two inputs in the same
form; validation: 0 ≤ min ≤ max). Policy + pairings both nodes.

**C_14 Temperance — the holding credit at publish** (`implemented: true`, `pickable: false`):
the `complete_round` handler, after the pool read: **in-band** (pool level ∈
[healthMin, healthMax]) → every dims-13 ENTRY in the round's aggregation payload earns its
submitter the C_14 holding tally (`match × alphaFor(14)` — via the entries' released credits,
the recipient = the self-claimed submitter, standing rule); **out-of-band** → no C_14 credit
AND the stall ticks.
**Stall detection**: `CONTRIB_NAMES.healthStall()` numeric — at publish: in-band → 0;
out-of-band → prev + 1; **a stall ≥ 2** writes an explanation record (the round's own visible
"stall detection gateway") and the round explanations surface it. (The designed
"person fixes the stall" is human-side: the band is custodian-set, the stall is the alarm.)

## Plan (tasks)

**Task 1 — protocol (TDD)**: the pool/band/stall registers + the C_13 claim wiring (the
payload's `learning` required at submit; the release at the final verify; the C_14
in-band branch at complete_round + the stall tick; `set_health_band`; the pins [0..21] all
implemented). Contracts: R-A the C_13 arc (the claim → the tally credit + the pool
+match → the release round stamped); R-B the empty-learning closure → -1; R-C the in-band
publish → the C_14 holding credit to the C_13 filer; R-D out-of-band → no C_14 + the stall
tick (≥2 → the stall record); R-E the band op (custodian-only, validation, defaults);
R-F $RES invariant (tally-only everywhere).
Commit: `feat(state): the resource pool — C_13 releases, C_14 holds in the custodian band, the stall gateway (TDD)`.

**Task 2 — client/flow**: DIM_DESCS 13/14 (13 pickable, its claim flow gains the LEARNING
text step — required); the dao accessors (getResourcePool, getHealthBand, getHealthStall);
the Weights panel's band inputs (the set_health_band store op — boolean contract); the
lifecycle waiting text for 'verify-2'... n/a; the tallies surface automatically; the stall
renders via the round explanations. Gates. Commit:
`feat(contribute): the closure claim releases its learning; the account and wizard surface the pool`.

**Task 3 — e2e**: the arc (a C_13 closure claim verified → the pool +1 surfaced; a second
→ +2; publish in-band → the C_14 chips EXACT for the closers; the band set [3,5] → a
publish out-of-band → no C_14 + the stall increments). Commit:
`test(e2e): the resource arc — releases, the band, the holding credit, the stall`.

**Task 4 — verification (the standing recipe) + THE DE-WONK CLOSE (last per the decree) +
the SITE tags (c13, c14) + push → THE BOARD: 22 OF 22.**
