import { EvidenceRef, HarmVerdict } from './contribution';
import { RoundEntry } from './round';

export const DAO_NAME = 'resonant-dao-example';

export interface PublicUser {
  username: string;
  publicKeyHex: string;
  registeredAt: number;
  keyVersion: number;
}

export interface EncryptedSnapshot {
  username: string;
  iv: string; // base64
  ciphertext: string; // base64
  updatedAt: number;
}

// Serialized CRABS operation stored in the server log and broadcast to peers.
export interface StoredOperation {
  index: number;
  bytes: string; // base64
}

export type ProposalType = 'direct' | 'quadratic';

export interface ProposalPayload {
  proposalId: string;
  title: string;
  description: string;
  proposalType: ProposalType;
  options: string[]; // 2-10 non-empty, unique options; binary = ['Yes','No']
  expiresAt: number; // epoch ms
  salientDims?: number[]; // question-declared salient dimensions (0..21, unique); absent = base-only
}

export interface VotePayload {
  proposalId: string;
  choice: number; // index into options (0-based)
}

export interface ExecutePayload {
  proposalId: string;
  // The adopted-governance credit (slice #6k, C_4): the creator's name,
  // re-carried by the client from its proposalCreators mirror when a THIRD
  // party fires the execute op (the C_19/C_5 pattern — the handler cannot
  // enumerate the create-stamped creator OR-set to FIND the name, so it rides
  // the payload and the handler pins it against CONTRIB_NAMES.creator, a
  // forged re-carry crediting nobody). ABSENT (or for a creator-signed exec)
  // the credit's candidate is the op's own signer. The field never affects
  // the exec op's standing effects — a wrong name merely names no credit.
  creator?: string;
}

export interface AddMemberPayload {
  username: string;
  publicKeyHex: string;
}

export interface StartElectionPayload {
  electionId: string;
  candidates: string[];
  expiresAt: number; // epoch ms
}

export interface CastBallotPayload {
  electionId: string;
  picks: string[]; // 1-5 member usernames
}

export interface FinalizeElectionPayload {
  electionId: string;
  candidates: string[];
}

export interface CastRunoffVotePayload {
  electionId: string;
  candidate: string;
}

export interface RemoveMemberPayload {
  username: string;
}

// Orientation (slice #6d, C_17): the GUIDE declares an ORIENTEE. The
// declare_orientation op's payload — guide-signed (op.signerId is the guide).
export interface DeclareOrientationPayload {
  orientee: string;
}

// Mentoring (slice #6l, C_3): the MENTOR declares a MENTEE — the nurture
// relation's visible event. The declare_mentoring op's payload —
// mentor-signed (op.signerId is the mentor).
export interface DeclareMentoringPayload {
  mentee: string;
}

export interface SyncRolesPayload {
  custodians: string[];
  roleVersions: Record<string, number>; // total custodian-role mutations per user
}

