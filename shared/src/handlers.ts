import { HandlerState, HandlerOperation } from 'crabs-wasm';
import { AcceptClaimPayload, AddMemberPayload, AppealVerdictPayload, AuditRoundPayload, CastBallotPayload, CastRunoffVotePayload, CompleteRoundPayload, ContributionPayload, DeclareMentoringPayload, DeclareOrientationPayload, ExecutePayload, FinalizeElectionPayload, ProposalPayload, ProposalType, ReassignVerifiersPayload, ReckonRoundPayload, RemoveMemberPayload, SetCalibrationVersionPayload, SetHealthBandPayload, SetRctAlphaPayload, SettleContributionPayload, StartElectionPayload, VerifyContributionPayload, VotePayload } from './types';
import {
  CALIBRATIONS, CHECK_NAMES, CONTRIB_NAMES, CUSTODIAN_SEATS, ELECTION_NAMES, RECIP_NAMES, RES_CONFIG, RES_NAMES, ROUND_NAMES, RCT_NAMES, RUNOFF_SUFFIX, runoffId, STATE_NAMES, TIMING, TOKEN_NAMES, VOTE_THRESHOLD,
} from './policies';
import {
  AGGREGATE_ENTRY_LIMIT, CALIBRATION_VERSION_NUMBERS, derivedVoteBalance, encodeSalientMask,
  isValidRoundEntry, roundRctTotals,
  STAGE_AUDITED, STAGE_OPEN, STAGE_PUBLISHED, STAGE_RECKONED,
} from './round';
import {
  CALIBRATION_VERSION, DIMENSION_COUNT, SCHEMA_VERSION, KNOWN_SCHEMA_VERSIONS, dimensionDeltaFor,
  fromRegisterUnits, harmFactorFor, isValidDims, isValidHarm, isValidSeverity, paymentFor, schemaForRecord,
  strongestHarm, toRegisterUnits, validateEvidenceRef,
  STATUS_ACCEPTED, STATUS_APPEALED, STATUS_PENDING, STATUS_REJECTED,
} from './contribution';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

// The tied decision's live read (slice #6m, C_12) — the vote handler's own
// tally idiom (each option's PNCounter via the optionCount register) read
// with the execute handler's winner idiom: the strict-greater scan means the
// LOWEST max-index wins a tie, byte-identical to `proposalWinner`. The
// leader is -1 only when the proposal holds ZERO votes (a never-minted
// leader) — the snapshot's and the gate's "no leader yet" truth.
function reframeRead(state: HandlerState, proposalId: string): { total: number; leader: number } {
  const optionCount = state.getRegister(TOKEN_NAMES.proposalOptionCount(proposalId)) || 0;
  let total = 0;
  let leaderIdx = -1;
  let leaderCount = 0;
  for (let i = 0; i < optionCount; i++) {
    const count = state.getPNCounter(TOKEN_NAMES.optionVoteCount(proposalId, i)) || 0;
    total += count;
    if (count > leaderCount) {
      leaderCount = count;
      leaderIdx = i;
    }
  }
  return { total, leader: leaderIdx };
}

function isValidProposalType(value: unknown): value is ProposalType {
  return value === 'direct' || value === 'quadratic';
}

function isValidOptions(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= 10 &&
    value.every(isNonEmptyString) &&
    new Set(value).size === value.length
  );
}

// The minimal node surface the claim gates/credits write through (declare-
// first: the real CRABS wrapper throws resource_not_found on an undeclared
// write, so gate reads declare their sets/registers before setContains).
interface ClaimNode {
  addORSet(name: string): void;
  addRegister(name: string, initial?: number): void;
}

// The claim-gate map (slice #6e): the claim family's per-dim rules in one
// structure — the substrate's claim-gate seam. Each wired claim DIMENSION
// keys one entry:
//   - submitOk: the submit-side tie validation (a valid claim payload).
//   - tieSets: the OR-set resource names the claim's stamps write (every
//     submission declares the union of the registry's sets — the pre-#6e
//     behavior preserved, where recognition's sets declared unconditionally).
//   - stamp: the tie facts INTO those sets (setAdd at submit, unique tags).
//   - verifyGate: the pass-path gate — the verify payload RE-CARRIES the tie
//     fields (the machine cannot enumerate the claim's tie OR-sets to find
//     the names, so the ids ride the payload), and the re-carry is NOT
//     trusted: it must satisfy the machine's submit-stamped tie sets and the
//     claim's real predicates. A forged re-carry dies all-or-nothing (no
//     per-check credit, no guard set, no record).
//   - creditTarget/creditDim: the tally credit at the step's final completion
//     — the recipients DIFFER per claim (C_19 credits the RECOGNIZED member;
//     C_5 credits the FILER). The calibration term scales both like every
//     tally.
//   - rejectPenalty (slice #6f, C_15): the symmetric gateway. When set, the
//     claim's FINAL REJECT — a rejection terminates the lifecycle
//     immediately, so every completed reject IS final — decrements the
//     FILER's claim-dim tally by −match × alphaFor(dim): false exposures
//     cost exactly what true ones earn. The per-mille accumulate rides the
//     same prev + toRegisterUnits(delta) idiom with a NEGATIVE delta. Rules
//     without it (C_19/C_5/C_9) keep the reject path's credit-nothing behavior.
//   - claimBonus (slice #6h, C_9): the OPTIONAL $RES side payment at the
//     claim's final completion — the hook the tally credit cannot express
//     because its amount is independent of dims/alpha (C_9's flat adoption
//     bonus: RES_CONFIG.adoptionBonus to the FILER when the verify payload
//     re-carries the submit-stamped adopted-decision tie). The hook writes
//     through the $RES idiom (declare-first balance register, raw prev,
//     prev + toRegisterUnits(bonus)) and records itself in the explanation
//     record's payments. Absent on every rule without a bonus.
//   - creditScale (slice #6j, C_16): the OPTIONAL extra factor the claim's
//     tally credit scales by at its final completion — the hook the fixed
//     match × alpha × harmFactor product cannot express (C_16's response
//     credit reads the TIED crisis's severity register, a value outside the
//     payload). Default 1 — every pre-#6j rule is byte-identical.
//   - stampVerify (slice #6j, C_16): the OPTIONAL state stamp fired at the
//     claim's final completing verify, BEFORE the credit loop's continue —
//     the write the credit path cannot express because the rule may credit
//     nothing (C_16's detection: the reviewer SIZES the crisis into the
//     severity register, the filer earns no tally). Absent on every rule
//     without such a stamp (byte-identical for C_19/C_5/C_7/C_9/C_15).
//   - acceptanceParties (slice #6n, C_8/C_6): the rule's REQUIRED-ACCEPTANCE
//     bar (C_8 = 2, C_6 = 1) — the submit's stamp hook writes it into the
//     requiredAcceptCount register, the generic accept_claim op increments
//     the companion acceptCount register per signed party, and the settle
//     gate reads the two numbers (acceptCount ≥ requiredAcceptCount). A rule
//     without the flag stamps nothing and stays ungated (byte-identical).
//   - creditOnSettle (slice #6n): the OPTIONAL settle-side credit branch —
//     the tally write the verify path cannot express because its AMOUNT and
//     TIMING ride the acceptance-gated settle (C_8: the severity-scaled
//     resolver credit; C_6: the even half-split across BOTH builders). The
//     hook runs in the settle handler after the acceptance gate; a rule
//     whose verify-side credit is absent (creditTarget undefined) and whose
//     dims pay no bounty (paymentFor 0) is NEVER credited at verify — the
//     settle branch is the tally's sole site. Absent on every pre-#6n rule
//     (byte-identical).
// C_19's inline blocks (slice #6a) refactored INTO this map — behavior
// identical for C_19 (its contracts stay byte-green). The next claim types
// (C_15's corroboration etc.) design onto this map, not around it.
// The multi-party acceptance bars (slice #6n): the rule's declarative
// `acceptanceParties` and the submit stamp's register write are ONE number —
// the constants keep them from drifting apart (the settle gate reads the
// REGISTER, the flag documents the rule's requirement).
const RESOLUTION_ACCEPT_PARTIES = 2 as const; // C_8: BOTH disputants sign
const JOINT_ACCEPT_PARTIES = 1 as const;      // C_6: the co-author signs

interface ClaimRule {
  submitOk(state: HandlerState, payload: ContributionPayload, signerId: string): boolean;
  tieSets(contributionId: string): string[];
  stamp(state: HandlerState, payload: ContributionPayload, signerId: string): void;
  // The signerId rides the gate (slice #6n): C_8's neutrality belt needs the
  // REVIEWER's id (op.signerId) to cross-check the parties set — pre-#6n
  // rules ignore it.
  verifyGate(node: ClaimNode, state: HandlerState, payload: VerifyContributionPayload, signerId: string): boolean;
  creditTarget(payload: VerifyContributionPayload): string | undefined;
  creditDim: number;
  acceptanceParties?: number;
  creditOnSettle?(node: ClaimNode, state: HandlerState, payload: SettleContributionPayload, signerId: string): void;
  // THE PENALTY GATEWAY (slice #6f, C_15): the claim's reject pays the FILER.
  rejectPenalty?: boolean;
  // THE BONUS HOOK (slice #6h, C_9): an OPTIONAL flat $RES side payment at
  // the claim's final verify completion (the claimFinal site below fires it
  // once, next to the tally credit).
  claimBonus?(
    node: ClaimNode,
    state: HandlerState,
    payload: VerifyContributionPayload,
    payments: Record<string, number>,
    signerId: string
  ): void;
  // THE CREDIT SCALE (slice #6j, C_16): an OPTIONAL extra factor the claim's
  // tally credit multiplies by (default 1 when absent). Reads machine state
  // OUTSIDE the payload (C_16: the tied crisis's severity register) — the
  // fixed match × alpha × harmFactor product cannot express it.
  creditScale?(state: HandlerState, payload: VerifyContributionPayload): number;
  // THE VERIFY STAMP (slice #6j, C_16): an OPTIONAL machine stamp fired at
  // the claim's final completing verify, before the credit path's early
  // continue — a write the credit path cannot express because the rule may
  // credit nothing (the detection's severity register). Runs AFTER the
  // pass-path gate above, so the state it stamps is gate-validated.
  stampVerify?(node: ClaimNode, state: HandlerState, payload: VerifyContributionPayload, signerId: string): void;
}

