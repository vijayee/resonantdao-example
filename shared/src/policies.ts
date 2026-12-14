export const VOTE_THRESHOLD = 2;

// $RES — the transferable token paid only when a class-specific outcome rule
// fires. No time-based accrual: balances only move through verified
// contributions.
export const RES_CONFIG = {
  verificationCheckCredit: 2, // C_18 Moon: per completed check, either direction
  buildingBounty: 12,         // C_1 Magician: delivery bounty on acceptance
  recordingBaseCredit: 3,     // C_2 Priestess: base credit on accepted record
  adoptionBonus: 5,           // C_9 Hermit (slice #6h): the adopted-decision tie's flat bonus
} as const;

export const TIMING: { defaultExpiryMs: number } = {
  defaultExpiryMs: 60 * 1000, // 1 minute for the demo
};

export const POLICIES = {
  create_proposal: 'role:member OR role:custodian',
  vote: 'role:member OR role:custodian',
  execute: 'role:member OR role:custodian',
  add_member: 'role:member OR role:custodian',
  start_election: 'role:member OR role:custodian',
  cast_ballot: 'role:member OR role:custodian',
  finalize_election: 'role:member OR role:custodian',
  cast_runoff_vote: 'role:member OR role:custodian',
  remove_member: 'role:custodian',
  submit_contribution: 'role:member OR role:custodian',
  verify_contribution: 'role:member OR role:custodian',
  settle_contribution: 'role:member OR role:custodian',
  appeal_verdict: 'role:member OR role:custodian',
  // reassign_verifiers (slice #4c): the submitter-only gate lives IN the
  // handler (the owner set); the class policy mirrors the other contribution
  // ops — an unnamed policy line defaults to admin-only and members refuse.
  reassign_verifiers: 'role:member OR role:custodian',
  set_rct_alpha: 'role:custodian',
  // The resource band (slice #6p, C_14): the pool's health band is a
  // custodian setting — the class line mirrors the other custodian ops.
  set_health_band: 'role:custodian',
  set_calibration_version: 'role:custodian',
  audit_round: 'role:member OR role:custodian',
  reckon_round: 'role:member OR role:custodian',
  complete_round: 'role:member OR role:custodian',
  // Orientation (slice #6d, C_17): every member may take up the guide's role
  // for the onboarding trail — the class line mirrors the other member ops.
  declare_orientation: 'role:member OR role:custodian',
  // Mentoring (slice #6l, C_3): every member may declare themselves a mentor
  // for another member — the class line mirrors the other member ops.
  declare_mentoring: 'role:member OR role:custodian',
  // Acceptance (slice #6n, C_8/C_6): the ONE generic multi-party op. The
  // signer's party membership lives IN the handler (the submit-stamped
  // claimParties set); the class line mirrors the other member ops — an
  // unnamed policy line defaults to admin-only and members refuse.
  accept_claim: 'role:member OR role:custodian',
} as const;

export const STATE_NAMES = {
  members: 'members',
  proposals: 'proposals',
  executedProposals: 'executed',
  contributions: 'contributions',
} as const;

export const TOKEN_NAMES = {
  proposalMirrorSet: (proposalId: string) => `tokens:${proposalId}:mirror`,
  proposalMirrorElement: (proposalId: string, username: string, n: number) => `tokens:${proposalId}:${username}:${n}`,
  voteTypeSet: (proposalId: string) => `votes:${proposalId}:voters`,
  proposalType: (proposalId: string) => `proposals:${proposalId}:type`,
  proposalExpiresAt: (proposalId: string) => `proposals:${proposalId}:expires`,
  proposalExecuted: (proposalId: string) => `proposals:${proposalId}:executed`,
  proposalPassed: (proposalId: string) => `proposals:${proposalId}:passed`,
  proposalWinner: (proposalId: string) => `proposals:${proposalId}:winner`,
  proposalOptionCount: (proposalId: string) => `proposals:${proposalId}:option_count`,
  optionVoteSet: (proposalId: string, index: number) => `votes:${proposalId}:opt${index}`,
  optionVoteCount: (proposalId: string, index: number) => `votes:${proposalId}:opt${index}_count`,
  // Salient-dimension bitmask for a proposal (0 = base-membership-only question).
  proposalSalient: (proposalId: string) => `proposals:${proposalId}:salient`,
} as const;