export interface ContributionPayload {
  contributionId: string;
  dims: Record<string, number>; // sparse P(a): dimension index -> match weight (0,1]
  summary: string;
  evidenceRef: EvidenceRef;
  schemaVersion: string;
  // Targeted verification (slice #4c): the submitter names exactly
  // schema-requirement.count verifiers. ABSENT (or the field missing) keeps
  // legacy untargeted behavior — any non-submitter member may verify.
  verifiers?: string[];
  // Recognition ties (slice #6a, C_19): set ONLY on C_19 claims.
  recognized?: string; // the member whose work is recognized (≠ the submitter)
  recordId?: string;   // the tied contribution (machine-checked accepted)
  // Teaching tie (slice #6e, C_5): set ONLY on C_5 claims. The TAUGHT member
  // (≠ the filer, a member) — the tied record must be authored by them (the
  // machine's owner set pins the author; the verify gate cross-checks it).
  taught?: string;
  // The ADOPTED-DECISION tie (slice #6h, C_9): set ONLY on C_9 claims, and
  // OPTIONAL there — the proposal the finding steered. When present the
  // submit gate requires the proposal to be a REAL one (STATE_NAMES.proposals)
  // AND already EXECUTED (the executed register the execute handler stamps);
  // the claim stamps it into CONTRIB_NAMES.adoptedTie, the pin the verify
  // gate later checks the re-carry against. A no-tie claim walks the deep-work
  // path only (no bonus).
  proposalId?: string;
  // The CRISES tie (slice #6j, C_16): set ONLY on the C_16 RESPONSE claims —
  // the tied crisis id (CONTRIB_NAMES.crisisTie in the handlers' docs). The
  // payload's two shapes distinguish on this field's presence: present →
  // the response (the tied crisis must EXIST and carry its machine-stamped
  // severity register — a VERIFIED-SIZED detection); absent → the detection
  // (a plain claim, submittable by any member, credited to no one).
  crisisId?: string;
  // The dispute resolution ties (slice #6n, C_8): set ONLY on C_8 claims —
  // the two DISPUTANTS the resolver names (members, ≠ each other, ≠ the
  // resolver). The submit stamps BOTH into the resolution parties set (the
  // verify belt) and the shared claimParties set (the accept op's pin); the
  // severity rides the VERIFY payload, never this one.
  partyA?: string;
  partyB?: string;
  // The joint-build tie (slice #6n, C_6): set ONLY on C_6 claims — the
  // CO-BUILDER (≠ the filer, a member). The submit stamps BOTH builders into
  // the shared jointWith set (the verify/settle re-carry pins) and the
  // co-author alone into the shared claimParties set (the accept op's pin).
  jointWith?: string;
  // The preserved learning (slice #6p, C_13): REQUIRED on C_13 claims at
  // submit — what was learned/preserved by ending (non-empty; whitespace-only
  // is machine-rejected: "staged endings earn no credit"). The submit handler
  // stamps it into the claim's learning OR-set (the permanent record). Absent
  // on every other claim — the gate keys on the dims-13 branch.
  learning?: string;
}

// Acceptance (slice #6n, C_8/C_6): the ONE generic multi-party op. Any
// registered PARTY signs their acceptance of a pending claim — the gates (the
// party pin, the once-per-signer bar, the not-terminal check) live in the
// handler; the payload carries the claim id and an OWNER-PINNED re-carry of
// the filer's name for the feed row (a forged re-carry is -1 — the machine's
// owner set is the referee).
export interface AcceptClaimPayload {
  claimId: string;
  submitter?: string; // the filer, re-carried for the feed row; pinned against the claim's owner set
}

// Recognition claims (slice #6a, C_19): a ContributionPayload whose
// recognition ties are REQUIRED. The schema carries the same base fields —
// the submit/verify handlers validate the tie fields whenever the dims carry
// dimension 19; this type narrows them for claim builders and mirrors.
export interface RecognitionPayload extends ContributionPayload {
  recognized: string;
  recordId: string;
}