const CLAIM_RULES: Record<number, ClaimRule> = {
  // C_19 Recognition (slice #6a): the tied record must simply be ACCEPTED (any
  // member's work); the credited party is the RECOGNIZED member — the filer
  // earns nothing on their own recognition claim.
  19: {
    submitOk: (state, payload, signerId) => {
      const rec = payload.recognized;
      const tie = payload.recordId;
      return (
        isNonEmptyString(rec) && rec !== signerId && state.setContains(STATE_NAMES.members, rec) &&
        isNonEmptyString(tie) && state.setContains(STATE_NAMES.contributions, tie)
      );
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.recognized(contributionId), CONTRIB_NAMES.recordTie(contributionId)],
    stamp: (state, payload, signerId) => {
      state.setAdd(CONTRIB_NAMES.recognized(payload.contributionId), payload.recognized as string, `submit:rec:${signerId}`);
      state.setAdd(CONTRIB_NAMES.recordTie(payload.contributionId), payload.recordId as string, `submit:tie:${signerId}`);
    },
    verifyGate: (node, state, payload) => {
      const tieId = payload.recordId;
      const rec = payload.recognized;
      if (
        !isNonEmptyString(tieId) ||
        !state.setContains(STATE_NAMES.contributions, tieId) ||
        state.getRegister(CONTRIB_NAMES.status(tieId)) !== STATUS_ACCEPTED ||
        !isNonEmptyString(rec) ||
        !state.setContains(STATE_NAMES.members, rec) ||
        rec === payload.submitter
      ) {
        return false;
      }
      // Declare-first per the real-wasm idiom (the submit stamps may not be
      // known to a lagging replica yet; re-declare is a safe
      // duplicate_operation).
      try { node.addORSet(CONTRIB_NAMES.recognized(payload.contributionId)); } catch (err) { /* exists */ }
      try { node.addORSet(CONTRIB_NAMES.recordTie(payload.contributionId)); } catch (err) { /* exists */ }
      return (
        state.setContains(CONTRIB_NAMES.recognized(payload.contributionId), rec) &&
        state.setContains(CONTRIB_NAMES.recordTie(payload.contributionId), tieId)
      );
    },
    creditTarget: (payload) => {
      const rec = payload.recognized;
      return rec && rec !== payload.submitter ? rec : undefined;
    },
    creditDim: 19,
  },
  // C_5 Teaching (slice #6e): the tie SHARPENS on the owner set — the linked
  // record must be ACCEPTED AND authored by the TAUGHT member (the
  // demonstration's proven work belongs to the student). The credit is the
  // FILER's C_5 tally: the teacher's demonstrated-teaching dimension — a
  // self-claim of their own teaching, third-party verified. No $RES movement
  // (money stays tied to building/recording; the classification dim pays no
  // bounty, the credit below is the tally's sole write).
  5: {
    submitOk: (state, payload, signerId) => {
      const taught = payload.taught;
      const tie = payload.recordId;
      return (
        isNonEmptyString(taught) && taught !== signerId && state.setContains(STATE_NAMES.members, taught) &&
        isNonEmptyString(tie) && state.setContains(STATE_NAMES.contributions, tie)
      );
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.taught(contributionId), CONTRIB_NAMES.recordTie(contributionId)],
    stamp: (state, payload, signerId) => {
      state.setAdd(CONTRIB_NAMES.taught(payload.contributionId), payload.taught as string, `submit:taught:${signerId}`);
      state.setAdd(CONTRIB_NAMES.recordTie(payload.contributionId), payload.recordId as string, `submit:tie:${signerId}`);
    },
    verifyGate: (node, state, payload) => {
      const tieId = payload.recordId;
      const taught = payload.taught;
      if (
        !isNonEmptyString(tieId) ||
        !state.setContains(STATE_NAMES.contributions, tieId) ||
        state.getRegister(CONTRIB_NAMES.status(tieId)) !== STATUS_ACCEPTED ||
        !isNonEmptyString(taught) ||
        !state.setContains(STATE_NAMES.members, taught) ||
        taught === payload.submitter
      ) {
        return false;
      }
      // Declare-first per the real-wasm idiom — the tied record's owner set
      // is the pin this gate reads (the tie must be the STUDENT's accepted
      // work, and the owner sets are the machine's authorship stamps).
      try { node.addORSet(CONTRIB_NAMES.owner(tieId)); } catch (err) { /* exists */ }
      try { node.addORSet(CONTRIB_NAMES.taught(payload.contributionId)); } catch (err) { /* exists */ }
      try { node.addORSet(CONTRIB_NAMES.recordTie(payload.contributionId)); } catch (err) { /* exists */ }
      return (
        state.setContains(CONTRIB_NAMES.taught(payload.contributionId), taught) &&
        state.setContains(CONTRIB_NAMES.recordTie(payload.contributionId), tieId) &&
        state.setContains(CONTRIB_NAMES.owner(tieId), taught)
      );
    },
    creditTarget: (payload) => payload.submitter,
    creditDim: 5,
  },
  // C_15 Devil (slice #6f): the exposure claim — NO tie fields, because the
  // corroboration IS the gate: two NAMED corroborators (the submit's targeted
  // set against the schema's all-parties count-2 verify — the C_1 v2 shape)
  // must uphold it, and an unnamed member's op dies at the #4c targeted gate
  // before anything moves. The pass credit is the FILER's C_15 tally (the
  // C_5 recipient shape), and the rejectPenalty gateway makes the claim's
  // final REJECT pay the symmetric negative: exposing validated distortion
  // earns among the largest; false exposures pay the same, negative. $RES is
  // untouched by the whole claim (credibility only; the classification dim
  // pays no bounty — the tally credits are the sole writes).
  15: {
    // The corroborators ride the submit's verifiers field: the gate REQUIRES
    // them named (untargeted → -1; the generic #4c validation pins distinct
    // members ≠ the signer at exactly the schema's count 2).
    submitOk: (_state, payload) => Array.isArray(payload.verifiers) && payload.verifiers.length > 0,
    tieSets: () => [],
    stamp: () => {},
    // The pass path carries no tie re-carry: the corroboration quorum
    // (all-parties, 2) is the machine's whole gate.
    verifyGate: () => true,
    creditTarget: (payload) => payload.submitter,
    creditDim: 15,
    rejectPenalty: true,
  },
  // C_7 Chariot (slice #6g): the milestone claim — C_15's no-tie shape with a
  // SINGLE named verifier (the schema's first verify count 1) who carries BOTH
  // of the two-verify-step schema's gates. The credit is the FILER's C_7
  // tally, and the verify handler fires it at the schema's LAST verify step's
  // completion — the milestones shape the credit's TIMING, not its count. No
  // $RES moves (the classification dim pays no bounty; the tally is the sole
  // write), and no tie re-carry: the gates themselves are the gate.
  7: {
    submitOk: (_state, payload) => Array.isArray(payload.verifiers) && payload.verifiers.length > 0,
    tieSets: () => [],
    stamp: () => {},
    verifyGate: () => true,
    creditTarget: (payload) => payload.submitter,
    creditDim: 7,
  },
  // C_9 Hermit (slice #6h): the MILESTONE machinery verbatim (C_7's shape,
  // the schema's STEPIDS are shared) with one new piece — the OPTIONAL
  // ADOPTION TIE. The gate at submit: when the payload carries `proposalId`
  // it must be a REAL proposal (STATE_NAMES.proposals) AND already EXECUTED
  // (the register the execute handler stamps — the machine's adoption truth;
  // an absent/unexecuted tie → -1); when absent the claim is the plain
  // deep-work walk (no stamp, no bonus). The stamped tie is the pin the
  // verify gate reads, and the bonus is the rule's claimBonus hook.
  9: {
    submitOk: (state, payload) => {
      if (!Array.isArray(payload.verifiers) || payload.verifiers.length === 0) {
        return false; // the milestone shape requires its checker NAMED (C_7's rule verbatim)
      }
      const tie = payload.proposalId;
      if (tie === undefined) {
        return true; // the tie is OPTIONAL — the no-tie claim is valid
      }
      // An executed tie only: execute stamps the register 1 and the
      // executedProposals set for the claim's lifetime; reads of an
      // undeclared register return 0 on every replica, so a lagging replica
      // rejects honestly (the tie's truth is not yet mirrored there).
      return (
        isNonEmptyString(tie) &&
        state.setContains(STATE_NAMES.proposals, tie) &&
        (state.getRegister(TOKEN_NAMES.proposalExecuted(tie)) || 0) === 1
      );
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.adoptedTie(contributionId)],
    stamp: (state, payload, signerId) => {
      if (payload.proposalId === undefined) {
        return; // the no-tie claim stamps nothing
      }
      state.setAdd(
        CONTRIB_NAMES.adoptedTie(payload.contributionId),
        payload.proposalId as string,
        `submit:adopt:${signerId}`
      );
    },
    // The re-carry pin (the C_19/C_5 pattern): the payload's proposalId is
    // NOT trusted — it must satisfy the submit-stamped adoptedTie set. The
    // carried side handles the FORGERIES (a different proposal, or any id on
    // a no-tie claim: neither is in the stamps → -1, all-or-nothing); the
    // absent side is the no-tie claim's honest walk — the machine cannot
    // enumerate the stamp set to prove emptiness, and the omission can only
    // FORFEIT the filer's own bonus (it never gains), so the gate passes and
    // the bonus simply stays unpaid (the claimBonus hook reads the re-carry).
    verifyGate: (node, state, payload) => {
      try { node.addORSet(CONTRIB_NAMES.adoptedTie(payload.contributionId)); } catch (err) { /* exists */ }
      const tie = payload.proposalId;
      if (tie === undefined || tie === '') {
        return true;
      }
      return state.setContains(CONTRIB_NAMES.adoptedTie(payload.contributionId), tie);
    },
    creditTarget: (payload) => payload.submitter,
    creditDim: 9,
    // The ADOPTION BONUS: the flat RES_CONFIG.adoptionBonus to the FILER at
    // the claim's final verify, gated on the re-carried tie surviving the
    // pin above. The $RES idiom verbatim (declare-first, raw prev, prev +
    // toRegisterUnits). Not harm-scaled and not alpha-scaled — the bonus pays
    // for the ADOPTION (the decision's machine state), not the finding's
    // outcome weight; the tally beside it stays the standard claim credit.
    claimBonus: (node, state, payload, payments, signerId) => {
      const tie = payload.proposalId;
      if (!isNonEmptyString(tie)) {
        return; // no tie re-carried → the deep-work path only (D-A)
      }
      try { node.addORSet(CONTRIB_NAMES.adoptedTie(payload.contributionId)); } catch (err) { /* exists */ }
      if (!state.setContains(CONTRIB_NAMES.adoptedTie(payload.contributionId), tie)) {
        return; // the gate already failed this; the hook stays defensible
      }
      const balance = RES_NAMES.balance(payload.submitter);
      try { node.addRegister(balance, 0); } catch (err) { /* exists */ }
      const prev = state.getRegister(balance) || 0;
      state.setRegister(balance, prev + toRegisterUnits(RES_CONFIG.adoptionBonus), signerId);
      payments[payload.submitter] = (payments[payload.submitter] ?? 0) + RES_CONFIG.adoptionBonus;
    },
  },
  // C_16 Tower (slice #6j): ONE dimension riding TWO claim shapes —
  // dispatched on the payload's `crisisId` presence at EVERY hook (no shape
  // ambiguity: undefined = the detection, anything else must validate as a
  // response tie or die).
  //
  // The DETECTION (no crisisId): reporting a live crisis. The filer earns
  // NOTHING ("spotting one earns nothing" — causation stays unmachineable,
  // we simply pay nothing) — the claim's purpose is to be VERIFIED, at which
  // its reviewer SIZES the crisis: the verify payload's `severity` (an
  // integer 1..5, required on every pass — a REJECT never sizes) stamps the
  // RAW integer into the crisis severity register at the final completing
  // pass (the stampVerify hook; the register's 0 = un-sized).
  //
  // The RESPONSE (crisisId carried): stabilizing the crisis. The submit gate
  // requires it to be a REAL contribution whose severity register the
  // machine already stamps — a VERIFIED-SIZED detection (only a 16-detection's
  // final verify writes that register a nonzero value, so the set register
  // carries the dims-16 ∧ verified-sized truth in ONE read; a lagging
  // replica reads 0 and rejects honestly). The verify gate is the C_19-style
  // pin against the submit-stamped crisisTie set (the tied crisis's ACCEPTED
  // status is NOT required — the sizing register is the machine's truth,
  // whatever the lifecycle's later steps say). On the final completing pass
  // the FILER's C_16 tally gains match × alpha × (severity × 0.5) ×
  // harmFactor (the standing harm term, the C_19 pattern) — the creditScale
  // hook reads the crisis's RAW register; dropping the re-carry dispatches
  // the detection shape at every hook, so it can only forfeit the credit.
  // No $RES moves on either shape (the classification dim pays no bounty;
  // the tally and the severity stamp are the whole write set).
  16: {
    submitOk: (state, payload) => {
      const crisisId = payload.crisisId;
      if (crisisId === undefined) {
        return true; // the DETECTION shape: the plain member's walk
      }
      // The RESPONSE shape: the tie must be a real, machine-sized crisis.
      return (
        isNonEmptyString(crisisId) &&
        state.setContains(STATE_NAMES.contributions, crisisId) &&
        (state.getRegister(CONTRIB_NAMES.crisisSeverity(crisisId)) || 0) > 0
      );
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.crisisTie(contributionId)],
    stamp: (state, payload, signerId) => {
      if (!isNonEmptyString(payload.crisisId)) {
        return; // the detection stamps nothing
      }
      state.setAdd(CONTRIB_NAMES.crisisTie(payload.contributionId), payload.crisisId, `submit:crisis:${signerId}`);
    },
    verifyGate: (node, state, payload) => {
      if (isNonEmptyString(payload.crisisId)) {
        // RESPONSE: the re-carry is pinned against the submit-stamped tie
        // set (declare-first per the real-wasm idiom — a lagging replica's
        // re-declare is a safe duplicate_operation).
        try { node.addORSet(CONTRIB_NAMES.crisisTie(payload.contributionId)); } catch (err) { /* exists */ }
        return state.setContains(CONTRIB_NAMES.crisisTie(payload.contributionId), payload.crisisId);
      }
      // DETECTION: a pass SIZES the crisis — the payload must carry the
      // reviewer's severity. Invalid values die outright at the handler's
      // top-level validation; here the presence is the gate (a REJECT never
      // reaches — the gate runs on the pass path only).
      return isValidSeverity(payload.severity);
    },
    creditTarget: (payload) => (isNonEmptyString(payload.crisisId) ? payload.submitter : undefined),
    creditDim: 16,
    creditScale: (state, payload) => {
      // The severity-scaled credit: the TIED crisis's verified severity, read
      // RAW (severity 1..5 → ×0.5..×2.5), never the payload's carry. An
      // un-carried id (the detection dispatch) scales 0 — unreachable for a
      // credited target, defensible here.
      const raw = isNonEmptyString(payload.crisisId)
        ? state.getRegister(CONTRIB_NAMES.crisisSeverity(payload.crisisId)) || 0
        : 0;
      return raw * 0.5;
    },
    stampVerify: (node, state, payload, signerId) => {
      if (isNonEmptyString(payload.crisisId)) {
        return; // the response sizes nothing — only a detection is sized
      }
      const sevReg = CONTRIB_NAMES.crisisSeverity(payload.contributionId);
      try { node.addRegister(sevReg, 0); } catch (err) { /* exists */ }
      state.setRegister(sevReg, payload.severity as number, signerId);
    },
  },
  // C_12 Hanged Man (slice #6m): the REFRAME claim — a claim whose paying bar
  // is the machine's DECISION state. The filer ties a REAL proposal (the tie
  // is REQUIRED — a reframe without a live decision is noise); the submit
  // handler snapshots the tied decision (reframeTotal: the summed
  // option-vote counters; reframeLeader: the leading option's index + 1, 0 =
  // no leader — a zero-vote poll snapshots honestly all-zero); the claim's
  // single completing verify RECOMPUTES the same read and passes only on the
  // STRONG delta: the leader must EXIST at snapshot or at verify AND differ
  // (leader unchanged, or a pause whose snapshot never minted a leader and
  // whose verify still holds none, is -1 — sitting earns nothing; a leader
  // minted from none IS the flip, the unset→set edge, because the
  // recomputed leader only ever reads set when ≥1 vote stands). The re-carry
  // is pinned against the submit-stamped reframedTie set (the C_19 pattern —
  // a claim re-pointed at a DIFFERENT proposal is a forged tie, even if that
  // proposal's leader genuinely flipped). The credit is the FILER's C_12
  // tally (match × alphaFor(12) × harm) — the classification dim pays no
  // $RES bounty and no bonus (the credit is the tally's sole write).
  12: {
    // The milestone shape's named-checker requirement rides along (C_7/C_9's
    // rule verbatim): the single gate must be NAMED at submit (untargeted →
    // -1 at the #4c gate anyway; the rule keeps the shape explicit).
    submitOk: (state, payload) => {
      if (!Array.isArray(payload.verifiers) || payload.verifiers.length === 0) {
        return false; // the named-checker shape (C_7's rule verbatim)
      }
      const tie = payload.proposalId;
      return isNonEmptyString(tie) && state.setContains(STATE_NAMES.proposals, tie);
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.reframedTie(contributionId)],
    stamp: (state, payload, signerId) => {
      // The tie stamp (the pin the verify gate reads) + the decision
      // SNAPSHOT: the machine's own read of the tied proposal's option-vote
      // registers, taken exactly once at submit (the execute handler's idiom
      // — per-option PNCounters via the optionCount register; the strict-
      // greater scan means the LOWEST max-index wins a tie, byte-identical
      // to proposalWinner's). The leader register stores index + 1 (0 = no
      // leader yet — the winner-register idiom that keeps a zero-vote poll's
      // unset state off the winner's index 0).
      state.setAdd(
        CONTRIB_NAMES.reframedTie(payload.contributionId),
        payload.proposalId as string,
        `submit:reframe:${signerId}`
      );
      const snapshot = reframeRead(state, payload.proposalId as string);
      state.setRegister(CONTRIB_NAMES.reframeTotal(payload.contributionId), snapshot.total, signerId);
      if (snapshot.leader >= 0) {
        state.setRegister(CONTRIB_NAMES.reframeLeader(payload.contributionId), snapshot.leader + 1, signerId);
      }
    },
    verifyGate: (node, state, payload) => {
      try { node.addORSet(CONTRIB_NAMES.reframedTie(payload.contributionId)); } catch (err) { /* exists */ }
      const tie = payload.proposalId;
      if (!isNonEmptyString(tie) || !state.setContains(CONTRIB_NAMES.reframedTie(payload.contributionId), tie)) {
        return false; // forged re-carry: re-pointed, or absent on a tie-required claim
      }
      const snapshotLeader = (state.getRegister(CONTRIB_NAMES.reframeLeader(payload.contributionId)) || 0) - 1;
      const now = reframeRead(state, tie);
      // THE STRONG DELTA: the leader must exist at snapshot or at verify AND
      // differ. unset→set (a leader minted from none) counts — the
      // recomputed read is set only when ≥1 vote stands; set→the same set is
      // the pause.
      if (snapshotLeader < 0 && now.leader < 0) {
        return false;
      }
      return snapshotLeader !== now.leader;
    },
    creditTarget: (payload) => payload.submitter,
    creditDim: 12,
  },
  // C_8 Strength (slice #6n): the DISPUTE RESOLUTION — the multi-party pair's
  // first shape, riding the generic accept_claim gate. The resolver (the
  // filer) names the two DISPUTANTS (partyA/partyB: members, ≠ each other, ≠
  // the resolver) and the ONE neutral reviewer (the targeted single count).
  // The submit stamps BOTH disputants into the resolution parties set (the
  // verify gate's neutrality belt) and into the shared claimParties set (the
  // accept op's pin), plus the required-acceptance count 2 (BOTH parties sign
  // before the settle gate opens). The reviewer SIZES the dispute at the
  // verify turn's severity step (the C_16 pattern): a pass REQUIRES the 1..5
  // integer, and the stampVerify hook writes it RAW into the resolution
  // severity register at the final completing pass. The tally-timing shift:
  // C_8 pays NO verify-side credit (paymentFor 0 ∧ creditTarget undefined —
  // the general loops skip it); the settle branch
  // (creditOnSettle) pays the RESOLVER's C_8 tally
  // match × alphaFor(8) × (severity × 0.5) ONCE at the acceptance-gated
  // settle. No $RES moves anywhere (the classification dim pays tallies
  // only). A REJECT never sizes (the gate runs on the pass path only).
  8: {
    submitOk: (state, payload, signerId) => {
      if (!Array.isArray(payload.verifiers) || payload.verifiers.length === 0) {
        return false; // the named-reviewer shape (the resolution needs its neutral checker NAMED)
      }
      const a = payload.partyA;
      const b = payload.partyB;
      return (
        isNonEmptyString(a) && isNonEmptyString(b) &&
        a !== b && a !== signerId && b !== signerId &&
        state.setContains(STATE_NAMES.members, a) &&
        state.setContains(STATE_NAMES.members, b)
      );
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.resolutionParties(contributionId), CONTRIB_NAMES.claimParties(contributionId)],
    stamp: (state, payload, signerId) => {
      // The parties' stamps: BOTH disputants into the resolution set (the
      // verify belt reads it) and into the shared claimParties set (the
      // accept op reads that ONE set), and the required-acceptance bar.
      state.setRegister(CONTRIB_NAMES.requiredAcceptCount(payload.contributionId), RESOLUTION_ACCEPT_PARTIES, signerId);
      state.setAdd(CONTRIB_NAMES.resolutionParties(payload.contributionId), payload.partyA as string, `submit:party:${payload.partyA as string}:${signerId}`);
      state.setAdd(CONTRIB_NAMES.resolutionParties(payload.contributionId), payload.partyB as string, `submit:party:${payload.partyB as string}:${signerId}`);
      state.setAdd(CONTRIB_NAMES.claimParties(payload.contributionId), payload.partyA as string, `submit:party:${payload.partyA as string}:${signerId}`);
      state.setAdd(CONTRIB_NAMES.claimParties(payload.contributionId), payload.partyB as string, `submit:party:${payload.partyB as string}:${signerId}`);
    },
    verifyGate: (node, state, payload, signerId) => {
      // THE SIZING REQUIREMENT (the C_16 detection pattern): a pass SIZES the
      // dispute — the payload must carry the reviewer's 1..5 integer (invalid
      // values die outright at the handler's top-level validation; here the
      // presence is the gate — a REJECT never sizes).
      if (!isValidSeverity(payload.severity)) {
        return false;
      }
      // The neutrality belt: the reviewer must be NEITHER disputant (the
      // client's verifiers pick screens them out; this is the machine's own
      // cross-check — a named reviewer who IS a party dies all-or-nothing).
      // Declare-first per the real-wasm idiom.
      try { node.addORSet(CONTRIB_NAMES.resolutionParties(payload.contributionId)); } catch (err) { /* exists */ }
      return !state.setContains(CONTRIB_NAMES.resolutionParties(payload.contributionId), signerId);
    },
    creditTarget: () => undefined, // the tally's sole site is the settle branch (the timing shift)
    creditDim: 8,
    acceptanceParties: RESOLUTION_ACCEPT_PARTIES,
    // The reviewer's SIZING stamp at the final completing pass — the C_16
    // pattern verbatim: the register stores the reviewer's RAW integer 1..5
    // (the settle credit's read; 0 = un-sized, unreachable for a settled
    // claim since the settle requires the verify step done).
    stampVerify: (node, state, payload, signerId) => {
      const sevReg = CONTRIB_NAMES.resolutionSeverity(payload.contributionId);
      try { node.addRegister(sevReg, 0); } catch (err) { /* exists */ }
      state.setRegister(sevReg, payload.severity as number, signerId);
    },
    // THE SEVERITY-SCALED RESOLVER CREDIT at the acceptance-gated settle:
    // match × alphaFor(8) × (severity × 0.5) — the raw register read (the C_16
    // creditScale convention; severity 3 = ×1.5). A zero severity (never
    // stamped) scales the delta to 0 — nothing moves.
    creditOnSettle: (node, state, payload, signerId) => {
      const sev = state.getRegister(CONTRIB_NAMES.resolutionSeverity(payload.contributionId)) || 0;
      const match = payload.dims?.['8'] ?? 0;
      if (sev <= 0 || match <= 0) {
        return;
      }
      const alphaFor = (i: number) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1;
      const delta = dimensionDeltaFor(8, match) * alphaFor(8) * (sev * 0.5);
      const tallyReg = CONTRIB_NAMES.dimensionBalance(payload.submitter, 8);
      try { node.addRegister(tallyReg, 0); } catch (err) { /* exists */ }
      state.setRegister(tallyReg, (state.getRegister(tallyReg) || 0) + toRegisterUnits(delta), signerId);
    },
  },
  // C_6 Lovers (slice #6n): the JOINT BUILD — the pair's second shape. The
  // filer names the CO-BUILDER (jointWith: a member, ≠ the filer); the submit
  // stamps BOTH builders into the shared jointWith set (the verify/settle
  // re-carry pins read it) and the CO-AUTHOR ALONE into the shared
  // claimParties set (the filer never signs their own build — exactly ONE
  // acceptance gates the settle, requiredAcceptCount 1). The verify re-carries
  // the jointWith name (pinned). The tally-timing shift as on C_8, with the
  // EVEN SPLIT at settle: each builder's C_6 tally gains
  // match × alphaFor(6) × harm ÷ 2 — the harm factor is the verified
  // verdict's strongest carry on the SETTLE payload (client-attested, the
  // settle payload's established trust class). No $RES moves.
  6: {
    submitOk: (state, payload, signerId) => {
      const co = payload.jointWith;
      return isNonEmptyString(co) && co !== signerId && state.setContains(STATE_NAMES.members, co);
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.jointWith(contributionId), CONTRIB_NAMES.claimParties(contributionId)],
    stamp: (state, payload, signerId) => {
      // BOTH builders into the jointWith set (the pins' universe); the
      // CO-AUTHOR alone into the shared claimParties set (the accept op's
      // universe); the required-acceptance bar 1.
      state.setRegister(CONTRIB_NAMES.requiredAcceptCount(payload.contributionId), JOINT_ACCEPT_PARTIES, signerId);
      state.setAdd(CONTRIB_NAMES.jointWith(payload.contributionId), signerId, `submit:jwith:${signerId}:owner`);
      state.setAdd(CONTRIB_NAMES.jointWith(payload.contributionId), payload.jointWith as string, `submit:jwith:${payload.jointWith as string}:${signerId}`);
      state.setAdd(CONTRIB_NAMES.claimParties(payload.contributionId), payload.jointWith as string, `submit:party:${payload.jointWith as string}:${signerId}`);
    },
    verifyGate: (node, state, payload) => {
      // The re-carry pin (the C_19/C_5 pattern): the verify payload's
      // jointWith is NOT trusted — it must satisfy the submit-stamped joint
      // set (a forged or absent name is a forged tie, -1 all-or-nothing).
      if (!isNonEmptyString(payload.jointWith)) {
        return false;
      }
      try { node.addORSet(CONTRIB_NAMES.jointWith(payload.contributionId)); } catch (err) { /* exists */ }
      return state.setContains(CONTRIB_NAMES.jointWith(payload.contributionId), payload.jointWith);
    },
    creditTarget: () => undefined, // the tally's sole site is the settle branch (the timing shift)
    creditDim: 6,
    acceptanceParties: JOINT_ACCEPT_PARTIES,
    // THE EVEN SPLIT at the acceptance-gated settle: each builder's C_6 tally
    // gains match × alphaFor(6) × harmFactor ÷ 2, accumulated per-side with
    // the standing per-mille idiom (each delta rounded ONCE into register
    // units). The co-author's name rides the SETTLE payload's re-carry and
    // the handler pins it against the submit-stamped joint set — a forged
    // name credits nobody and forfeits the filer's own half too (the branch
    // pays both or neither; a settle-side re-carry can only give away
    // nothing).
    creditOnSettle: (node, state, payload, signerId) => {
      const co = payload.jointWith;
      const match = payload.dims?.['6'] ?? 0;
      if (!isNonEmptyString(co) || match <= 0 || co === payload.submitter) {
        return;
      }
      try { node.addORSet(CONTRIB_NAMES.jointWith(payload.contributionId)); } catch (err) { /* exists */ }
      if (!state.setContains(CONTRIB_NAMES.jointWith(payload.contributionId), co)) {
        return; // forged re-carry: the split names nobody
      }
      const alphaFor = (i: number) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1;
      const harm = harmFactorFor(payload.harm);
      const half = (dimensionDeltaFor(6, match) * alphaFor(6) * harm) / 2;
      if (half <= 0) {
        return; // a voided verdict pays nothing (the tally register is never created)
      }
      const filerTally = CONTRIB_NAMES.dimensionBalance(payload.submitter, 6);
      const coTally = CONTRIB_NAMES.dimensionBalance(co, 6);
      try { node.addRegister(filerTally, 0); } catch (err) { /* exists */ }
      try { node.addRegister(coTally, 0); } catch (err) { /* exists */ }
      state.setRegister(filerTally, (state.getRegister(filerTally) || 0) + toRegisterUnits(half), signerId);
      state.setRegister(coTally, (state.getRegister(coTally) || 0) + toRegisterUnits(half), signerId);
    },
  },
  // C_13 Death (slice #6p): the CLOSURE claim — the resource system's release
  // side. The claim walks the standard single-verify schema (submit → verify
  // → settle) with the PRESERVED-LEARNING GATE: the payload's `learning`
  // string is REQUIRED at submit (non-empty after trim — an empty closure is
  // machine-rejected, the "staged endings earn no credit" gate) and stamps
  // into the claim's learning OR-set, the permanent record. There is NO tie
  // re-carry (the gate itself is the gate, the C_15 shape) — a forged carry
  // cannot exist. At the claim's final completing verify (the pass path):
  // the filer's C_13 tally rides the standing credit loop (match ×
  // alphaFor(13) × harm — the C_5 recipient shape), and the stampVerify hook
  // fires THE RELEASE: the resource pool register += match and the claim's
  // releasedIn register stamps the round CURRENT at the release (the publish
  // side reads the entries' dims; this register holds the release's own
  // round). No $RES moves (the classification dim pays no bounty).
  13: {
    // The learning check: present, non-empty, and non-whitespace — the gate
    // runs BEFORE any declaration loop (all-or-nothing), so a staged closure
    // declares nothing.
    submitOk: (_state, payload) => {
      const learning = payload.learning;
      return isNonEmptyString(learning) && learning.trim() !== '';
    },
    tieSets: (contributionId) => [CONTRIB_NAMES.learning(contributionId)],
    stamp: (state, payload, signerId) => {
      state.setAdd(
        CONTRIB_NAMES.learning(payload.contributionId),
        payload.learning as string,
        `submit:learning:${signerId}`
      );
    },
    verifyGate: () => true, // the learning IS the record; no re-carry to pin
    creditTarget: (payload) => payload.submitter,
    creditDim: 13,
    // THE RELEASE (the pool): the ending releases its resources. The pool
    // register accumulates in PER-MILLE units — toRegisterUnits(match) past
    // the raw prev (the standing idiom: declare-first, raw/unset read 0, one
    // rounding per delta, never a read-scale-write cycle). The release is
    // the PLAIN match — NOT alpha-scaled and NOT harm-scaled: the resources
    // left the room whatever the calibration weight or the harm verdict says
    // about the ending's cleanliness (the tally beside it is where the
    // verdict bites). releasedIn stamps the round current at this verify.
    stampVerify: (node, state, payload, signerId) => {
      const match = payload.dims?.['13'] ?? 0;
      if (match <= 0) {
        return; // no match, no release
      }
      const poolReg = CONTRIB_NAMES.resourcePool();
      try { node.addRegister(poolReg, 0); } catch (err) { /* exists */ }
      const prev = state.getRegister(poolReg) || 0;
      state.setRegister(poolReg, prev + toRegisterUnits(match), signerId);
      const releasedReg = CONTRIB_NAMES.releasedIn(payload.contributionId);
      try { node.addRegister(releasedReg, 0); } catch (err) { /* exists */ }
      state.setRegister(releasedReg, state.getRegister(ROUND_NAMES.current()) || 1, signerId);
    },
  },
};