export const RES_NAMES = {
  balance: (username: string) => `res:${username}`,
} as const;

export const CONTRIB_NAMES = {
  // Contribution status register: 0 = pending, 1 = accepted, 2 = rejected,
  // 3 = appealed (set by appeal_verdict; verify/settle accept 3 like 0).
  status: (contributionId: string) => `contrib:${contributionId}:st`,
  // Set once per contribution by appeal_verdict (no chained appeals in phase 3).
  appealed: (contributionId: string) => `contrib:${contributionId}:appealed`,
  // ORSet holding one JSON explanation record per decision (submit, verify).
  explanations: (contributionId: string) => `contrib:${contributionId}:e`,
  // Per-member 22-dimension tally register (absence-of-delta = never set).
  dimensionBalance: (username: string, dimIndex: number) => `dim:${username}:c${dimIndex}`,
  // Lifecycle position register: index into schema.steps (submit auto-complete ⇒ 1).
  step: (contributionId: string) => `contrib:${contributionId}:step`,
  // Per-step requirement-completion counter.
  stepDone: (contributionId: string, stepId: string) => `contrib:${contributionId}:d:${stepId}`,
  // Round a contribution belongs to (stamped by the submit handler).
  contributionRound: (contributionId: string) => `contrib:${contributionId}:round`,
  // The NAMED verifiers (targeted verification): submit records the initial
  // names; reassign_verifiers grows the set. Empty → untargeted (class rule).
  verifiers: (contributionId: string) => `contrib:${contributionId}:v`,
  // Numeric companion: >0 marks the contribution TARGETED (the handler can't
  // enumerate a set — presence of a >0 count is the targeting bit).
  verifierCount: (contributionId: string) => `contrib:${contributionId}:vc`,
  // The verify step's requirement count, stamped by submit (handlers can't
  // enumerate sets, so reassign reads requirement state from registers).
  verifyCount: (contributionId: string) => `contrib:${contributionId}:vneed`,
  // The TRUE submitter, recorded by the machine (single-element OR-set).
  // Settle/appeal today authenticate only payload-claim === signer (forgeable
  // — FLAGGED 2026-11-01 as a follow-up protocol fix); reassign authenticates
  // against THIS.
  owner: (contributionId: string) => `contrib:${contributionId}:owner`,
  // C_19's ties (recognition): the recognized member + the linked record.
  recognized: (contributionId: string) => `contrib:${contributionId}:rec`,
  recordTie: (contributionId: string) => `contrib:${contributionId}:tie`,
  // C_5's tie (teaching, slice #6e): the TAUGHT member. The linked record
  // reuses `recordTie`; the tie itself must be the student's work — the
  // verify gate reads the tied record's OWNER set and requires the taught
  // name in it (the owner sets are the machine's authorship stamps).
  taught: (contributionId: string) => `contrib:${contributionId}:taught`,
  // C_9's tie (discovery, slice #6h): the ADOPTED DECISION — the proposal the
  // finding steered, stamped at submit when the claim carries `proposalId`
  // (an OPTIONAL field). The OR-set is the pin the verify gate reads: the
  // verify payload re-carries the id and the gate requires it in HERE (a
  // forged re-carry dies all-or-nothing). A no-tie claim stamps nothing.
  adoptedTie: (contributionId: string) => `contrib:${contributionId}:adopt`,
  // C_16's ties (crisis response, slice #6j): `crisisSeverity(id)` is the
  // crisis's severity REGISTER — stamped at the DETECTION's final verify with
  // the reviewer's RAW integer 1..5 (no per-mille scaling: the reads read it
  // raw; 0 = un-sized, the truth the response's submit gate machine-reads).
  // `crisisTie(id)` is the RESPONSE's tie OR-set (the crisis id stamped at
  // submit, the pin the verify gate reads the re-carry against — the C_19
  // pattern). The two shapes distinguish on the payload's `crisisId` field.
  crisisTie: (contributionId: string) => `contrib:${contributionId}:crisis`,
  crisisSeverity: (contributionId: string) => `contrib:${contributionId}:sev`,
  // C_12's reframe pins (slice #6m): `reframedTie(id)` is the tied proposal's
  // OR-set (the pin the verify gate reads the re-carry against — the C_19
  // pattern), and `reframeTotal(id)`/`reframeLeader(id)` are the submit-time
  // SNAPSHOT of the tied decision's state (the summed option-vote counters
  // and the leading option's INDEX + 1 — the winner-register idiom: 0 = no
  // leader; index 0's winner reads 1). The verify gate recomputes the same
  // read and pays only on the leader delta.
  reframedTie: (contributionId: string) => `contrib:${contributionId}:reframe`,
  reframeTotal: (contributionId: string) => `contrib:${contributionId}:rtotal`,
  reframeLeader: (contributionId: string) => `contrib:${contributionId}:rleader`,
  // C_4's pin (adopted governance, slice #6k): `creator(proposalId)` holds the
  // CREATE op's signer (the one-element OR-set, tag `create:${signer}`) — the
  // machine's authorship stamp the execute handler reads the credited
  // candidate against (the owner-set idiom; the exec payload's optional
  // `creator` re-carry must be IN here or the credit names nobody).
  creator: (proposalId: string) => `proposals:${proposalId}:creator`,
  // C_17 Star (slice #6d): the orientation registry. `oriented(orientee)` is
  // the per-orientee once-register (0→1 — the FIRST orientation wins; the
  // panel reads it per candidate), `orientedBy(orientee)` holds the winning
  // guide's name (single-element OR-set), and `firstProven(member)` is the
  // per-member register stamped at the hook's own write — the member's
  // oriented work is proven exactly once.
  oriented: (orientee: string) => `orient:${orientee}`,
  orientedBy: (orientee: string) => `orient:${orientee}:by`,
  firstProven: (member: string) => `prove:${member}:first`,
  // C_3's registry (slice #6l): `mentoring(mentor)` is the per-mentor OR-set
  // of that mentor's declared mentees — the PAIR once-guard reads its set
  // (a mentor may nurture several distinct mentees; never the same mentee
  // twice), and the settle hook pins the settle payload's re-carried mentor
  // against it (the machine cannot enumerate OR-sets to FIND the mentor).
  mentoring: (mentor: string) => `mentoring:${mentor}`,
  // The nurture share's per-pair once-per-ROUND register (0→1): the settle
  // hook stamps it when the pair's pin passes, so a second settle of the
  // same pair inside one round still succeeds but re-pays nothing — the
  // design's "capped/cycle-gated" terms machine-checked.
  nurturePaid: (mentor: string, mentee: string, round: number) =>
    `nurture:${mentor}:${mentee}:${round}`,
  // Slice #6n (C_8 Strength + C_6 Lovers) — the multi-party acceptance
  // registry, ONE generic machine shape both claim dims stamp and read:
  //   claimParties(id)       — the accept op's pin: the signer must be IN this
  //                            submit-stamped set (C_8 stamps BOTH disputants;
  //                            C_6 stamps the CO-AUTHOR only — a filer never
  //                            signs their own build).
  //   accepted(id)           — the acceptances themselves: one signer-tagged
  //                            element per accepted party.
  //   acceptCount(id)        — the numeric companion: incremented per accepted
  //                            signature (handlers cannot count OR-set
  //                            elements, so the settle gate reads numbers).
  //   requiredAcceptCount(id) — the rule-stamped bar (C_8 = 2, C_6 = 1): the
  //                            settle gate requires acceptCount ≥ this, and
  //                            the 0 default keeps every pre-#6n claim's
  //                            settle ungated.
  //   resolutionParties(id)  — C_8's disputant pair stamp: the verify gate's
  //                            neutrality belt (the named reviewer must not be
  //                            a disputant).
  //   resolutionSeverity(id) — C_8's RAW severity register (1..5, no per-mille
  //                            scaling — the crisis-severity unit), stamped
  //                            at the resolution's final verify; the settle
  //                            credit scales by it × 0.5.
  //   jointWith(id)          — C_6's builder pair stamp (filer + co-author):
  //                            the verify/settle re-carry pins read it.
  claimParties: (claimId: string) => `contrib:${claimId}:aparties`,
  accepted: (claimId: string) => `contrib:${claimId}:acc`,
  acceptCount: (claimId: string) => `contrib:${claimId}:acount`,
  requiredAcceptCount: (claimId: string) => `contrib:${claimId}:aneed`,
  resolutionParties: (claimId: string) => `contrib:${claimId}:rparties`,
  resolutionSeverity: (claimId: string) => `contrib:${claimId}:rsev`,
  jointWith: (claimId: string) => `contrib:${claimId}:jwith`,
  // The resource system (slice #6p, C_13/C_14):
  //   resourcePool()  — the POOL register: the level of released resources
  //                     alive in the DAO. Every verified closure releases
  //                     its match into it (per-mille accumulated,
  //                     fromRegisterUnits on the read); the custodian band
  //                     and the stall gateway read it at publish.
  //   healthStall()   — the stall gateway's tick register: 0 in-band (reset
  //                     at publish), prev + 1 out-of-band; a ≥ 2 stall is
  //                     the round's visible alarm.
  //   learning(id)    — C_13's preserved learning OR-set: the submit handler
  //                     stamps the payload's REQUIRED learning text into it
  //                     (the permanent record; staged endings are
  //                     machine-rejected at submit, never stamped).
  //   releasedIn(id)  — C_13's release attribution: stamped at the final
  //                     verify with the round CURRENT at the release.
  resourcePool: () => 'pool:resources',
  healthStall: () => 'health:stall',
  learning: (contributionId: string) => `contrib:${contributionId}:learning`,
  releasedIn: (contributionId: string) => `contrib:${contributionId}:released`,
} as const;