export interface VerifyContributionPayload {
  contributionId: string;
  submitter: string;
  stepId: string;
  dims: Record<string, number>;
  pass: boolean;
  reason: string;
  // Schema version the contribution was submitted under; the verify handler
  // defaults to SCHEMA_VERSION ('v2') when omitted, so legacy v1 records
  // verify under v1 rules only when the payload states 'v1' explicitly.
  schemaVersion?: string;
  // Client-attested usernames of verifiers on earlier completions of this
  // step (same PoC trust class as dims/submitter). The handler refuses the
  // signer when they appear in this list — the deterministic all-parties
  // distinct-actor rule CRABS cannot express handler-side on its own.
  priorVerifiers?: string[];
  harm?: HarmVerdict;      // this check's harm verdict (absent = none)
  priorHarm?: HarmVerdict; // client-attested verdict of the earlier check in this step (all-parties flows)
  // Recognition ties (slice #6a, C_19): re-carried on the verify payload for
  // C_19 claims — the machine cannot enumerate the claim's tie OR-sets to find
  // the record id, so the gate reads the recordId (the tied record must hold
  // the machine's accepted status) and the tally credit targets recognized.
  // The re-carry itself is pinned against the claim's submit-stamped tie sets
  // (handlers.ts's gate setContains) — a mismatched payload is a forged tie.
  // Absent on every other dimension.
  recognized?: string; // the member whose work the claim recognizes
  recordId?: string;   // the claim's tied contribution
  // Teaching tie (slice #6e, C_5): re-carried on the verify payload — the C_19
  // pattern (the machine cannot enumerate the claim's tie OR-sets, so the
  // recordId + taught names ride the payload), pinned against the claim's
  // submit-stamped taught/recordTie sets AND the tied record's owner set (the
  // gate requires the taught name in it). Absent on every other dimension.
  taught?: string; // the member whose competence the claim demonstrates
  // Orientation (slice #6d, C_17): the submitter's guide, re-carried on the
  // verify payload — the machine cannot enumerate the registry OR-set to FIND
  // the guide, so the name rides the payload and the handler cross-checks it
  // against the declare-stamped registry (a mismatched name is a forged
  // guide: -1). Absent on every other verify — the hook is absent with it.
  orientedBy?: string; // the submitter's orientation guide (from the registry stamp)
  // The crisis tie (slice #6j, C_16): re-carried on the verify payload for
  // the C_16 RESPONSE claims only — the C_19/C_5 pattern (the machine cannot
  // enumerate the claim's tie OR-set, so the crisis id rides the payload),
  // pinned against the claim's submit-stamped crisisTie set (a mismatched or
  // forged id is -1). Its PRESENCE drives the C_16 gate's two-shape dispatch:
  // carried → the response's pin; absent → the detection's severity
  // requirement. Absent on every other dimension.
  crisisId?: string; // the tied (verified-sized) crisis
  // The adopted-decision tie (slice #6h, C_9): re-carried on the verify
  // payload — the C_19/C_5 pattern (the machine cannot enumerate the claim's
  // tie OR-sets, so the proposal id rides the payload), pinned against the
  // claim's submit-stamped adoptedTie set (a mismatched or forged id is -1).
  // Absent on every other dimension, and absent on the NO-TIE discovery
  // claims (the bonus is the tie's, not the walk's).
  proposalId?: string; // the claim's adopted (EXECUTED) proposal
  // The crisis SEVERITY (slice #6j, C_16): re-carried on the verify payload
  // for the C_16 DETECTION claims only — the reviewer's 1..5 sizing of the
  // crisis, stamped RAW into the crisis severity register at the final
  // completing pass. A pass WITHOUT it is -1 (the reviewer must size the
  // crisis); a RESPONSE carry of this field is pointless (the credit reads
  // the CRISIS's register, never the payload's) and an invalid value is
  // rejected outright, never defaulted silently.
  severity?: number; // the reviewer's sizing: an integer 1..5 (raw register unit)
  // The joint-build re-carry (slice #6n, C_6): re-carried on the verify
  // payload for C_6 claims only — the C_19/C_5 pattern (the machine cannot
  // enumerate the claim's tie OR-set, so the co-builder's name rides the
  // payload), pinned against the claim's submit-stamped jointWith set (a
  // forged or absent name is -1). Absent on every other dimension.
  jointWith?: string; // the claim's co-builder
}

export interface SettleContributionPayload {
  contributionId: string;
  submitter: string;
  reason: string;
  verifiers?: string[]; // client-attested verifiers whose checks this settlement upholds (same PoC trust class as dims/submitter)
  // The record's schema re-carry (slice #6g, C_7): multi-step schemas place
  // the settle step at a DIFFERENT index than the phase-1 register pin of 2,
  // so the handler locates it in the schema resolved from these fields (the
  // verify payload's establish pattern). ABSENT = legacy positional check.
  dims?: Record<string, number>;
  schemaVersion?: string;
  // The nurture-share re-carry (slice #6l, C_3): the mentee's declared
  // MENTOR, re-carried by the client from the mentoring registry — the
  // machine cannot enumerate the per-mentor `mentoring:` OR-sets to FIND the
  // name (the C_19/creator re-carry pattern). The re-carry is NOT trusted:
  // the handler pins it against the declare-stamped registry set (a forged
  // name credits nobody; the op's standing effects are independent of it).
  // Absent (or a non-mentor name) → no share.
  mentor?: string;
  // The joint-build re-carry (slice #6n, C_6): the CO-BUILDER, re-carried by
  // the client from the claim's mirror — the machine cannot enumerate the
  // jointWith OR-set to FIND the name (the mentor re-carry pattern). The
  // re-carry is NOT trusted: the C_6 settle credit pins it against the
  // submit-stamped jointWith set (a forged name credits nobody).
  jointWith?: string;
  // The verified verdict's re-carry (slice #6n, C_6): the verify step's
  // strongest harm verdict, client-attested from the mirror (the same PoC
  // trust class as the settle payload's verifiers list) — the C_6 half-split
  // scales by it (a 'reduced' verdict halves each share; 'voided' zeroes
  // them). Invalid values are rejected outright, never defaulted silently.
  harm?: HarmVerdict;
}