// Every schema starts with a submit step whose op is 'submit_contribution',
// so a successful submission auto-completes step 0: the lifecycle position
// register starts at index 1.
export function makeSubmitContributionHandler(
  node: { addORSet(name: string): void; addPNCounter(name: string): void; addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: ContributionPayload = JSON.parse(op.payload || '{}');
    if (
      !isNonEmptyString(payload.contributionId) ||
      !isNonEmptyString(payload.summary) ||
      // Version gate: BOTH v1 (legacy) and v2 accepted — legacy submissions
      // keep verifying under the rules they were submitted under.
      !KNOWN_SCHEMA_VERSIONS(payload.schemaVersion) ||
      !isValidDims(payload.dims) ||
      !validateEvidenceRef(payload.evidenceRef) ||
      !state.setContains(STATE_NAMES.members, op.signerId) ||
      state.setContains(STATE_NAMES.contributions, payload.contributionId)
    ) {
      return -1;
    }

    // Targeted verification (slice #4c): when the payload names verifiers,
    // they must be pairwise-distinct members ≠ the submitter, exactly the
    // wired schema's verify requirement count. Absent field = untargeted.
    if (payload.verifiers !== undefined) {
      if (
        !Array.isArray(payload.verifiers) ||
        payload.verifiers.length === 0 ||
        new Set(payload.verifiers).size !== payload.verifiers.length ||
        payload.verifiers.includes(op.signerId) ||
        payload.verifiers.some((v) => !isNonEmptyString(v) || !state.setContains(STATE_NAMES.members, v))
      ) {
        return -1;
      }
    }

    const schema = schemaForRecord(payload.schemaVersion, payload.dims);

    if (payload.verifiers !== undefined) {
      const verifyStep = schema.steps.find((s) => s.op === 'verify_contribution');
      if (!verifyStep || payload.verifiers.length !== verifyStep.requirement.count) return -1;
    }

    // The claim family (slices #6a/#6e): per-dim tie validation through the
    // claim-gate map. The tied record's EXISTENCE is required at submit; the
    // tie's ACCEPTED status / authorship are NOT — the verify gate
    // machine-checks those, so a claim settles only over proven work. A
    // payload naming TWO claim rules at once (a dim hybrid) is rejected here —
    // every claim rides exactly one wired claim schema.
    let claimRule: ClaimRule | undefined;
    for (const [dimKey] of Object.entries(payload.dims)) {
      const rule = CLAIM_RULES[Number(dimKey)];
      if (rule !== undefined) {
        if (claimRule !== undefined || !rule.submitOk(state, payload, op.signerId)) {
          return -1;
        }
        claimRule = rule;
      }
    }

    try { node.addORSet(CONTRIB_NAMES.explanations(payload.contributionId)); } catch (err) { /* ignore duplicate */ }
    // The real CRABS wrapper rejects state.setRegister on an undeclared
    // resource, so declare the status register here before writing to it.
    try { node.addRegister(CONTRIB_NAMES.status(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(CONTRIB_NAMES.step(payload.contributionId), 1); } catch (err) { /* ignore duplicate */ }
    // Round stamp: the contribution belongs to the round that was current at
    // submission time; complete_round validates entries against this.
    const round = state.getRegister(ROUND_NAMES.current()) || 1;
    try { node.addRegister(CONTRIB_NAMES.contributionRound(payload.contributionId), round); } catch (err) { /* ignore duplicate */ }
    for (const step of schema.steps) {
      try { node.addPNCounter(CONTRIB_NAMES.stepDone(payload.contributionId, step.stepId)); } catch (err) { /* ignore duplicate */ }
    }
    try { node.addORSet(CONTRIB_NAMES.verifiers(payload.contributionId)); } catch (err) { /* ignore duplicate */ }
    try { node.addORSet(CONTRIB_NAMES.owner(payload.contributionId)); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(CONTRIB_NAMES.verifierCount(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    // C_16's severity register (slice #6j): declared for EVERY contribution —
    // the response's submit gate and credit read the CRISIS's register, and
    // the write site is the detection's final verify. The 0 initial is the
    // machine's "un-sized" state (only a 16-detection's completing pass
    // writes the RAW severity; nothing else ever writes here).
    try { node.addRegister(CONTRIB_NAMES.crisisSeverity(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    // C_12's snapshot registers (slice #6m): declared for EVERY contribution —
    // the reframe's stamp (below, in the claim rule's stamp hook) writes them
    // at submit and the verify gate re-reads them; the 0 initials are the
    // machine's no-snapshot state (a zero-vote poll's leader register
    // STAYS 0 — the unset is the truth the gate's delta math reads).
    try { node.addRegister(CONTRIB_NAMES.reframeTotal(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(CONTRIB_NAMES.reframeLeader(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    // Slice #6n's acceptance registry (C_8/C_6): declared for EVERY
    // contribution — the required-acceptance bar (the rule's stamp writes it;
    // the 0 initial is the machine's ungated state every pre-#6n claim keeps),
    // the accept op's numeric companion and per-signer accepted set, and the
    // resolution's RAW severity register. The 0 initials are the machine's
    // "no requirement / no signature / un-sized" truths.
    try { node.addRegister(CONTRIB_NAMES.requiredAcceptCount(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(CONTRIB_NAMES.acceptCount(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addORSet(CONTRIB_NAMES.accepted(payload.contributionId)); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(CONTRIB_NAMES.resolutionSeverity(payload.contributionId), 0); } catch (err) { /* ignore duplicate */ }
    state.setAdd(CONTRIB_NAMES.owner(payload.contributionId), op.signerId, `submit:owner:${op.signerId}`);
    const verifyStep = schema.steps.find((s) => s.op === 'verify_contribution')!;
    try { node.addRegister(CONTRIB_NAMES.verifyCount(payload.contributionId), verifyStep.requirement.count); } catch (err) { /* ignore duplicate */ }
    if (payload.verifiers !== undefined) {
      for (const v of payload.verifiers) {
        state.setAdd(CONTRIB_NAMES.verifiers(payload.contributionId), v, `submit:${op.signerId}:${v}`);
      }
      state.setRegister(CONTRIB_NAMES.verifierCount(payload.contributionId), payload.verifiers.length, op.signerId);
    }
    // The claim ties' stamps (slices #6a/#6e): every submission declares the
    // claim registry's tie sets (the pre-#6e behavior — recognition's sets
    // declared unconditionally — preserved; re-declare is a safe
    // duplicate_operation), and a claim's rule stamps its tie facts into them.
    // The OR-sets are the permanent record; the verify gate reads the
    // payload's re-carried names (handlers cannot enumerate sets).
    for (const rule of Object.values(CLAIM_RULES)) {
      for (const name of rule.tieSets(payload.contributionId)) {
        try { node.addORSet(name); } catch (err) { /* ignore duplicate */ }
      }
    }
    if (claimRule !== undefined) {
      claimRule.stamp(state, payload, op.signerId);
    }
    state.setRegister(CONTRIB_NAMES.status(payload.contributionId), 0, op.signerId);
    state.incrementPNCounter(CONTRIB_NAMES.stepDone(payload.contributionId, 'submit'), 1, op.signerId);

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const record = {
      contributionId: payload.contributionId,
      submitter: op.signerId,
      dims: payload.dims,
      summary: payload.summary,
      evidenceRef: payload.evidenceRef,
      schemaVersion: payload.schemaVersion,
      submittedAt: nowMs,
    };
    // Explanation record for the submit decision (invariant: every decision
    // emits an explanation record). Element is the JSON record; tag is
    // deterministic and unique per record type — CRABS OR-Sets dedupe by tag,
    // so reusing op.signerId would collide with other records from the same
    // signer and silently drop one of them.
    state.setAdd(CONTRIB_NAMES.explanations(payload.contributionId), JSON.stringify(record), `submit:${op.signerId}`);
    // CRABS OR-Set add dedups by tag, so the tag must be unique per submission
    // (op.signerId would silently drop every contribution after a member's first).
    state.setAdd(STATE_NAMES.contributions, payload.contributionId, payload.contributionId);
    return 0;
  };
}

// Generic lifecycle verify step (op 'verify_contribution'). The schema is
// recomputed deterministically from the payload dims on every replica, so the
// step is resolved against it rather than trusted from the op. Anti-gaming:
// the verifier must differ from the submitter (the submitter is carried in the
// payload, asserted by the caller's client flow).
//
// Declaration safety (real CRABS wrapper): state.setRegister on an undeclared
// register throws resource_not_found, so every register this handler might
// write that was NOT already declared by makeSubmitContributionHandler
// (status/step registers, per-step done counters, explanations ORSet) is
// addRegister'd first — balances and dimension tallies.
export function makeVerifyContributionHandler(
  node: { addRegister(name: string, initial?: number): void; addORSet(name: string): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: VerifyContributionPayload = JSON.parse(op.payload || '{}');
    if (
      !isNonEmptyString(payload.contributionId) ||
      !isNonEmptyString(payload.submitter) ||
      !isNonEmptyString(payload.stepId) ||
      !isNonEmptyString(payload.reason) ||
      typeof payload.pass !== 'boolean' ||
      !isValidDims(payload.dims) ||
      // Optional record version: when present it must be known (legacy 'v1'
      // or current 'v2'); omitted defaults to SCHEMA_VERSION below.
      (payload.schemaVersion !== undefined && !KNOWN_SCHEMA_VERSIONS(payload.schemaVersion)) ||
      // Harm verdicts must be valid if present — invalid strings are rejected
      // outright, never defaulted silently.
      !isValidHarm(payload.harm) ||
      !isValidHarm(payload.priorHarm) ||
      // C_16's crisis severity (slice #6j): when present it must be the
      // reviewer's integer 1..5 — invalid values are rejected outright,
      // never defaulted silently (the harm-verdict pattern); ABSENT is legal
      // (the response shape carries none, and the detection's gate below
      // requires it on the pass path only).
      (payload.severity !== undefined && !isValidSeverity(payload.severity)) ||
      payload.submitter === op.signerId
    ) {
      return -1;
    }
    if (
      !state.setContains(STATE_NAMES.members, payload.submitter) ||
      !state.setContains(STATE_NAMES.contributions, payload.contributionId)
    ) {
      return -1;
    }
    // Owner pin: the payload's `submitter` claim is a re-carry, not the
    // truth — it must satisfy the machine's submit-stamped owner set (the
    // stamps are the referee, the same read settle/appeal/reassign do on
    // theirs). A forged submitter dies here, before ANY write: no per-check
    // credit, no accuracy accrual, no reciprocity record, no stepDone, no
    // tally. Declare-first per the real-wasm idiom.
    try { node.addORSet(CONTRIB_NAMES.owner(payload.contributionId)); } catch (err) { /* replay idempotence */ }
    if (!state.setContains(CONTRIB_NAMES.owner(payload.contributionId), payload.submitter)) {
      return -1;
    }

    const statusReg = CONTRIB_NAMES.status(payload.contributionId);
    const stepReg = CONTRIB_NAMES.step(payload.contributionId);
    const status = state.getRegister(statusReg);
    if (status === undefined || (status !== STATUS_PENDING && status !== STATUS_APPEALED)) {
      return -1; // accepted/terminal, rejected outside an appeal, or never submitted
    }
    const stepIndex = state.getRegister(stepReg);
    if (stepIndex === undefined || !Number.isInteger(stepIndex) || stepIndex < 0) {
      return -1;
    }
    // Schema resolution: from the record's schema version (payload-attested,
    // defaulting to current 'v2') + the payload dims — legacy v1 records
    // verify under the v1 rules they were submitted under.
    const schema = schemaForRecord(payload.schemaVersion ?? SCHEMA_VERSION, payload.dims);
    const step = schema.steps[stepIndex];
    if (!step || step.op !== 'verify_contribution' || step.stepId !== payload.stepId) {
      return -1;
    }

    // Targeted verification (slice #4c): when the named set is non-empty, ONLY
    // a named verifier may act — the set itself carries the targeting and its
    // numeric companion is the bit (handlers cannot enumerate sets); a 0
    // count (legacy payloads) keeps the untargeted class rule verbatim. The
    // declare-first guards match the pattern above: replay may reach the gate
    // before the submit/reassign declarations are known to this node.
    try { node.addORSet(CONTRIB_NAMES.verifiers(payload.contributionId)); } catch (err) { /* exists */ }
    try { node.addRegister(CONTRIB_NAMES.verifierCount(payload.contributionId), 0); } catch (err) { /* exists */ }
    const targetCount = state.getRegister(CONTRIB_NAMES.verifierCount(payload.contributionId)) ?? 0;
    if (targetCount > 0 && !state.setContains(CONTRIB_NAMES.verifiers(payload.contributionId), op.signerId)) {
      return -1; // targeted: an unnamed member may not verify this contribution
    }

    // Reciprocity conflict guard — the last validation tier, all-or-nothing:
    // any barred verifier exits here, before the per-check credit, so a
    // blocked check pays nothing and mutates no guard set.
    //
    // The milestone carve (slice #6g): a multi-verify-step schema's pair
    // rules key per-verify-STEP, not per-pair-lifetime — ONE named verifier
    // carries BOTH of a milestone claim's gates, and a pair whose check
    // history is already consumed (earlier work) stays eligible for the
    // claim's two ops (the #4c targeted set bounds who that is). The data
    // carve is scoped to the schema's shape: a single-verify schema keeps
    // the standing pair-once bar verbatim.
    const milestoneClaim = schema.steps.filter((s) => s.op === 'verify_contribution').length > 1;
    if (
      step.requirement.mode === 'all-parties' &&
      Array.isArray(payload.priorVerifiers) && payload.priorVerifiers.includes(op.signerId)
    ) {
      return -1; // all-parties partial step: distinct verifiers (client-attested prior list)
    }
    if (
      !milestoneClaim &&
      state.setContains(RECIP_NAMES.verifiedBy(payload.submitter), op.signerId)
    ) {
      return -1; // per-pair once: this verifier already verified this submitter
    }
    if (
      !milestoneClaim &&
      state.setContains(RECIP_NAMES.verifiedBy(op.signerId), payload.submitter)
    ) {
      return -1; // mutual loop bar: the submitter previously verified this verifier
    }

    // The claim gate hook (slices #6a/#6e): per-dim predicates the pass path
    // must satisfy before ANY write. The verify payload RE-CARRIES the claim's
    // tie fields (the machine cannot enumerate the claim's tie OR-sets to
    // find the names — the ids ride the payload), but the re-carry is NOT
    // trusted: the claim-gate map's gate pins it against the claim's
    // submit-stamped tie sets (setContains reads them — the same
    // machine-pinned read settle/appeal use on the owner set) and runs the
    // claim's real predicates (C_19: the tied record holds the machine's
    // accepted status; C_5: the tie is ALSO the taught member's accepted
    // record — the owner-set pin). A payload naming a different record or a
    // different credited/taught member is a forged tie. A failing gate exits
    // all-or-nothing: no per-check credit, no guard set, no record.
    if (payload.pass) {
      for (const [dimKey] of Object.entries(payload.dims)) {
        const rule = CLAIM_RULES[Number(dimKey)];
        // The signerId rides the gate (slice #6n): C_8's neutrality belt
        // cross-checks the reviewer against the resolution's parties set —
        // pre-#6n rules ignore the parameter.
        if (rule !== undefined && !rule.verifyGate(node, state, payload, op.signerId)) {
          return -1;
        }
      }
    }

    // The orientation gate (slice #6d, C_17): when the payload RE-CARRIES the
    // submitter's guide (the machine cannot enumerate the registry OR-set to
    // find the guide — RESOLUTION B as in the recognition ties), the re-carry
    // is NOT trusted: it must satisfy the machine's declare-stamped registry
    // (setContains reads the stamps — the same machine-pinned read the owner
    // pin and the tie gate use). A payload naming a member the registry does
    // not stamp is a forged guide: -1, before ANY write (no per-check credit,
    // no accuracy accrual, no reciprocity record, no stepDone, no tally).
    // When the payload carries no guide name the gate and the hook below are
    // absent entirely — the un-oriented member's verify is byte-identical to
    // every pre-#6d arc.
    if (payload.orientedBy !== undefined) {
      try { node.addORSet(CONTRIB_NAMES.orientedBy(payload.submitter)); } catch (err) { /* replay idempotence */ }
      if (
        !isNonEmptyString(payload.orientedBy) ||
        !state.setContains(CONTRIB_NAMES.orientedBy(payload.submitter), payload.orientedBy)
      ) {
        return -1;
      }
    }

    // Per-check credit for the ACTOR on every completed verification,
    // pass or reject (C_18 Moon). RES balances are stored in per-mille
    // register units (toRegisterUnits); reads divide by REG_SCALE.
    const actorBalance = RES_NAMES.balance(op.signerId);
    try { node.addRegister(actorBalance, 0); } catch (err) { /* ignore duplicate */ }
    state.setRegister(actorBalance, (state.getRegister(actorBalance) || 0) + toRegisterUnits(RES_CONFIG.verificationCheckCredit), op.signerId);

    // Verifier-accuracy total: one increment per completed check (pass or
    // reject), and the reciprocity record that this verifier checked this
    // submitter (OR-Set element = signer, tag = {signer}:{contributionId} —
    // the tag must be unique PER ADD, because CRABS setAdd silently drops an
    // add whose tag it has already seen even for a different element: two
    // verifiers of one two-check contribution (and a post-appeal re-verifier
    // after a reject) must not collide on the bare contributionId).
    // Written alongside the per-check credit so guard sets only ever mutate
    // on verifications that were actually accepted.
    try { node.addRegister(CHECK_NAMES.total(op.signerId), 0); } catch (err) { /* exists */ }
    state.setRegister(CHECK_NAMES.total(op.signerId), (state.getRegister(CHECK_NAMES.total(op.signerId)) || 0) + 1, op.signerId);
    try { node.addORSet(RECIP_NAMES.verifiedBy(payload.submitter)); } catch (err) { /* exists */ }
    state.setAdd(RECIP_NAMES.verifiedBy(payload.submitter), op.signerId, `${op.signerId}:${payload.contributionId}`);

    const doneName = CONTRIB_NAMES.stepDone(payload.contributionId, step.stepId);
    state.incrementPNCounter(doneName, 1, op.signerId);
    const done = state.getPNCounter(doneName) || 0;
    const isFinal = done >= step.requirement.count;
    // The per-contribution-final gate (slice #6g): payments fire at a verify
    // step's final completion — for a two-verify schema that would mean TWICE
    // (once per gate), so the bounty/tally/claim-credit loops gate on the
    // schema's LAST verify step (the milestone claim's M2). A single-verify
    // schema's only verify step coincides — every pre-#6g arc is
    // byte-identical. The step advance below stays per-step-final: each gate
    // moves the register forward.
    let lastVerifyIndex = -1;
    for (let i = schema.steps.length - 1; i >= 0; i--) {
      if (schema.steps[i].op === 'verify_contribution') {
        lastVerifyIndex = i;
        break;
      }
    }
    const claimFinal = isFinal && stepIndex === lastVerifyIndex;

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const verification = { verifier: op.signerId, pass: payload.pass, reason: payload.reason, at: nowMs };

    // Effective harm verdict: strongest-wins across the step's checks
    // (voided > reduced > none). Computed BEFORE any write so a voided or
    // reduced outcome never pays partially on a mid-flight error.
    const effectiveHarm = strongestHarm(payload.priorHarm, payload.harm);
    const harmFactor = harmFactorFor(effectiveHarm);
    // The calibration term (slice #6a's general rule): the dimension's live
    // weight scales every tally credit AND the penalty — the same register
    // the RCT aggregation reads; default weight 1 (the :1251 idiom). Hoisted
    // above the reject block so the penalty gateway reads it too.
    const alphaFor = (i: number) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1;

    if (!payload.pass) {
      // THE PENALTY GATEWAY (slice #6f, C_15): the claim rule that declares
      // it pays the FILER on the claim's final resolution — and a rejection
      // terminates the lifecycle immediately, so this reject IS final. The
      // delta is the symmetric negative of the reward
      // (−match × alphaFor(dim), no harm term: a rejected check never
      // resolves an effective outcome), written through the same per-mille
      // accumulate with a NEGATIVE delta
      // (prev + toRegisterUnits(delta); no read-scale-write cycle). An
      // unnamed member's reject never reaches this loop (the #4c targeted
      // gate exits above), so only a named corroborator can pull the trigger.
      for (const [dimKey, match] of Object.entries(payload.dims)) {
        const rule = CLAIM_RULES[Number(dimKey)];
        if (rule?.rejectPenalty !== true) {
          continue;
        }
        const delta = -(dimensionDeltaFor(Number(dimKey), match) * alphaFor(Number(dimKey)));
        const tallyReg = CONTRIB_NAMES.dimensionBalance(payload.submitter, Number(dimKey));
        try { node.addRegister(tallyReg, 0); } catch (err) { /* ignore duplicate */ }
        state.setRegister(tallyReg, (state.getRegister(tallyReg) || 0) + toRegisterUnits(delta), op.signerId);
      }

      // Rejection terminates the lifecycle immediately; dimension tallies are
      // NOT touched (outcome voided) — the sole exception is a claim rule's
      // rejectPenalty gateway above (C_15's symmetric penalty). No payments
      // apply on this path — the record carries this check's verdict, not an
      // effective outcome.
      try { node.addRegister(statusReg, 0); } catch (err) { /* ignore duplicate */ }
      state.setRegister(statusReg, 2, op.signerId);
      const record = {
        contributionId: payload.contributionId,
        stepId: step.stepId,
        verification,
        payments: {} as Record<string, number>,
        harm: payload.harm ?? 'none',
        calibrationVersion: CALIBRATION_VERSION,
        schemaVersion: schema.schemaVersion,
      };
      // Tag rule (slice #6h de-wonk): CRABS dedupes OR-Set adds by TAG, so a
      // bare `verify:${signer}` would silently drop every earlier record —
      // a two-verify-step schema's M1 record replaced by M2's, an appeal
      // re-review's record replaced by the pre-appeal one. The tag carries
      // the step id + the check's ordinal (the pre-increment done counter),
      // making EVERY completed check its own element.
      state.setAdd(
        CONTRIB_NAMES.explanations(payload.contributionId),
        JSON.stringify(record),
        `verify:${op.signerId}:${step.stepId}:${done}`
      );
      return 0;
    }

    const payments: Record<string, number> = {};
    if (claimFinal) {
      // Submitter outcome bounties: every non-per-check rule fires once at the
      // claim's LAST verify step's final completion (slice #6g: the milestone
      // claim's gates shape the credit's timing, never its count). The actor
      // entry (per-check) was already paid above. The verified harm scales
      // the outcome (never the verifier's per-check credit paid above).
      let submitterAmount = 0;
      for (const pay of step.pays ?? []) {
        if (pay.rule === 'per-dims') {
          for (const [dimKey, match] of Object.entries(payload.dims)) {
            submitterAmount += paymentFor(Number(dimKey), match);
          }
        } else if (pay.rule === 'flat') {
          submitterAmount += pay.amount ?? 0;
        }
      }
      submitterAmount *= harmFactor;
      if (submitterAmount > 0 && payload.submitter !== op.signerId) {
        const submitterBalance = RES_NAMES.balance(payload.submitter);
        try { node.addRegister(submitterBalance, 0); } catch (err) { /* ignore duplicate */ }
        // The bounty amount and the > 0 guard live in LOGICAL units; the
        // register keeps per-mille units (delta rounded once per write).
        state.setRegister(submitterBalance, (state.getRegister(submitterBalance) || 0) + toRegisterUnits(submitterAmount), op.signerId);
        payments[payload.submitter] = submitterAmount;
      }

      // Dimension tallies grow by the accept delta scaled by the harm factor —
      // but only for dimensions with an implemented payment rule;
      // classification-only dims (payment 0) cannot be distinguished from
      // never-set on the register and are skipped FIRST, then a voided verdict
      // (factor 0) is skipped too so the tally register is never created.
      for (const [dimKey, match] of Object.entries(payload.dims)) {
        const dimIndex = Number(dimKey);
        if (paymentFor(dimIndex, match) <= 0) {
          continue;
        }
        const delta = dimensionDeltaFor(dimIndex, match) * alphaFor(dimIndex) * harmFactor;
        if (delta <= 0) {
          continue;
        }
        const tallyReg = CONTRIB_NAMES.dimensionBalance(payload.submitter, dimIndex);
        try { node.addRegister(tallyReg, 0); } catch (err) { /* ignore duplicate */ }
        // Tallies accumulate in per-mille register units: the logical delta is
        // rounded once and added to the scaled total (no read-scale-write
        // cycle, so no rounding drift across rounds).
        state.setRegister(tallyReg, (state.getRegister(tallyReg) || 0) + toRegisterUnits(delta), op.signerId);
      }

      // Recognition (slice #6a, C_19) / teaching (slice #6e, C_5): the
      // claim's PER-DIM credit — the claim-gate map decides the recipient,
      // and the targets genuinely differ (C_19 credits the RECOGNIZED member
      // — the submitter earns nothing on a claim about another's work; C_5
      // credits the FILER — the teacher's demonstrated-teaching tally, a
      // self-claim of their own teaching, third-party verified). The general
      // bounty loop above pays nothing for these classification dims and the
      // tally loop skips them; this credit is the tally's sole write, scaled
      // by the calibration term like every other.
      for (const [dimKey] of Object.entries(payload.dims)) {
        const rule = CLAIM_RULES[Number(dimKey)];
        if (rule === undefined) {
          continue;
        }
        // The verify-stamp hook (slice #6j, C_16): a rule's OPTIONAL stamp at
        // its final completing verify, fired BEFORE the credit path's early
        // continue — the write the credit path cannot express because the
        // rule may credit nothing (the detection's severity register). A rule
        // without the hook is untouched (byte-identical for every pre-#6j
        // claim).
        rule.stampVerify?.(node, state, payload, op.signerId);
        const creditTo = rule.creditTarget(payload);
        if (!creditTo) {
          continue;
        }
        const creditTally = CONTRIB_NAMES.dimensionBalance(creditTo, rule.creditDim);
        try { node.addRegister(creditTally, 0); } catch (err) { /* ignore duplicate */ }
        // The credit scale (slice #6j, C_16): a rule's OPTIONAL extra factor
        // — default 1 (every pre-#6j rule's product is byte-identical).
        const creditScale = rule.creditScale ? rule.creditScale(state, payload) : 1;
        state.setRegister(
          creditTally,
          (state.getRegister(creditTally) || 0) +
            toRegisterUnits(dimensionDeltaFor(rule.creditDim, payload.dims[dimKey]) * alphaFor(rule.creditDim) * harmFactor * creditScale),
          op.signerId
        );
        // The BONUS HOOK (slice #6h, C_9): a rule's optional flat $RES side
        // payment beside the tally — the adopt bonus rides the claim's final
        // completion exactly like the tally credit does.
        rule.claimBonus?.(node, state, payload, payments, op.signerId);
      }
    }

    if (isFinal) {
      // The first-proven gate (slices #6d/#6i): the once-read happens ONCE at
      // the tally block. `firstProven(member)` is the #6d rule itself — the
      // register stamps on the member's FIRST completed verify step — and now
      // both credits on the tally block consume it. Ordering per the #6i
      // spec: (1) the C_0 credit to the submitter, (2) the C_17 hook, (3) the
      // ONE stamp.
      const firstReg = CONTRIB_NAMES.firstProven(payload.submitter);
      try { node.addRegister(firstReg, 0); } catch (err) { /* replay idempotence */ }
      const firstProvenOnce = (state.getRegister(firstReg) || 0) !== 1;
      if (firstProvenOnce) {
        // (1) The first-crossing credit (slice #6i, C_0 Fool): the entry
        // credit for the first work a third party validated — the
        // SUBMITTER's C_0 tally via the per-mille accumulate idiom
        // (declare-first, raw prev, prev + toRegisterUnits(delta) with the
        // signer tag). The delta follows the spine-credit rule — match 1 ×
        // alphaFor(0), NO harm term: the proven event is the completion, not
        // the outcome weight. An un-oriented member earns C_0 only; an
        // oriented one earns the C_17 credit beside it at the same event.
        const foolTally = CONTRIB_NAMES.dimensionBalance(payload.submitter, 0);
        try { node.addRegister(foolTally, 0); } catch (err) { /* exists */ }
        state.setRegister(
          foolTally,
          (state.getRegister(foolTally) || 0) + toRegisterUnits(dimensionDeltaFor(0, 1) * alphaFor(0)),
          op.signerId
        );
        // (2) The orientation credit (slice #6d, C_17): the SUBMITTER's guide
        // earns the C_17 tally when the guide's orientee's work is FIRST
        // proven — the completion of this verify step IS that first proven
        // work. The hook's once-condition arrives as the shared boolean
        // above (the gate/stamp moved UP into the shared block — behavior
        // identical: the same gate, the same credit, one stamp below). The
        // credited amount follows the recognition pattern verbatim (match ×
        // alphaFor(17) × the verified harm factor, register units).
        if (payload.orientedBy !== undefined) {
          const guideTally = CONTRIB_NAMES.dimensionBalance(payload.orientedBy, 17);
          try { node.addRegister(guideTally, 0); } catch (err) { /* exists */ }
          state.setRegister(
            guideTally,
            (state.getRegister(guideTally) || 0) + toRegisterUnits(dimensionDeltaFor(17, 1) * alphaFor(17) * harmFactor),
            op.signerId
          );
        }
        // (3) The ONE stamp: the shared register marks the member's first
        // proven work — oriented or not — so the second completed verify
        // step credits NEITHER again.
        state.setRegister(firstReg, 1, op.signerId);
      }

      // Step advance: at a terminal step the contribution is accepted.
      try { node.addRegister(stepReg, 0); } catch (err) { /* ignore duplicate */ }
      try { node.addRegister(statusReg, 0); } catch (err) { /* ignore duplicate */ }
      if (stepIndex + 1 < schema.steps.length) {
        state.setRegister(stepReg, stepIndex + 1, op.signerId);
      } else {
        state.setRegister(statusReg, 1, op.signerId);
      }
    }

    const record = {
      contributionId: payload.contributionId,
      stepId: step.stepId,
      verification,
      payments,
      harm: effectiveHarm,
      calibrationVersion: CALIBRATION_VERSION,
      schemaVersion: schema.schemaVersion,
    };
    // The tag rule above (slice #6h de-wonk): step id + the check's ordinal —
    // every completed check keeps its own explanation record.
    state.setAdd(
      CONTRIB_NAMES.explanations(payload.contributionId),
      JSON.stringify(record),
      `verify:${op.signerId}:${step.stepId}:${done}`
    );
    return 0;
  };
}

// Terminal lifecycle settle step (op 'settle_contribution'): the submitter
// acknowledges the verified outcome; the lifecycle finalizes as accepted. No
// payments — every payout already fired at the final verify completion.
// Step location: the settle op may RE-CARRY the record's dims+schemaVersion
// (slice #6g, C_7 — the verify payload's establish pattern), and the handler
// locates the settle step in the schema resolved from them (multi-step
// schemas place it at a different index than the phase-1 pin of 2). A payload
// without the re-carry keeps the legacy positional check — the settle step
// exists only as terminal step (index 2) in the single-verify schemas, and
// the legacy byte-compat leaves every pre-#6g payload untouched. A malformed
// re-carry (invalid dims / unknown version) dies outright — never defaulted
// silently.
export function makeSettleContributionHandler(
  node: { addRegister(name: string, initial?: number): void; addORSet(name: string): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: SettleContributionPayload = JSON.parse(op.payload || '{}');
    if (
      !isNonEmptyString(payload.contributionId) ||
      !isNonEmptyString(payload.submitter) ||
      !isNonEmptyString(payload.reason) ||
      (payload.schemaVersion !== undefined && !KNOWN_SCHEMA_VERSIONS(payload.schemaVersion)) ||
      (payload.dims !== undefined && !isValidDims(payload.dims)) ||
      // The joint-build verdict re-carry (slice #6n, C_6): present values must
      // be valid harm verdicts — invalid strings are rejected outright, never
      // defaulted silently (the harm-verdict pattern). ABSENT is legal (the
      // C_8 and pre-#6n settles carry none).
      !isValidHarm(payload.harm)
    ) {
      return -1;
    }
    if (payload.submitter !== op.signerId) {
      return -1; // settlement is the submitter's final acknowledgment
    }
    // Ownership is machine state, not the payload claim (slice #4c's flag):
    // the owner set records the TRUE submitter at submit time.
    try { node.addORSet(CONTRIB_NAMES.owner(payload.contributionId)); } catch (err) { /* replay idempotence */ }
    if (!state.setContains(CONTRIB_NAMES.owner(payload.contributionId), op.signerId)) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.contributions, payload.contributionId)) {
      return -1;
    }
    const statusReg = CONTRIB_NAMES.status(payload.contributionId);
    const status = state.getRegister(statusReg);
    // An appealed contribution re-verifies through the same schema path with
    // the status register left at STATUS_APPEALED (verify only finalizes the
    // status at a terminal step), so settlement accepts STATUS_APPEALED too.
    if (status === undefined || (status !== STATUS_PENDING && status !== STATUS_APPEALED)) {
      return -1; // already accepted/terminal, or never submitted
    }
    let settleIndex: number;
    if (payload.dims !== undefined) {
      const schema = schemaForRecord(payload.schemaVersion ?? SCHEMA_VERSION, payload.dims);
      settleIndex = schema.steps.findIndex((s) => s.op === 'settle_contribution');
      if (settleIndex < 0) {
        return -1; // a schema without a settle step settles nothing
      }
    } else {
      settleIndex = 2; // legacy positional: the single-verify schemas' terminal
    }
    if (state.getRegister(CONTRIB_NAMES.step(payload.contributionId)) !== settleIndex) {
      return -1;
    }
    // THE ACCEPTANCE GATE (slice #6n, C_8/C_6): a claim whose rule requires
    // party signatures (requiredAcceptCount > 0, stamped by the rule's submit
    // branch) settles ONLY once every required signature stands — the machine's
    // numeric acceptance registry, read as acceptCount ≥ requiredAcceptCount.
    // The gate reads REGISTERS keyed by the claim id (the honest machine
    // route): it holds regardless of the settle payload's dims re-carry, so a
    // legacy-positional settle (no dims) cannot bypass it, and it never fires
    // on a pre-#6n claim (required 0 — byte-identical, no acceptances ever
    // demanded). All-or-nothing: the whole op dies BEFORE any write below.
    const requiredAccepts = state.getRegister(CONTRIB_NAMES.requiredAcceptCount(payload.contributionId)) || 0;
    if (requiredAccepts > 0 && (state.getRegister(CONTRIB_NAMES.acceptCount(payload.contributionId)) || 0) < requiredAccepts) {
      return -1;
    }
    // Client-attested verifier list (deduped, non-empty strings only) — every
    // listed verifier must be a member; validated before any write so a bad
    // list leaves the settlement state untouched.
    const verifiers = Array.isArray(payload.verifiers)
      ? [...new Set(payload.verifiers.filter((v) => typeof v === 'string' && v !== ''))]
      : [];
    for (const verifier of verifiers) {
      if (!state.setContains(STATE_NAMES.members, verifier)) {
        return -1;
      }
    }

    // Upheld increments fire on acceptance-at-settle — the phase-3 accuracy
    // proxy (upheld vs the per-completed-check total written by the verify
    // handler).
    for (const verifier of verifiers) {
      try { node.addRegister(CHECK_NAMES.upheld(verifier), 0); } catch (err) { /* exists */ }
      state.setRegister(CHECK_NAMES.upheld(verifier), (state.getRegister(CHECK_NAMES.upheld(verifier)) || 0) + 1, op.signerId);
    }

    const doneReg = CONTRIB_NAMES.stepDone(payload.contributionId, 'settle');
    state.incrementPNCounter(doneReg, 1, op.signerId);
    state.setRegister(statusReg, 1, op.signerId);

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const explanation = {
      contributionId: payload.contributionId,
      stepId: 'settle',
      settlement: { settler: op.signerId, reason: payload.reason, at: nowMs },
      calibrationVersion: CALIBRATION_VERSION,
    };
    state.setAdd(CONTRIB_NAMES.explanations(payload.contributionId), JSON.stringify(explanation), `settle:${op.signerId}`);

    // THE NURTURE SHARE (slice #6l, C_3): an accepted settle of a declared
    // mentee's work pays the MENTOR — a 25% share of the mentee's CREDITED
    // tally for the record's dimensions. The #5-finding shape: the tally
    // credits fired at the FINAL VERIFY, so the share READS the mentee's
    // already-credited dimensionBalance registers RAW here (per-mille
    // units — the raw/unset read is 0, so a dim the verify handler never
    // credited contributes nothing) instead of re-deriving the delta. The
    // base is those readings' LOGICAL sum; the mentor's delta rounds ONCE
    // into per-mille register units (toRegisterUnits(base × 0.25)) and
    // accumulates through the standing idiom (declare-first, raw prev,
    // prev + toRegisterUnits(delta)). No $RES moves (tally-only — the
    // nurture credit rides the mentor's C_3 dimension, never a bounty).
    //
    // The mentor's name RE-CARRIES on the settle payload (the
    // creator/orientedBy pattern — the machine cannot enumerate the
    // per-mentor `mentoring:` OR-sets to FIND the name) and the re-carry is
    // NOT trusted: it must satisfy the declare-stamped registry set (a
    // forged name credits nobody; the op's standing writes above are
    // independent). A legacy settle without the dims re-carry has no record
    // dims to read — no share. The share is ONCE-GATED per pair per ROUND
    // (the nurturePaid register): stamped the moment the pin passes, so a
    // second settle of the same pair in the same round still succeeds but
    // re-pays nothing, and the NEXT round's settle re-shares against the
    // then-live tallies.
    if (isNonEmptyString(payload.mentor) && payload.dims !== undefined) {
      const mentee = op.signerId;
      try { node.addORSet(CONTRIB_NAMES.mentoring(payload.mentor)); } catch (err) { /* declared by declare_mentoring */ }
      if (state.setContains(CONTRIB_NAMES.mentoring(payload.mentor), mentee)) {
        const round = state.getRegister(ROUND_NAMES.current()) || 1;
        const paidReg = CONTRIB_NAMES.nurturePaid(payload.mentor, mentee, round);
        try { node.addRegister(paidReg, 0); } catch (err) { /* replay idempotence */ }
        if ((state.getRegister(paidReg) || 0) !== 1) {
          state.setRegister(paidReg, 1, op.signerId);
          let rawSum = 0;
          for (const dimKey of Object.keys(payload.dims)) {
            rawSum += state.getRegister(CONTRIB_NAMES.dimensionBalance(mentee, Number(dimKey))) || 0;
          }
          // The round-to-per-mille point: 25% of the logical credited tally
          // is rounded ONCE here — never read-scale-adjust-write cycles, so
          // no rounding drift across rounds.
          const share = toRegisterUnits(fromRegisterUnits(rawSum) * 0.25);
          if (share > 0) {
            const mentorTally = CONTRIB_NAMES.dimensionBalance(payload.mentor, 3);
            try { node.addRegister(mentorTally, 0); } catch (err) { /* exists */ }
            state.setRegister(mentorTally, (state.getRegister(mentorTally) || 0) + share, op.signerId);
          }
        }
      }
    }

    // THE MULTI-PARTY CREDIT (slice #6n, C_8/C_6): the settlement-side claim
    // rules — the tally writes whose AMOUNT and TIMING ride the
    // acceptance-gated settle (C_8's severity-scaled resolver credit, C_6's
    // even half-split). The verify handler NEVER touches these dims (payment
    // 0 ∧ no creditTarget on their rules — the C_8/C_6 tally's sole site is
    // this branch); a legacy settle without the dims re-carry credits nothing
    // (no record dims to dispatch on — the pre-#6n shape).
    if (payload.dims !== undefined) {
      for (const [dimKey] of Object.entries(payload.dims)) {
        const rule = CLAIM_RULES[Number(dimKey)];
        rule?.creditOnSettle?.(node, state, payload, op.signerId);
      }
    }
    return 0;
  };
}

// Lifecycle op 'accept_claim' (slice #6n, C_8/C_6): the ONE generic
// multi-party acceptance. Any REGISTERED PARTY of the claim signs their
// acceptance — C_8's two disputants, C_6's sole co-author; the party universe
// is ONE submit-stamped set (claimParties) both dims' rules write, so the op
// stays per-dim-agnostic. Gates, all-or-nothing before any write: the claim
// exists (the contributions set) and is NOT terminal (status 0 pending or 3
// appealed — an accepted/rejected claim takes no more signatures); the signer
// is a member and IN the claimParties set (the machine's party pin — a
// non-party signature is forged); the signer has not ALREADY accepted (the
// once-per-signer bar setContains reads); and the optional owner re-carry
// (the feed row's filer name) must satisfy the machine's owner set. On
// success: the accepted OR-set carries the signer (signer-tagged), the
// NUMERIC acceptCount register increments (the settle gate's read — handlers
// cannot count OR-set elements), and the explanation record exists (the
// every-decision-explains invariant). The op PAYS NOBODY — a signature, not
// a wage.
export function makeAcceptClaimHandler(
  node: { addORSet(name: string): void; addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: AcceptClaimPayload = JSON.parse(op.payload || '{}');
    if (!isNonEmptyString(payload.claimId)) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.members, op.signerId)) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.contributions, payload.claimId)) {
      return -1; // a ghost claim accepts nobody
    }
    const status = state.getRegister(CONTRIB_NAMES.status(payload.claimId));
    if (status !== STATUS_PENDING && status !== STATUS_APPEALED) {
      return -1; // accepted/rejected claims are terminal — the door is closed
    }
    // The PARTY pin: the signer must be IN the submit-stamped claimParties
    // set (C_8's disputants, C_6's co-author — the ONE shared registry). A
    // membership test needs no set enumeration: the signer is KNOWN.
    try { node.addORSet(CONTRIB_NAMES.claimParties(payload.claimId)); } catch (err) { /* declared by submit */ }
    if (!state.setContains(CONTRIB_NAMES.claimParties(payload.claimId), op.signerId)) {
      return -1;
    }
    // The once-per-signer bar: a party signs exactly once (a repeat is -1).
    try { node.addORSet(CONTRIB_NAMES.accepted(payload.claimId)); } catch (err) { /* declared by submit */ }
    if (state.setContains(CONTRIB_NAMES.accepted(payload.claimId), op.signerId)) {
      return -1;
    }
    // The feed row's filer name rides as an owner-pinned re-carry (the C_19/
    // creator pattern): an absent re-carry is legal (the row degrades), a
    // FORGED one is refused outright — the machine's owner set is the
    // referee, and a wrong name buys nothing.
    if (payload.submitter !== undefined) {
      try { node.addORSet(CONTRIB_NAMES.owner(payload.claimId)); } catch (err) { /* declared by submit */ }
      if (!isNonEmptyString(payload.submitter) || !state.setContains(CONTRIB_NAMES.owner(payload.claimId), payload.submitter)) {
        return -1;
      }
    }
    // The writes: the signer-tagged acceptance and the numeric companion the
    // settle gate reads.
    state.setAdd(CONTRIB_NAMES.accepted(payload.claimId), op.signerId, `accept:${op.signerId}`);
    try { node.addRegister(CONTRIB_NAMES.acceptCount(payload.claimId), 0); } catch (err) { /* declared by submit */ }
    state.setRegister(
      CONTRIB_NAMES.acceptCount(payload.claimId),
      (state.getRegister(CONTRIB_NAMES.acceptCount(payload.claimId)) || 0) + 1,
      op.signerId
    );
    // The explanation record (invariant: every decision emits one). Tag
    // unique per signer (CRABS dedupes setAdd by tag; one accept per signer
    // makes the bare signer tag collision-free).
    try { node.addORSet(CONTRIB_NAMES.explanations(payload.claimId)); } catch (err) { /* declared by submit */ }
    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const record = {
      claimId: payload.claimId,
      accepter: op.signerId,
      ...(payload.submitter !== undefined ? { submitter: payload.submitter } : {}),
      at: nowMs,
    };
    state.setAdd(CONTRIB_NAMES.explanations(payload.claimId), JSON.stringify(record), `accept:${op.signerId}`);
    return 0;
  };
}

// Lifecycle op 'appeal_verdict' (phase 3): the submitter re-opens a REJECTED
// contribution exactly once. The appealed register is a once-guard that
// survives re-review — a re-rejection cannot appeal again (no chained
// appeals). The verify and settle handlers accept STATUS_APPEALED like
// STATUS_PENDING, so a re-opened contribution flows through the same schema
// path as a fresh lifecycle (verify advances the step; settle finalizes).
export function makeAppealVerdictHandler(
  node: { addRegister(name: string, initial?: number): void; addORSet(name: string): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: AppealVerdictPayload = JSON.parse(op.payload || '{}');
    if (
      !isNonEmptyString(payload.contributionId) ||
      !isNonEmptyString(payload.submitter) ||
      !isNonEmptyString(payload.reason) ||
      (payload.schemaVersion !== undefined && !KNOWN_SCHEMA_VERSIONS(payload.schemaVersion)) ||
      (payload.dims !== undefined && !isValidDims(payload.dims))
    ) {
      return -1;
    }
    if (payload.submitter !== op.signerId) {
      return -1; // appeals are the submitter's alone
    }
    // Ownership is machine state, not the payload claim (slice #4c's flag):
    // the owner set records the TRUE submitter at submit time.
    try { node.addORSet(CONTRIB_NAMES.owner(payload.contributionId)); } catch (err) { /* replay idempotence */ }
    if (!state.setContains(CONTRIB_NAMES.owner(payload.contributionId), op.signerId)) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.contributions, payload.contributionId)) {
      return -1;
    }
    const statusReg = CONTRIB_NAMES.status(payload.contributionId);
    const appealedReg = CONTRIB_NAMES.appealed(payload.contributionId);
    if (state.getRegister(statusReg) !== STATUS_REJECTED) {
      return -1; // only rejected contributions are appealable
    }
    // Undeclared appealed register reads undefined (mock) / 0 (real wasm) —
    // both pass this once-guard.
    if (state.getRegister(appealedReg) === 1) {
      return -1; // once per contribution
    }

    // The rewind plan, resolved BEFORE any write (validate-before-write:
    // a schema whose first verify step cannot be located must not have
    // consumed the once-guard). With the record's schema re-carried (slice
    // #6g, C_7 — the verify/settle payload's establish pattern) both the
    // rewind index and the gates-to-reset come from the resolved schema: a
    // two-verify schema rewinds to its 'verify' index and clears the second
    // gate's counter too (a rejected milestone check must not pre-satisfy
    // the re-review). Without the re-carry the legacy positional rewind
    // stands — every pre-#6g schema places verify at index 1 and a
    // rejection never advances past it.
    let rewindIndex = 1;
    let verifyStepIds = ['verify'];
    if (payload.dims !== undefined) {
      const schema = schemaForRecord(payload.schemaVersion ?? SCHEMA_VERSION, payload.dims);
      rewindIndex = schema.steps.findIndex((s) => s.op === 'verify_contribution');
      if (rewindIndex < 0) {
        return -1;
      }
      verifyStepIds = schema.steps
        .filter((s) => s.op === 'verify_contribution')
        .map((s) => s.stepId);
    }

    // Declaration-first (real wasm throws resource_not_found on undeclared
    // writes): the appealed register and the explanations ORSet are declared
    // here if absent; status/step were declared by the submit handler.
    try { node.addRegister(appealedReg, 0); } catch (err) { /* exists */ }
    state.setRegister(appealedReg, 1, op.signerId);
    state.setRegister(statusReg, STATUS_APPEALED, op.signerId);
    state.setRegister(CONTRIB_NAMES.step(payload.contributionId), rewindIndex, op.signerId);
    // Reset EVERY verify gate's completion counter, so the appealed
    // re-review requires the FULL fresh quorum at each gate
    // (decrementPNCounter is exact — PNCounters support decrement; the
    // pre-appeal verdicts no longer occupy slots).
    for (const stepId of verifyStepIds) {
      const doneReg = CONTRIB_NAMES.stepDone(payload.contributionId, stepId);
      const done = state.getPNCounter(doneReg) || 0;
      if (done > 0) {
        state.decrementPNCounter(doneReg, done, op.signerId);
      }
    }

    try { node.addORSet(CONTRIB_NAMES.explanations(payload.contributionId)); } catch (err) { /* declared by submit */ }
    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const explanation = {
      contributionId: payload.contributionId,
      stepId: 'appeal',
      reason: payload.reason,
      at: nowMs,
    };
    state.setAdd(CONTRIB_NAMES.explanations(payload.contributionId), JSON.stringify(explanation), `appeal:${op.signerId}`);
    return 0;
  };
}

// Lifecycle op 'reassign_verifiers' (targeted verification, slice #4c): the
// SUBMITTER adds replacement verifiers to the named set while verification
// still has open slots. Authenticated against the machine's owner set (the
// payload-claim pattern settle/appeal use is the flagged forgeable gap; this
// op does better). Grow-only — a reassignment never shrinks the assignment.
export function makeReassignVerifiersHandler(
  node: { addORSet(name: string): void; addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: ReassignVerifiersPayload = JSON.parse(op.payload || '{}');
    if (!isNonEmptyString(payload.contributionId) || !Array.isArray(payload.verifiers)) return -1;
    try { node.addORSet(CONTRIB_NAMES.verifiers(payload.contributionId)); } catch (err) { /* replay idempotence */ }
    try { node.addRegister(CONTRIB_NAMES.verifierCount(payload.contributionId), 0); } catch (err) { /* replay idempotence */ }
    // Targeted only: an untargeted contribution (count 0/absent) reassigns nothing.
    const targetCount = state.getRegister(CONTRIB_NAMES.verifierCount(payload.contributionId)) ?? 0;
    if (targetCount <= 0) return -1;
    const status = state.getRegister(CONTRIB_NAMES.status(payload.contributionId));
    if (status === undefined || (status !== STATUS_PENDING && status !== STATUS_APPEALED)) return -1;
    // Owner/verifyCount OR-set+registers are declared by submit at Task 1; the
    // defensive declares are replay idempotence.
    try { node.addORSet(CONTRIB_NAMES.owner(payload.contributionId)); } catch (err) { /* replay idempotence */ }
    if (!state.setContains(CONTRIB_NAMES.owner(payload.contributionId), op.signerId)) return -1;
    // ...only while verification has remaining slots — requirement state
    // lives in registers (handlers cannot enumerate sets):
    const need = state.getRegister(CONTRIB_NAMES.verifyCount(payload.contributionId)) ?? 0;
    if (need <= 0) return -1;
    const done = state.getPNCounter(CONTRIB_NAMES.stepDone(payload.contributionId, 'verify')) || 0;
    const remaining = need - done;
    if (remaining <= 0) return -1;
    if (payload.verifiers.length !== remaining) return -1;
    if (
      new Set(payload.verifiers).size !== payload.verifiers.length ||
      payload.verifiers.includes(op.signerId) ||
      payload.verifiers.some((v) => !isNonEmptyString(v) || !state.setContains(STATE_NAMES.members, v))
    ) return -1;
    // Grow-only: a name already in the set must not be re-added (setAdd would
    // silently drop it, silently shrinking the remaining count).
    for (const v of payload.verifiers) {
      if (state.setContains(CONTRIB_NAMES.verifiers(payload.contributionId), v)) return -1;
    }
    for (const v of payload.verifiers) {
      state.setAdd(CONTRIB_NAMES.verifiers(payload.contributionId), v, `reassign:${op.signerId}:${v}`);
    }
    state.setRegister(CONTRIB_NAMES.verifierCount(payload.contributionId), targetCount + payload.verifiers.length, op.signerId);
    return 0;
  };
}

// Orientation op 'declare_orientation' (slice #6d, C_17): the GUIDE declares
// an ORIENTEE — the onboarding trail's visible event. FIRST-WINS: a
// per-orientee once-register (0→1) makes the SECOND orientation of the same
// orientee a rejection; the winning guide's name is stamped into the registry
// OR-set, which the verify handler later cross-checks against the verify
// payload's re-carried guide name.
export function makeDeclareOrientationHandler(
  node: { addORSet(name: string): void; addRegister(name: string, initial?: number): void },
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: DeclareOrientationPayload = JSON.parse(op.payload || '{}');
    if (!isNonEmptyString(payload.orientee) || payload.orientee === op.signerId) {
      return -1; // self-orientation is not onboarding
    }
    if (!state.setContains(STATE_NAMES.members, op.signerId) || !state.setContains(STATE_NAMES.members, payload.orientee)) {
      return -1; // both parties must be members
    }
    // Declare-before-write (real wasm throws resource_not_found on undeclared
    // writes; re-declare is a safe duplicate_operation). The undeclared
    // once-register reads 0 on every replica, so the first orientation passes
    // the guard — the same read the appeal handler's once-guard uses.
    const onceReg = CONTRIB_NAMES.oriented(payload.orientee);
    try { node.addRegister(onceReg, 0); } catch (err) { /* exists */ }
    try { node.addORSet(CONTRIB_NAMES.orientedBy(payload.orientee)); } catch (err) { /* exists */ }
    if ((state.getRegister(onceReg) || 0) === 1) {
      return -1; // the FIRST orientation of the orientee wins
    }
    state.setRegister(onceReg, 1, op.signerId);
    state.setAdd(CONTRIB_NAMES.orientedBy(payload.orientee), op.signerId, `orient:${op.signerId}`);
    return 0;
  };
}

// Mentoring op 'declare_mentoring' (slice #6l, C_3): the MENTOR declares a
// MENTEE — the nurture relation's visible event. The PAIR once-guard: a
// mentor may nurture several DISTINCT mentees, but never the same mentee
// twice (setContains on the per-mentor OR-set is the guard). The declare
// stamps the mentee's name into `mentoring:${mentor}` — the registry the
// settle hook later pins the settle payload's re-carried mentor against
// (the machine cannot enumerate OR-sets, so names re-carry).
export function makeDeclareMentoringHandler(
  node: { addORSet(name: string): void },
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: DeclareMentoringPayload = JSON.parse(op.payload || '{}');
    if (!isNonEmptyString(payload.mentee) || payload.mentee === op.signerId) {
      return -1; // self-mentoring is not nurture
    }
    if (!state.setContains(STATE_NAMES.members, op.signerId) || !state.setContains(STATE_NAMES.members, payload.mentee)) {
      return -1; // both parties must be members
    }
    // Declare-before-write (real wasm throws resource_not_found on undeclared
    // writes; re-declare is a safe duplicate_operation) — the orientation
    // registry's idiom.
    try { node.addORSet(CONTRIB_NAMES.mentoring(op.signerId)); } catch (err) { /* exists */ }
    if (state.setContains(CONTRIB_NAMES.mentoring(op.signerId), payload.mentee)) {
      return -1; // the pair once-guard: this mentor already declared this mentee
    }
    // Tag unique per pair (CRABS dedupes setAdd by tag).
    state.setAdd(CONTRIB_NAMES.mentoring(op.signerId), payload.mentee, `nurture:${op.signerId}:${payload.mentee}`);
    return 0;
  };
}

export function makeAddMemberHandler() {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: AddMemberPayload = JSON.parse(op.payload || '{}');
    if (!isNonEmptyString(payload.username) || !isNonEmptyString(payload.publicKeyHex)) {
      return -1;
    }
    state.setAdd(STATE_NAMES.members, payload.username, payload.publicKeyHex);
    return 0;
  };
}

export function makeCreateProposalHandler(
  node: { addORSet(name: string): void; addPNCounter(name: string): void; addRegister(name: string, initial?: number): void; addOneShotSet(name: string): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: ProposalPayload = JSON.parse(op.payload || '{}');
    if (
      !isNonEmptyString(payload.proposalId) ||
      !isNonEmptyString(payload.title) ||
      !isValidProposalType(payload.proposalType) ||
      !isValidOptions(payload.options)
    ) {
      return -1;
    }
    if (payload.salientDims !== undefined) {
      try {
        encodeSalientMask(payload.salientDims);
      } catch (err) {
        return -1;
      }
    }

    const optionCount = payload.options.length;
    try { node.addRegister(TOKEN_NAMES.proposalOptionCount(payload.proposalId), 0); } catch (err) { /* ignore duplicate */ }
    for (let i = 0; i < optionCount; i++) {
      try { node.addORSet(TOKEN_NAMES.optionVoteSet(payload.proposalId, i)); } catch (err) { if (!(err instanceof Error) || !err.message.toLowerCase().includes('duplicate_operation')) console.warn('create_proposal resource init warning:', err); }
      try { node.addPNCounter(TOKEN_NAMES.optionVoteCount(payload.proposalId, i)); } catch (err) { if (!(err instanceof Error) || !err.message.toLowerCase().includes('duplicate_operation')) console.warn('create_proposal resource init warning:', err); }
    }
    try { node.addOneShotSet(TOKEN_NAMES.voteTypeSet(payload.proposalId)); } catch (err) { /* ignore duplicate */ }
    try { node.addORSet(TOKEN_NAMES.proposalMirrorSet(payload.proposalId)); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(TOKEN_NAMES.proposalType(payload.proposalId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(TOKEN_NAMES.proposalExpiresAt(payload.proposalId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(TOKEN_NAMES.proposalSalient(payload.proposalId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(TOKEN_NAMES.proposalExecuted(payload.proposalId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(TOKEN_NAMES.proposalPassed(payload.proposalId), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(TOKEN_NAMES.proposalWinner(payload.proposalId), 0); } catch (err) { /* ignore duplicate */ }
    // The C_4 creator pin (slice #6k): the CREATE op's signer is the proposal's
    // creator, stamped as the one-element OR-set the execute handler later
    // pins the credited candidate against (the owner-set idiom — the machine's
    // authorship stamp; the credit targets this member or nobody).
    try { node.addORSet(CONTRIB_NAMES.creator(payload.proposalId)); } catch (err) { /* ignore duplicate */ }

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const expiresAt = typeof payload.expiresAt === 'number' && payload.expiresAt > nowMs ? payload.expiresAt : nowMs + TIMING.defaultExpiryMs;

    state.setRegister(TOKEN_NAMES.proposalType(payload.proposalId), payload.proposalType === 'direct' ? 1 : 2, op.signerId);
    state.setRegister(TOKEN_NAMES.proposalExpiresAt(payload.proposalId), expiresAt, op.signerId);
    state.setRegister(TOKEN_NAMES.proposalOptionCount(payload.proposalId), optionCount, op.signerId);
    const salientMask = payload.salientDims !== undefined ? encodeSalientMask(payload.salientDims) : 0;
    state.setRegister(TOKEN_NAMES.proposalSalient(payload.proposalId), salientMask, op.signerId);
    state.setAdd(CONTRIB_NAMES.creator(payload.proposalId), op.signerId, `create:${op.signerId}`);
    state.setAdd(STATE_NAMES.proposals, payload.proposalId, JSON.stringify(payload));
    return 0;
  };
}

export function makeVoteHandler(
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: VotePayload = JSON.parse(op.payload || '{}');
    const optionCount = state.getRegister(TOKEN_NAMES.proposalOptionCount(payload.proposalId)) || 0;
    if (
      !isNonEmptyString(payload.proposalId) ||
      optionCount <= 0 ||
      !Number.isInteger(payload.choice) ||
      payload.choice < 0 ||
      payload.choice >= optionCount
    ) {
      return -1;
    }

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();

    const proposalTypeReg = TOKEN_NAMES.proposalType(payload.proposalId);
    const expiresAtReg = TOKEN_NAMES.proposalExpiresAt(payload.proposalId);
    const proposalType = state.getRegister(proposalTypeReg) || 1;
    const expiresAt = state.getRegister(expiresAtReg) || 0;

    if (expiresAt > 0 && nowMs > expiresAt) {
      return -1;
    }

    // Direct vote: state machine rejects duplicate votes per user per proposal.
    let voteNumber = 1;
    if (proposalType === 1) {
      const votersSet = TOKEN_NAMES.voteTypeSet(payload.proposalId);
      if (state.setContains(votersSet, op.signerId)) {
        return -1;
      }
      state.setAdd(votersSet, op.signerId, op.signerId);
    }

    // Quadratic vote: allow multiple votes. Each additional vote costs n^2
    // against a salient-derived balance (base + capped alpha-weighted salient
    // tallies), mirrored per proposal. Balances are not globally consumed; the
    // mirror tracks the cumulative cost spent on this proposal.
    if (proposalType === 2) {
      const balance = derivedVoteBalance(
        state.getRegister(TOKEN_NAMES.proposalSalient(payload.proposalId)) || 0,
        // Alpha weights and dimension tallies are stored in per-mille register
        // units — divide before the JS-float balance math. Alpha is sparse and
        // fractional (0, 10]; an unset/zero register keeps the default 1.
        (i) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1,
        (i) => fromRegisterUnits(state.getRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, i)) || 0),
        state.getRegister(CALIBRATIONS.voteBase()) || 3,
        state.getRegister(CALIBRATIONS.voteCap()) || 50
      );
      const mirrorSet = TOKEN_NAMES.proposalMirrorSet(payload.proposalId);
      let used = 0;
      const maxVoteCheck = 100;
      for (let i = 1; i <= maxVoteCheck; i++) {
        const el = TOKEN_NAMES.proposalMirrorElement(payload.proposalId, op.signerId, i);
        if (state.setContains(mirrorSet, el)) {
          used = i;
        } else {
          break;
        }
      }
      voteNumber = used + 1;
      // Cumulative quadratic cost after voteNumber votes: sum_{i=1}^{voteNumber} i^2
      const cumulativeCost = (voteNumber * (voteNumber + 1) * (2 * voteNumber + 1)) / 6;
      if (balance < cumulativeCost) {
        return -1;
      }
      state.setAdd(mirrorSet, TOKEN_NAMES.proposalMirrorElement(payload.proposalId, op.signerId, voteNumber), `${op.signerId}:${voteNumber}`);
    }

    const voteKey = `${op.signerId}:${voteNumber}`;
    state.setAdd(TOKEN_NAMES.optionVoteSet(payload.proposalId, payload.choice), voteKey, op.signerId);
    state.incrementPNCounter(TOKEN_NAMES.optionVoteCount(payload.proposalId, payload.choice), 1, op.signerId);
    return 0;
  };
}

export function makeExecuteHandler(
  node: { addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number; threshold?: number } = {}
) {
  const threshold = config.threshold ?? VOTE_THRESHOLD;
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: ExecutePayload = JSON.parse(op.payload || '{}');
    const optionCount = state.getRegister(TOKEN_NAMES.proposalOptionCount(payload.proposalId)) || 0;
    if (!isNonEmptyString(payload.proposalId) || optionCount <= 0) {
      return -1;
    }

    // The once-guard (slice #6k): an already-executed proposal is rejected, so
    // exactly ONE execute op ever flips the register — and ever credits the
    // C_4 block below (the executed register is the credit's own once-guard).
    if ((state.getRegister(TOKEN_NAMES.proposalExecuted(payload.proposalId)) || 0) === 1) {
      return -1;
    }

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const expiresAt = state.getRegister(TOKEN_NAMES.proposalExpiresAt(payload.proposalId)) || 0;

    let leaderIdx = 0;
    let leaderCount = 0;
    let total = 0;
    for (let i = 0; i < optionCount; i++) {
      const count = state.getPNCounter(TOKEN_NAMES.optionVoteCount(payload.proposalId, i)) || 0;
      total += count;
      if (count > leaderCount) {
        leaderCount = count;
        leaderIdx = i;
      }
    }
    const hasMajority = total > 0 && leaderCount * 2 > total;

    if (expiresAt > 0 && nowMs < expiresAt) {
      // Before expiry, only auto-execute if the leader reached the vote
      // threshold AND already holds a strict majority of votes cast so far.
      if (!(leaderCount >= threshold && hasMajority)) {
        return 0;
      }
    }

    state.setRegister(TOKEN_NAMES.proposalPassed(payload.proposalId), hasMajority ? 1 : 0, op.signerId);
    // Register stores winnerIndex + 1; 0 = no winner (avoids a negative
    // register initial value, which the CRABS WASM wrapper does not guarantee).
    state.setRegister(TOKEN_NAMES.proposalWinner(payload.proposalId), hasMajority ? leaderIdx + 1 : 0, op.signerId);
    state.setRegister(TOKEN_NAMES.proposalExecuted(payload.proposalId), 1, op.signerId);
    state.setAdd(STATE_NAMES.executedProposals, payload.proposalId, op.signerId);

    // The adopted-governance credit (slice #6k, C_4): the proposal's CREATOR's
    // dimension tally at the completed execute op, weight-scaled per the
    // general calibration rule (match = 1; the exec op carries no harm — no
    // harmFactor term; no $RES). The C_11 spine-credit block's exact shape,
    // one handler over: declare-first the register, raw prev, prev +
    // toRegisterUnits(delta) — tagged with the DRIVER's signer (the credited
    // member is the creator, resolved below).
    //
    // The credited candidate: the execute handler cannot enumerate the
    // create-stamped creator OR-set to FIND the name, so it reads the exec
    // payload's `creator` re-carry (the C_19/C_5 pattern), falling back to the
    // op's own signer for a creator-driven execution. Either way the candidate
    // must be IN the machine pin — a forged re-carry credits nobody, it never
    // redirects the credit (and a foreign exec with no re-carry simply misses
    // the credit; the op's standing effects above are independent of it).
    const creatorPin = CONTRIB_NAMES.creator(payload.proposalId);
    const candidate = isNonEmptyString(payload.creator) ? payload.creator : op.signerId;
    if (state.setContains(creatorPin, candidate)) {
      const alphaFor = (i: number) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1;
      const delta = dimensionDeltaFor(4, 1) * alphaFor(4);
      try { node.addRegister(CONTRIB_NAMES.dimensionBalance(candidate, 4), 0); } catch (err) { /* exists */ }
      const prevTally = state.getRegister(CONTRIB_NAMES.dimensionBalance(candidate, 4)) || 0;
      state.setRegister(CONTRIB_NAMES.dimensionBalance(candidate, 4), prevTally + toRegisterUnits(delta), op.signerId);
    }
    return 0;
  };
}

export function makeStartElectionHandler(
  node: { addORSet(name: string): void; addPNCounter(name: string): void; addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: StartElectionPayload = JSON.parse(op.payload || '{}');
    const id = payload.electionId;
    if (
      !isNonEmptyString(id) ||
      !Array.isArray(payload.candidates) ||
      payload.candidates.length === 0 ||
      payload.candidates.length > 50 ||
      !payload.candidates.every(isNonEmptyString) ||
      new Set(payload.candidates).size !== payload.candidates.length
    ) {
      return -1;
    }
    for (const candidate of payload.candidates) {
      if (!state.setContains(STATE_NAMES.members, candidate)) {
        return -1;
      }
    }

    try {
      node.addORSet(ELECTION_NAMES.ballots(id));
    } catch (err) {
      if (err instanceof Error && err.message.toLowerCase().includes('duplicate_operation')) {
        return -1; // election id already in use
      }
      console.warn('start_election resource init warning:', err);
    }
    try { node.addORSet(ELECTION_NAMES.candidates(id)); } catch (err) { console.warn('start_election resource init warning:', err); }
    for (const candidate of payload.candidates) {
      try { node.addPNCounter(ELECTION_NAMES.candVotes(id, candidate)); } catch (err) { console.warn('start_election resource init warning:', err); }
      // Use the candidate name as the ORSet tag so every candidate gets a
      // unique tag within this election (CRABS setAdd with a duplicate tag
      // would only retain one element).
      state.setAdd(ELECTION_NAMES.candidates(id), candidate, candidate);
    }
    try { node.addRegister(ELECTION_NAMES.expires(id), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(ELECTION_NAMES.finalized(id), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(ELECTION_NAMES.isRunoff(id), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(ELECTION_NAMES.seats(id), 0); } catch (err) { /* ignore duplicate */ }

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const expiresAt = typeof payload.expiresAt === 'number' && payload.expiresAt > nowMs
      ? payload.expiresAt
      : nowMs + TIMING.defaultExpiryMs;

    state.setRegister(ELECTION_NAMES.expires(id), expiresAt, op.signerId);
    state.setRegister(ELECTION_NAMES.finalized(id), 0, op.signerId);
    state.setRegister(ELECTION_NAMES.isRunoff(id), 0, op.signerId);
    state.setRegister(ELECTION_NAMES.seats(id), CUSTODIAN_SEATS, op.signerId);
    return 0;
  };
}

export function makeCastBallotHandler(
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: CastBallotPayload = JSON.parse(op.payload || '{}');
    const id = payload.electionId;
    if (!isNonEmptyString(id) || !Array.isArray(payload.picks)) {
      return -1;
    }
    if (payload.picks.length < 1 || payload.picks.length > CUSTODIAN_SEATS) {
      return -1;
    }
    if (!payload.picks.every(isNonEmptyString) || new Set(payload.picks).size !== payload.picks.length) {
      return -1;
    }

    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const expiresAt = state.getRegister(ELECTION_NAMES.expires(id)) || 0;
    if (expiresAt <= 0 || nowMs > expiresAt) {
      return -1;
    }
    if (state.getRegister(ELECTION_NAMES.finalized(id)) === 1) {
      return -1;
    }

    const ballots = ELECTION_NAMES.ballots(id);
    if (state.setContains(ballots, op.signerId)) {
      return -1; // one ballot per voter
    }

    for (const pick of payload.picks) {
      if (!state.setContains(ELECTION_NAMES.candidates(id), pick)) {
        return -1;
      }
    }

    state.setAdd(ballots, op.signerId, op.signerId);
    for (const pick of payload.picks) {
      state.incrementPNCounter(ELECTION_NAMES.candVotes(id, pick), 1, op.signerId);
    }
    return 0;
  };
}

// Shared ranking used by the finalize handler, the server's custodian grant
// flow, and the client's election mirroring so all three compute identical
// results. Ties sort alphabetically. Zero-vote candidates never win.
export function rankCandidates(
  candidates: string[],
  getVotes: (candidate: string) => number,
  seats: number,
  allowRunoff: boolean
): { winners: string[]; runoffCandidates: string[]; runoffSeats: number } {
  if (!Number.isInteger(seats) || seats <= 0) {
    return { winners: [], runoffCandidates: [], runoffSeats: 0 };
  }

  const ranked = candidates
    .map((candidate) => ({ candidate, votes: getVotes(candidate) }))
    .filter((entry) => entry.votes > 0)
    .sort((a, b) => b.votes - a.votes || (a.candidate < b.candidate ? -1 : a.candidate > b.candidate ? 1 : 0));

  if (ranked.length <= seats) {
    return { winners: ranked.map((e) => e.candidate), runoffCandidates: [], runoffSeats: 0 };
  }

  const cutoffVotes = ranked[seats].votes;
  if (ranked[seats - 1].votes !== cutoffVotes) {
    return { winners: ranked.slice(0, seats).map((e) => e.candidate), runoffCandidates: [], runoffSeats: 0 };
  }

  if (!allowRunoff) {
    // Runoff deadlock guard: alphabetical order already applied by the sort.
    return { winners: ranked.slice(0, seats).map((e) => e.candidate), runoffCandidates: [], runoffSeats: 0 };
  }

  const clear = ranked.filter((e) => e.votes > cutoffVotes).map((e) => e.candidate);
  const tied = ranked.filter((e) => e.votes === cutoffVotes).map((e) => e.candidate);
  return { winners: clear, runoffCandidates: tied, runoffSeats: seats - clear.length };
}

// PoC limitation: a spawned runoff stays pending (parent finalized=2) until a
// member calls finalize_election on the runoff after its expiry. The client UI
// always offers this action once the runoff expires.
export function makeFinalizeElectionHandler(
  node: { addORSet(name: string): void; addPNCounter(name: string): void; addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: FinalizeElectionPayload = JSON.parse(op.payload || '{}');
    const id = payload.electionId;
    if (
      !isNonEmptyString(id) ||
      !Array.isArray(payload.candidates) ||
      !payload.candidates.every(isNonEmptyString) ||
      new Set(payload.candidates).size !== payload.candidates.length
    ) {
      return -1;
    }
    const expiresAt = state.getRegister(ELECTION_NAMES.expires(id)) || 0;
    if (expiresAt <= 0) {
      return -1;
    }
    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    if (nowMs < expiresAt) {
      return 0; // not expired yet; no-op
    }
    const finalized = state.getRegister(ELECTION_NAMES.finalized(id));
    if (finalized === 1 || finalized === 2) {
      return 0; // idempotent
    }
    const isRunoff = state.getRegister(ELECTION_NAMES.isRunoff(id)) === 1;
    const seats = state.getRegister(ELECTION_NAMES.seats(id)) || 0;
    if (seats <= 0) {
      return -1;
    }
    for (const candidate of payload.candidates) {
      if (!state.setContains(ELECTION_NAMES.candidates(id), candidate)) {
        return -1;
      }
    }

    const getVotes = (candidate: string) => state.getPNCounter(ELECTION_NAMES.candVotes(id, candidate)) || 0;
    const result = rankCandidates(payload.candidates, getVotes, seats, !isRunoff);

    try { node.addORSet(ELECTION_NAMES.winners(id)); } catch (err) { console.warn('finalize resource init warning:', err); }
    for (const winner of result.winners) {
      state.setAdd(ELECTION_NAMES.winners(id), winner, winner);
    }

    if (result.runoffCandidates.length > 0) {
      const rid = runoffId(id);
      try { node.addORSet(ELECTION_NAMES.ballots(rid)); } catch (err) { console.warn('finalize resource init warning:', err); }
      try { node.addORSet(ELECTION_NAMES.candidates(rid)); } catch (err) { console.warn('finalize resource init warning:', err); }
      try { node.addORSet(ELECTION_NAMES.mirrorSet(rid)); } catch (err) { console.warn('finalize resource init warning:', err); }
      for (const candidate of result.runoffCandidates) {
        try { node.addPNCounter(ELECTION_NAMES.candVotes(rid, candidate)); } catch (err) { console.warn('finalize resource init warning:', err); }
        state.setAdd(ELECTION_NAMES.candidates(rid), candidate, candidate);
      }
      try { node.addRegister(ELECTION_NAMES.expires(rid), 0); } catch (err) { /* ignore duplicate */ }
      try { node.addRegister(ELECTION_NAMES.finalized(rid), 0); } catch (err) { /* ignore duplicate */ }
      try { node.addRegister(ELECTION_NAMES.isRunoff(rid), 0); } catch (err) { /* ignore duplicate */ }
      try { node.addRegister(ELECTION_NAMES.seats(rid), 0); } catch (err) { /* ignore duplicate */ }

      state.setRegister(ELECTION_NAMES.expires(rid), nowMs + TIMING.defaultExpiryMs, op.signerId);
      state.setRegister(ELECTION_NAMES.isRunoff(rid), 1, op.signerId);
      state.setRegister(ELECTION_NAMES.seats(rid), result.runoffSeats, op.signerId);
      state.setRegister(ELECTION_NAMES.finalized(id), 2, op.signerId); // awaiting runoff
      return 0;
    }

    if (isRunoff) {
      const parentId = id.slice(0, -RUNOFF_SUFFIX.length);
      try { node.addORSet(ELECTION_NAMES.winners(parentId)); } catch (err) { console.warn('finalize resource init warning:', err); }
      for (const winner of result.winners) {
        state.setAdd(ELECTION_NAMES.winners(parentId), winner, winner);
      }
      state.setRegister(ELECTION_NAMES.finalized(parentId), 1, op.signerId);
    }
    state.setRegister(ELECTION_NAMES.finalized(id), 1, op.signerId);
    return 0;
  };
}

export function makeCastRunoffVoteHandler(
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: CastRunoffVotePayload = JSON.parse(op.payload || '{}');
    const id = payload.electionId;
    if (!isNonEmptyString(id) || !isNonEmptyString(payload.candidate)) {
      return -1;
    }
    if (state.getRegister(ELECTION_NAMES.isRunoff(id)) !== 1) {
      return -1;
    }
    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const expiresAt = state.getRegister(ELECTION_NAMES.expires(id)) || 0;
    if (expiresAt <= 0 || nowMs > expiresAt) {
      return -1;
    }
    if (state.getRegister(ELECTION_NAMES.finalized(id)) === 1) {
      return -1;
    }
    if (!state.setContains(ELECTION_NAMES.candidates(id), payload.candidate)) {
      return -1;
    }

    // Elections declare no salience → base-only balance; cumulative quadratic
    // cost mechanics (mirror ORSet, n² gating) are unchanged.
    const balance = state.getRegister(CALIBRATIONS.voteBase()) || 3;
    const mirror = ELECTION_NAMES.mirrorSet(id);
    let used = 0;
    const maxVoteCheck = 100;
    for (let i = 1; i <= maxVoteCheck; i++) {
      const element = ELECTION_NAMES.mirrorElement(id, op.signerId, i);
      if (state.setContains(mirror, element)) {
        used = i;
      } else {
        break;
      }
    }
    const nextVote = used + 1;
    const cumulativeCost = (nextVote * (nextVote + 1) * (2 * nextVote + 1)) / 6;
    if (balance < cumulativeCost) {
      return -1;
    }
    state.setAdd(mirror, ELECTION_NAMES.mirrorElement(id, op.signerId, nextVote), `${op.signerId}:${nextVote}`);
    state.incrementPNCounter(ELECTION_NAMES.candVotes(id, payload.candidate), 1, op.signerId);
    return 0;
  };
}

export function makeRemoveMemberHandler() {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: RemoveMemberPayload = JSON.parse(op.payload || '{}');
    if (!isNonEmptyString(payload.username)) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.members, payload.username)) {
      return -1;
    }
    state.setRemove(STATE_NAMES.members, payload.username);
    state.setRegister(RES_NAMES.balance(payload.username), 0, 'system');
    return 0;
  };
}

// Custodian op 'set_rct_alpha': update sparse per-dimension alpha weights
// (dimension index -> alpha in (0, 10]). Bumps the alpha-version register
// (previous + 1) and appends an explanation record to the round-agnostic
// alpha explanation ORSet, so a weight change is always explainable and
// reproducible from the log.
export function makeSetRctAlphaHandler(
  node: { addRegister(name: string, initial?: number): void; addORSet(name: string): void }
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: SetRctAlphaPayload = JSON.parse(op.payload || '{}');
    if (
      payload.weights === null || typeof payload.weights !== 'object' || Array.isArray(payload.weights)
    ) {
      return -1;
    }
    const entries = Object.entries(payload.weights as Record<string, unknown>);
    if (
      entries.length === 0 ||
      !isNonEmptyString(payload.version) ||
      payload.version.length > 64
    ) {
      return -1;
    }
    for (const [key, value] of entries) {
      const dim = Number(key);
      // Canonical integer string keys only: '01', '1.5', '-1', '22' all fail.
      // Values are finite alphas in (0, 10].
      const ok =
        Number.isInteger(dim) && dim >= 0 && dim < DIMENSION_COUNT &&
        String(dim) === key &&
        typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 10;
      if (!ok) {
        return -1;
      }
    }

    // Declare before write (real wasm: setRegister on an undeclared resource
    // throws resource_not_found). Declaring before reading the current alpha
    // version keeps the read well-defined on fresh replicas too.
    try { node.addRegister(CALIBRATIONS.alphaVersion(), 0); } catch (err) { /* ignore duplicate */ }
    for (const [key] of entries) {
      try { node.addRegister(CALIBRATIONS.alpha(Number(key)), 0); } catch (err) { /* ignore duplicate */ }
    }
    const newAlphaVersion = (state.getRegister(CALIBRATIONS.alphaVersion()) || 0) + 1;
    state.setRegister(CALIBRATIONS.alphaVersion(), newAlphaVersion, op.signerId);
    // Alphas are stored as per-mille register units (a real CRABS register
    // cannot hold 0.5); readers divide by REG_SCALE. The explanation record
    // keeps the payload's LOGICAL weights so receipts stay human-readable.
    for (const [key, value] of entries) {
      state.setRegister(CALIBRATIONS.alpha(Number(key)), toRegisterUnits(value as number), op.signerId);
    }

    // Explanation record (invariant: every decision emits an explanation
    // record). Element is the JSON record; the tag is deterministic and unique
    // per alpha version (CRABS OR-Sets dedupe by tag). The set is declared at
    // node init by the wiring task; the handler declares it defensively too.
    const explanation = {
      alphaVersion: newAlphaVersion,
      version: payload.version,
      weights: payload.weights,
    };
    try { node.addORSet(CALIBRATIONS.explanations()); } catch (err) { /* ignore duplicate / node-init declared */ }
    state.setAdd(CALIBRATIONS.explanations(), JSON.stringify(explanation), `alpha:${newAlphaVersion}`);
    return 0;
  };
}

// Custodian op 'set_calibration_version': register the active Justice
// calibration version. The payload version must be a known CALIBRATIONS
// entry ('v1' in phase 2); the register stores its numeric index.
export function makeSetCalibrationVersionHandler(
  node: { addRegister(name: string, initial?: number): void }
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: SetCalibrationVersionPayload = JSON.parse(op.payload || '{}');
    const mapped = CALIBRATION_VERSION_NUMBERS.get(payload.version ?? '');
    if (mapped === undefined) {
      return -1; // unknown calibration version
    }
    // Declare before write (real wasm: setRegister on an undeclared resource
    // throws resource_not_found) — also on the first-ever registration.
    try { node.addRegister(CALIBRATIONS.calibrationVersion(), 0); } catch (err) { /* ignore duplicate */ }
    state.setRegister(CALIBRATIONS.calibrationVersion(), mapped, op.signerId);
    return 0;
  };
}

// Custodian op 'set_health_band' (slice #6p, C_14): update the resource
// pool's healthy band. The custodian gate lives in the POLICIES line
// ('role:custodian' — the wasm refuses a member's op before the handler,
// the same way set_rct_alpha/remove_member gate). Validation: integers with
// 0 ≤ min ≤ max (and 0 ≤ max). THE UNIT: the band registers store the
// LOGICAL integers RAW (the crisis-severity unit — reading 3 means 3), and
// the readers convert the POOL side against them (the units-bridge comment
// in complete_round). A min of 0 is accepted but reads as the [1,5] default
// (the unset/0 read ambiguity complete_round documents). The set bumps a
// bandVersion register and appends the band explanation record (the
// every-decision invariant — set_rct_alpha's pattern; unique tag per
// version, since CRABS dedupes setAdd by tag).
export function makeSetHealthBandHandler(
  node: { addRegister(name: string, initial?: number): void; addORSet(name: string): void }
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: SetHealthBandPayload = JSON.parse(op.payload || '{}');
    const min = payload.min;
    const max = payload.max;
    if (
      !Number.isInteger(min) || !Number.isInteger(max) ||
      min < 0 || max < 0 || min > max
    ) {
      return -1;
    }
    // Declare before write (real wasm: setRegister on an undeclared resource
    // throws resource_not_found; re-declare is a safe duplicate_operation).
    try { node.addRegister(CALIBRATIONS.healthBandVersion(), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(CALIBRATIONS.healthMin(), 0); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(CALIBRATIONS.healthMax(), 0); } catch (err) { /* ignore duplicate */ }
    const newBandVersion = (state.getRegister(CALIBRATIONS.healthBandVersion()) || 0) + 1;
    state.setRegister(CALIBRATIONS.healthBandVersion(), newBandVersion, op.signerId);
    state.setRegister(CALIBRATIONS.healthMin(), min, op.signerId);
    state.setRegister(CALIBRATIONS.healthMax(), max, op.signerId);
    // Explanation record (invariant: every decision emits an explanation
    // record). Element is the JSON record; the tag is deterministic and
    // unique per band version (CRABS OR-Sets dedupe by tag — the
    // `alpha:${version}` pattern).
    const explanation = {
      min,
      max,
      bandVersion: newBandVersion,
    };
    try { node.addORSet(CALIBRATIONS.explanations()); } catch (err) { /* ignore duplicate / node-init declared */ }
    state.setAdd(CALIBRATIONS.explanations(), JSON.stringify(explanation), `band:${newBandVersion}`);
    return 0;
  };
}

// Round-spine op 'audit_round' (C_10): a member audits the current round
// against the current Justice calibration. A fair audit opens the reckon
// step; an unfair audit records the round's debt and completes it with NO
// aggregation (the next round begins — retry semantics).
export function makeAuditRoundHandler(
  node: { addORSet(name: string): void; addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: AuditRoundPayload = JSON.parse(op.payload || '{}');
    if (
      typeof payload.fair !== 'boolean' ||
      !isNonEmptyString(payload.note) ||
      !isNonEmptyString(payload.calibrationVersion)
    ) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.members, op.signerId)) {
      return -1;
    }
    const round = state.getRegister(ROUND_NAMES.current()) || 1;
    // Undeclared stage register reads as 0 (STAGE_OPEN) — on the real wasm
    // Node getRegister('undeclared') returns 0, so a fresh round audits.
    if ((state.getRegister(ROUND_NAMES.stage(round)) ?? 0) !== STAGE_OPEN) {
      return -1;
    }
    // Justice calibration: the audit must cite the currently registered
    // calibration version ('v1' maps to 1; unset register falls back to 'v1').
    const registered = state.getRegister(CALIBRATIONS.calibrationVersion()) || 1;
    if (CALIBRATION_VERSION_NUMBERS.get(payload.calibrationVersion) !== registered) {
      return -1;
    }

    // Declare before write (real wasm: setRegister/setAdd on an undeclared
    // resource throws resource_not_found). Re-declare throws
    // duplicate_operation WITHOUT resetting, so lazy try-declare is safe.
    try { node.addORSet(ROUND_NAMES.explanations(round)); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(ROUND_NAMES.stage(round), 0); } catch (err) { /* ignore duplicate */ }
    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const record = {
      stepId: 'audit',
      fair: payload.fair,
      note: payload.note,
      calibrationVersion: payload.calibrationVersion,
      at: nowMs,
    };
    state.setAdd(ROUND_NAMES.explanations(round), JSON.stringify(record), `audit:${op.signerId}`);
    if (payload.fair) {
      state.setRegister(ROUND_NAMES.stage(round), STAGE_AUDITED, op.signerId);
    } else {
      // Debt path: record stands as the round's debt; round completes with
      // NO aggregation and the next round begins.
      state.setRegister(ROUND_NAMES.stage(round), STAGE_PUBLISHED, op.signerId);
      state.setRegister(ROUND_NAMES.current(), round + 1, op.signerId);
    }

    // The fairness-audit credit (slice #6i, C_11): the driving member's
    // dimension tally, weight-scaled per the general calibration rule
    // (match = 1; the audit op carries no harm — no harmFactor term). The
    // C_20 spine-credit block's exact shape, one handler over: declare-first
    // the register, raw prev, prev + toRegisterUnits(delta) with the signer
    // tag.
    const alphaFor = (i: number) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1;
    const delta = dimensionDeltaFor(11, 1) * alphaFor(11);
    try { node.addRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 11), 0); } catch (err) { /* exists */ }
    const prevTally = state.getRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 11)) || 0;
    state.setRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 11), prevTally + toRegisterUnits(delta), op.signerId);

    // The fair-cycle credit (slice #6o, C_10): the wheel turns ONLY on the
    // fair close (the block above's exact idiom, one handler over, gated on
    // the same payload.fair the stage write consumed). An unfair close
    // records the round's debt and retries — the retry is the designed
    // recovery, so it earns NOTHING on the wheel.
    if (payload.fair) {
      const wheelDelta = dimensionDeltaFor(10, 1) * alphaFor(10);
      try { node.addRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 10), 0); } catch (err) { /* exists */ }
      const prevWheelTally = state.getRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 10)) || 0;
      state.setRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 10), prevWheelTally + toRegisterUnits(wheelDelta), op.signerId);
    }
    return 0;
  };
}