export const ROUND_NAMES = {
  current: () => 'round:current',
  stage: (round: number) => `round:${round}:stage`,
  // One JSON explanation record per spine op, element-tagged `${stepId}:${signer}`.
  explanations: (round: number) => `round:${round}:e`,
} as const;

export const RECIP_NAMES = {
  // Members who have verified this submitter at least once (per-pair once +
  // mutual loop bar). Elements = verifier usernames, tags =
  // {verifier}:{contributionId} — tags must be unique per add (two verifiers
  // of one contribution must not collide on a bare contributionId).
  verifiedBy: (submitter: string) => `recip:${submitter}`,
} as const;

export const CHECK_NAMES = {
  total: (username: string) => `check:${username}:total`,
  upheld: (username: string) => `check:${username}:upheld`,
} as const;

export const RCT_NAMES = {
  balance: (username: string) => `rct:${username}`,
} as const;

export const CALIBRATIONS = {
  alpha: (dimIndex: number) => `config:alpha:${dimIndex}`,
  alphaVersion: () => 'config:alpha_ver',
  calibrationVersion: () => 'config:calibration_version',
  voteBase: () => 'config:vote_base',
  voteCap: () => 'config:weight_cap',
  // The health band (slice #6p, C_14): the custodian set_health_band op's
  // registers. The band stores the LOGICAL integers RAW (the crisis-severity
  // unit — no per-mille scaling); readers convert the POOL side instead. The
  // || 1 / || 5 defaults (the healthy [1,5] band) ride the same idiom the
  // alpha reads use: an unset register reads 0.
  healthMin: () => 'config:health_min',
  healthMax: () => 'config:health_max',
  healthBandVersion: () => 'config:health_band_ver',
  explanations: () => 'config:alpha_explanations',
} as const;

