# Dimensions #17–#22 — Manual Test Plan (slices #6g..#6p)

Date: 2026-11-16 · Covers the seven dimensions added after the first test plan · Cast: five
tabs ([1] alice custodian · [2] rose · [3] sam · [4] ted · [5] carol) on a fresh scratch DB.
**Numbers are exact — a mismatch is a bug.** Fresh pairs everywhere: reciprocity bars each
pair once per round, so follow the named actors.

**Money cheat-sheet for this plan:** C_2 recording +3 $RES; verify checks +2 $RES each (the
checker); C_9 adoption bonus +5 $RES; everything else (C_16/C_13 credit, C_3/C_4/C_10/C_14)
pays TALLY only — never $RES.

---

## A. C_7 Chariot — the milestone claim (two verified gates)

1. **[2] rose** → Contribute → Start a new contribution → **C_7 Chariot — Driving** → the
   verifier pick: tick `ted` → Next → summary `milestone runner` → evidence → review → submit.
2. **[4] ted** → open rose's claim → the verify form (Uphold + reason) → the phase rail
   advances to the **second** milestone gate.
3. **[4] ted** verifies again (Uphold) → **[2] rose** settles.
- **Expect**: both gates in the rail; ted earns $RES +4 (two checks); after settle rose's
  C_7 tally (Account → tallies) reads `C_7 Driving — 1` (credited once, at the LAST gate).

## B. C_9 Hermit — the discovery claim + the adoption tie

1. **[1] alice** files a DIRECT proposal (`adopt the well code`), 2 options (A/B), no salient
   dims → vote: **[2] rose** votes A (cost 1), **[1] alice** votes A (1) → wait for expiry
   (the demo's 60s window) → execute → the pill reads Executed.
2. **[2] rose** files **C_9 Hermit — Discovering** → gates 1 and 2 (both ted — ted's two
   checks) → the **adopted-decision pick**: alice's executed `adopt the well code` → review
   shows it → submit → **[4] ted** verifies both gates (Uphold ×2) → **[2] rose** settles.
- **Expect**: rose's C_9 tally `C_9 Discovering — 1` AND rose's balance **+5 $RES** (the
  adoption bonus — tie to an EXECUTED proposal only).

## C. C_16 Tower — the crisis chain (severity)

1. **[2] rose** files **C_16 Tower — Crisis Response** with **no crisis pick** (the empty
   pick renders the detection path) → review → submit (the DETECTION claim).
2. **[4] ted** opens it → verify: Uphold + a NEW **How severe?** step (options 1..5) → pick
   **4** → reason → submit.
- **Expect**: no credit to rose (spotting earns nothing); the crisis is now SIZED (4).
3. **[3] sam** files **C_16 Tower** WITH the crisis pick: rose's sized crisis → ted verifies
   → **[3] sam** settles.
- **Expect**: sam's C_16 tally `C_16 Responding — 2` (severity 4 × 0.5); rose's C_16 absent.

## D. C_15 Devil — corroboration + the penalty

1. **[5] carol** files **C_15 Devil — Exposing** with TWO corroborators (rose + ted) → both
   Uphold → settle.
- **Expect**: carol's C_15 `C_15 Exposing — 1`.
2. **[2] rose** files another C_15; the corroborators **Reject** it.
- **Expect**: rose's C_15 `C_15 Exposing — -1` (the symmetric penalty — false exposures cost
  exactly what true ones earn).

## E. C_12 Hanged Man — the reframe (the snapshot must flip)

1. **[1] alice** files a DIRECT proposal (`the water vote`), options (Water/Fire) →
   **[2] rose** votes Water → leader = Water.
2. **[3] sam** files **C_12 Hanged Man — Re-seeing** tied to `the water vote` → reviewer ted.
3. **[1] alice** + **[2] rose** vote **Fire** (2 Fire beats 1 Water — mind the quadratic
   costs; alice's balance covers 1, rose's 2) → the leader flips to Fire.
4. **[4] ted** completes sam's claim verify → **[3] sam** settles.
- **Expect**: sam's C_12 `C_12 Re-seeing — 1`. A claim whose leader never flips verifies to
  a machine rejection.

## F. C_4 Emperor + C_3 Empress — the embedded credits

1. **C_4**: every proposal you EXECUTE (like B-step-1) credits its creator's C_4 tally
   (`C_4 Emperor — 1` per adoption; proposing alone pays nothing — un-executed proposals
   earn nothing).
2. **C_3**: **[1] alice** → Custodians → **Mentoring** panel → declare `rose` →
   **[2] rose**'s NEXT accepted claim pays alice's C_3 tally a **share = 25% of rose's
   credited tallies** → the same round doesn't double; the NEXT cycle re-shares on rose's
   next settle.

## G. C_13 + C_14 — the resource system (the headline)

1. **[1] alice** files **C_13 Death — Ending** (summary `retire the old well`, the
   **learning step is REQUIRED** — an empty learning blocks Next) → reviewer ted → settle.
- **Expect**: alice's C_13 tally `C_13 Death — 1`; resources released.
2. **[2] rose** files + settles a C_13 the same way.
- **Expect**: the pool at **2**.
3. **[1] alice** → Custodians → Weights → **Set band [1, 5]** → **Round** → publish the round
   (audit → reckon → publish; the review shows the pool level).
- **Expect**: IN BAND → both closers earn `C_14 Balancing — 1` (the holding credit); the
  stall counter reads 0.
4. **Custodians → Set band [4, 8]** → the NEXT round closes (a fresh C_13 claim keeps the
   publish fed: a third closure settles → reckon → publish).
- **Expect**: pool 3 < band 4 → NO C_14 credit; the round's explanations carry the **stall**
  (a consecutive miss; two in a row = the designed alarm). Set the band back to [1,5] and
  publish: the stall resets.

---

## The full-Tarot board (all 22)

C_0 (the first-verified entry credit — a fresh member's first verify pays `C_0 Crossing — 1`)
is covered by §7 of the first test plan; C_11 (the audit's `C_11 Weighing — 1`) by §10 — both
run inside G-step-3's publish cycle on this cast.