// Round-spine op 'reckon_round' (C_20): a member confirms the round's
// records are settled, closing the audited round for aggregation. Gated on
// a current Justice calibration existing in CRABS.
export function makeReckonRoundHandler(
  node: { addORSet(name: string): void; addRegister(name: string, initial?: number): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: ReckonRoundPayload = JSON.parse(op.payload || '{}');
    if (!isNonEmptyString(payload.note)) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.members, op.signerId)) {
      return -1;
    }
    const round = state.getRegister(ROUND_NAMES.current()) || 1;
    // ?? 0 mirrors real-wasm undeclared-register reads; 0 can never equal
    // STAGE_AUDITED, so a fresh round correctly rejects reckoning.
    if ((state.getRegister(ROUND_NAMES.stage(round)) ?? 0) !== STAGE_AUDITED) {
      return -1;
    }
    // Justice gate: a current calibration must exist in CRABS.
    if ((state.getRegister(CALIBRATIONS.calibrationVersion()) || 0) < 1) {
      return -1;
    }

    // Declare before write (real wasm throws resource_not_found on
    // undeclared writes; re-declare is a safe duplicate_operation).
    try { node.addORSet(ROUND_NAMES.explanations(round)); } catch (err) { /* ignore duplicate */ }
    try { node.addRegister(ROUND_NAMES.stage(round), 0); } catch (err) { /* ignore duplicate */ }
    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    const record = { stepId: 'reckon', note: payload.note, at: nowMs };
    state.setAdd(ROUND_NAMES.explanations(round), JSON.stringify(record), `reckon:${op.signerId}`);
    state.setRegister(ROUND_NAMES.stage(round), STAGE_RECKONED, op.signerId);

    // The designed spine credit (slice #6c): the driving member's dimension
    // tally, weight-scaled (the general calibration rule; match = 1, no harm
    // on spine ops).
    const alphaFor = (i: number) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1;
    const delta = dimensionDeltaFor(20, 1) * alphaFor(20);
    try { node.addRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 20), 0); } catch (err) { /* exists */ }
    const prevTally = state.getRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 20)) || 0;
    state.setRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 20), prevTally + toRegisterUnits(delta), op.signerId);
    return 0;
  };
}