export const CUSTODIAN_SEATS = 5;
export const RUNOFF_SUFFIX = ':runoff';
export const runoffId = (electionId: string) => `${electionId}${RUNOFF_SUFFIX}`;

export const ELECTION_NAMES = {
  // Keep resource names under CRABS' 63-character key limit. A full UUID (36
  // chars) plus verbose prefix/candidate pushes candidate-vote counters over
  // the limit, so use single-letter delimiters.
  //
  // Worst-case lengths with a 36-char UUID id:
  //   e:{id}:v:{username}      -> 41 + username  (max username 22)
  //   e:{id}:m:{username}:{n} -> 43 + username  (max username 20)
  //   e:{id}:runoff:v:{username} -> 48 + username (max username 15)
  // Demo usernames are short; this is acceptable for the PoC.
  candidates: (id: string) => `e:${id}:c`,
  candVotes: (id: string, username: string) => `e:${id}:v:${username}`,
  ballots: (id: string) => `e:${id}:b`,
  expires: (id: string) => `e:${id}:x`,
  finalized: (id: string) => `e:${id}:f`,
  isRunoff: (id: string) => `e:${id}:r`,
  seats: (id: string) => `e:${id}:s`,
  winners: (id: string) => `e:${id}:w`,
  mirrorSet: (id: string) => `e:${id}:m`,
  mirrorElement: (id: string, username: string, n: number) => `e:${id}:m:${username}:${n}`,
} as const;