export interface AppealVerdictPayload {
  contributionId: string;
  submitter: string; // must equal op.signerId (submitter-only)
  reason: string;
  // The record's schema re-carry (slice #6g, C_7): the rewind targets the
  // schema's FIRST verify step and resets EVERY verify step's completion
  // counter — on a two-verify schema a rejected second gate must not
  // pre-satisfy the re-review. ABSENT = legacy positional rewind (index 1,
  // the 'verify' counter only).
  dims?: Record<string, number>;
  schemaVersion?: string;
}

// Targeted verification (slice #4c): op 'reassign_verifiers'. The SUBMITTER
// adds replacement verifiers to the named set while verification still has
// open slots. The new names only — the existing set is grown, never rewritten.
export interface ReassignVerifiersPayload {
  contributionId: string;
  verifiers: string[]; // the NEW names only — added to the existing set
}

export interface SetRctAlphaPayload {
  weights: Record<string, number>; // sparse: dimension index -> alpha in (0, 10]
  version: string;                 // alpha version label, recorded in the explanation record
}

// The resource band (slice #6p, C_14): op 'set_health_band'. Custodian-only
// (the policy line gates; the handler validates the integers). The band's
// registers store the LOGICAL integers RAW — the readers convert the POOL
// side against them.
export interface SetHealthBandPayload {
  min: number; // the band's lower edge (integer ≥ 0)
  max: number; // the band's upper edge (integer ≥ 0, ≥ min)
}

export interface SetCalibrationVersionPayload {
  version: string; // must be a known calibration version ('v1' in phase 2)
}

export interface AuditRoundPayload {
  fair: boolean;
  note: string;
  calibrationVersion: string; // must match the current registered calibration (numeric map)
}

export interface ReckonRoundPayload {
  note: string;
}

export interface CompleteRoundPayload {
  entries: RoundEntry[]; // the round's settled+accepted contributions (client-collected)
}

export type ClientMessage =
  | { kind: 'register'; username: string; publicKeyHex: string }
  | { kind: 'login'; username: string }
  | { kind: 'submit_op'; operationBytes: string }
  | { kind: 'get_log'; after: number }
  | { kind: 'get_snapshot'; username: string }
  | { kind: 'put_snapshot'; snapshot: EncryptedSnapshot }
  | { kind: 'put_content'; bytesBase64: string; mediaType: string }
  | { kind: 'get_content'; hash: string };

export type ServerMessage =
  | { kind: 'registered'; username: string; publicKeyHex: string; keyVersion: number; attributeMachine: string; members: PublicUser[]; snapshot?: EncryptedSnapshot }
  | { kind: 'login_ok'; username: string; members: PublicUser[] }
  | { kind: 'members'; users: PublicUser[] }
  | { kind: 'snapshot'; snapshot: EncryptedSnapshot | null }
  | { kind: 'log'; operations: StoredOperation[] }
  | { kind: 'op_accepted'; index: number }
  | { kind: 'op_rejected'; reason: string }
  | { kind: 'broadcast'; operation: StoredOperation }
  | { kind: 'content_stored'; hash: string }
  | { kind: 'content'; hash: string; mediaType: string; bytesBase64: string }
  | { kind: 'error'; message: string };