// Round-spine op 'complete_round' (C_21): publish the round's aggregated RCT
// and advance to the next round. The payload carries the round's settled+accepted
// contributions (client-collected); every entry is validated BEFORE any write —
// aggregate-or-nothing, so a single bad entry cannot burn a partial publication.
export function makeCompleteRoundHandler(
  node: { addRegister(name: string, initial?: number): void; addORSet(name: string): void },
  config: { getTimeMs?: () => number } = {}
) {
  return (state: HandlerState, op: HandlerOperation): number => {
    const payload: CompleteRoundPayload = JSON.parse(op.payload || '{}');
    if (
      !Array.isArray(payload.entries) ||
      payload.entries.length === 0 ||
      payload.entries.length > AGGREGATE_ENTRY_LIMIT
    ) {
      return -1;
    }
    if (!state.setContains(STATE_NAMES.members, op.signerId)) {
      return -1;
    }
    const round = state.getRegister(ROUND_NAMES.current()) || 1;
    if (state.getRegister(ROUND_NAMES.stage(round)) !== STAGE_RECKONED) {
      return -1;
    }
    for (const entry of payload.entries) {
      if (!isValidRoundEntry(entry)) {
        return -1;
      }
      // Owed-fields pin: a 19-dim entry never defaults its owed field
      // silently — recognition's credited member is REQUIRED in the published
      // aggregate, so a 19-entry without a recipient kills the whole publish
      // op (aggregate-or-nothing, per-ENTRY: the entries list carries dims).
      // Non-19 self-claims keep the legacy recipientless shape.
      if (entry.dims['19'] !== undefined && entry.recipient === undefined) {
        return -1;
      }
    }
    const seen = new Set<string>();
    for (const entry of payload.entries) {
      if (seen.has(entry.contributionId)) {
        return -1;
      }
      seen.add(entry.contributionId);
      if (!state.setContains(STATE_NAMES.contributions, entry.contributionId)) {
        return -1;
      }
      // Round-stamp validation: entries belong to the round being completed.
      if ((state.getRegister(CONTRIB_NAMES.contributionRound(entry.contributionId)) || 0) !== round) {
        return -1;
      }
      // Aggregation input = settled, accepted contributions only.
      if (state.getRegister(CONTRIB_NAMES.status(entry.contributionId)) !== 1) {
        return -1;
      }
      // RCT attribution cross-check (the recipient of the work): an entry
      // CARRYING a recipient must name a member the claim's own submit-stamped
      // recognized set contains — the stamps are the authority, so a forged
      // recipient kills the whole publish op (aggregate-or-nothing, no partial
      // state). Declare-first per idiom. Entries WITHOUT recipient (self-
      // claims) never reach the check — an undeclared set on a self-claim
      // rejects nothing.
      if (entry.recipient !== undefined) {
        try { node.addORSet(CONTRIB_NAMES.recognized(entry.contributionId)); } catch (err) { /* exists */ }
        if (!state.setContains(CONTRIB_NAMES.recognized(entry.contributionId), entry.recipient)) {
          return -1;
        }
      }
    }

    // Alpha weights are stored in per-mille register units — divide before
    // the aggregation math. Unset/zero register keeps the default weight 1.
    const alphaFor = (i: number) => fromRegisterUnits(state.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1;
    // Harm mirror: each entry's verified verdict scales its dims BEFORE
    // aggregation (reduced = 0.5, voided = 0 — a voided entry contributes
    // nothing per-attributed-member but still counts toward the record's
    // entryCount), so the published RCT matches the adjusted tallies the
    // verify handler wrote. roundRctTotals keys each entry's credit off
    // entry.recipient ?? entry.submitter, so the factor must be applied
    // per ENTRY here — not after the sum. Entry harm was already gated by
    // isValidRoundEntry above.
    const harmAdjusted = payload.entries.map((entry) => {
      const factor = harmFactorFor(entry.harm ?? 'none');
      const dims: Record<string, number> = {};
      for (const [k, v] of Object.entries(entry.dims)) dims[k] = v * factor;
      // The recipient rides through to the aggregation — roundRctTotals keys
      // the credit off entry.recipient ?? entry.submitter (the attribution
      // rule; see round.ts).
      return {
        contributionId: entry.contributionId,
        submitter: entry.submitter,
        dims,
        ...(entry.recipient !== undefined ? { recipient: entry.recipient } : {}),
      };
    });
    const totals = roundRctTotals(harmAdjusted, alphaFor);
    for (const [target, amount] of totals) {
      try { node.addRegister(RCT_NAMES.balance(target), 0); } catch (err) { /* exists */ }
      // Published RCT is CUMULATIVE through this round (tallies are cumulative;
      // alpha changes are forward-looking — see design doc). RCT totals are
      // stored in per-mille register units: the logical total is rounded once
      // and added to the scaled total (no read-scale-write cycle, so no
      // rounding drift across rounds). The publish record keeps the logical
      // totals for human-readable receipts.
      const prev = state.getRegister(RCT_NAMES.balance(target)) || 0;
      state.setRegister(RCT_NAMES.balance(target), prev + toRegisterUnits(amount), op.signerId);
    }

    // --- THE RESOURCE SYSTEM'S HOLDING BRANCH (slice #6p, C_14 Temperance) ---
    // The pool's health at publish gates the round's holding credit and ticks
    // the stall gateway. THE UNITS BRIDGE (the chosen idiom, pinned in the
    // c13-c14 suite): the POOL register accumulates per-mille units (the
    // release writes toRegisterUnits(match) — one rounding, no
    // read-scale-write), while the BAND registers store the custodian's
    // LOGICAL integers RAW (the crisis-severity unit — set_health_band stamps
    // 3 as 3, never 3000). The comparison therefore converts the POOL side
    // once with fromRegisterUnits and compares against the band's raw
    // integers; the band side is never scaled.
    const poolLevel = fromRegisterUnits(state.getRegister(CONTRIB_NAMES.resourcePool()) || 0);
    // The band defaults (the healthy [1,5]) ride the same || idiom the alpha
    // reads use — an unset register reads 0 on every replica. (Known edge,
    // accepted by design: getRegister cannot distinguish unset from
    // declared-0, so a custodian-set min of 0 reads as the default 1 in this
    // comparison — set_health_band still accepts min 0 per its validation.)
    const healthMin = state.getRegister(CALIBRATIONS.healthMin()) || 1;
    const healthMax = state.getRegister(CALIBRATIONS.healthMax()) || 5;
    const inBand = poolLevel >= healthMin && poolLevel <= healthMax;
    // The holding credit (in-band only): every dims-13 ENTRY of the round's
    // aggregation payload pays its attribution member the C_14 holding tally
    // — match × alphaFor(14), riding the harm-ADJUSTED dims exactly like the
    // RCT aggregation above (a voided closure contributes nothing, so
    // match 0 skips and the tally register is never even created). The
    // attribution follows the standing rule (entry.recipient ?? submitter —
    // a closure is a self-claim, so this is the submitter). The credit is
    // EXTRA beside the entry's standard RCT aggregation (its own dim
    // register) — the double-credit trace in the c13-c14 suite pins both.
    if (inBand) {
      for (const entry of harmAdjusted) {
        const match = entry.dims['13'] ?? 0;
        if (match <= 0) {
          continue;
        }
        const delta = match * alphaFor(14);
        const tallyReg = CONTRIB_NAMES.dimensionBalance(entry.recipient ?? entry.submitter, 14);
        try { node.addRegister(tallyReg, 0); } catch (err) { /* exists */ }
        state.setRegister(tallyReg, (state.getRegister(tallyReg) || 0) + toRegisterUnits(delta), op.signerId);
      }
    }
    // THE STALL GATEWAY: out-of-band publishes tick (prev + 1); in-band
    // publishes reset to 0 (the alarm answered). A stall ≥ 2 writes the
    // round's OWN explanation record — the visible alarm the design leaves
    // to the humans to answer (the band is custodian-set).
    const stallReg = CONTRIB_NAMES.healthStall();
    try { node.addRegister(stallReg, 0); } catch (err) { /* exists */ }
    const prevStall = state.getRegister(stallReg) || 0;
    const stall = inBand ? 0 : prevStall + 1;
    state.setRegister(stallReg, stall, op.signerId);

    try { node.addORSet(ROUND_NAMES.explanations(round)); } catch (err) { /* wired at init; lazy here */ }
    const nowMs = config.getTimeMs ? config.getTimeMs() : Date.now();
    if (!inBand && stall >= 2) {
      const stallRecord = {
        stepId: 'stall',
        round,
        pool: poolLevel,
        band: { min: healthMin, max: healthMax },
        stall,
        at: nowMs,
      };
      // Unique tag per round × stall level (CRABS dedupes setAdd by tag — a
      // bare stall tag would collapse the next alarm's record).
      state.setAdd(ROUND_NAMES.explanations(round), JSON.stringify(stallRecord), `stall:${round}:${stall}`);
    }
    const record = {
      stepId: 'complete',
      round,
      entryCount: payload.entries.length,
      totals: Object.fromEntries(totals),
      // The resource receipt (slice #6p): the publish's pool/band/stall facts
      // ride the standing record (canonical, the mirror-and-devtools read).
      pool: poolLevel,
      healthBand: { min: healthMin, max: healthMax },
      inBand,
      stall,
      alphaVersion: state.getRegister(CALIBRATIONS.alphaVersion()) || 1,
      calibrationVersion: state.getRegister(CALIBRATIONS.calibrationVersion()) || 1,
      at: nowMs,
    };
    state.setAdd(ROUND_NAMES.explanations(round), JSON.stringify(record), `complete:${op.signerId}`);
    state.setRegister(ROUND_NAMES.stage(round), STAGE_PUBLISHED, op.signerId);
    state.setRegister(ROUND_NAMES.current(), round + 1, op.signerId);

    // The designed spine credit (slice #6c): the driving member's dimension
    // tally, weight-scaled (the general calibration rule; match = 1, no harm
    // on spine ops) — the handler's standing alphaFor (declared above) supplies
    // the weight.
    const delta = dimensionDeltaFor(21, 1) * alphaFor(21);
    try { node.addRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 21), 0); } catch (err) { /* exists */ }
    const prevTally = state.getRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 21)) || 0;
    state.setRegister(CONTRIB_NAMES.dimensionBalance(op.signerId, 21), prevTally + toRegisterUnits(delta), op.signerId);
    return 0;
  };
}
