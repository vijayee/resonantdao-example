import { loadCRABS } from './wasm';
import {
  CALIBRATIONS, CHECK_NAMES, CONTRIB_NAMES, CUSTODIAN_SEATS, ELECTION_NAMES, POLICIES, RES_NAMES, ROUND_NAMES,
  RCT_NAMES, STATE_NAMES, TOKEN_NAMES, runoffId,
} from '@shared/policies';
import { setOperationSignerKeyVersion } from '@shared/crabs-helpers';
import { derivedVoteBalance } from '@shared/round';
import { FeedEvent, feedEventFromOp } from '@shared/feed';
import { fromRegisterUnits, strongestHarm, HarmVerdict } from '@shared/contribution';
import {
  AcceptClaimPayload,
  AuditRoundPayload,
  CastBallotPayload,
  CastRunoffVotePayload,
  CompleteRoundPayload,
  AppealVerdictPayload,
  ContributionPayload,
  DeclareMentoringPayload,
  DeclareOrientationPayload,
  ExecutePayload,
  FinalizeElectionPayload,
  ProposalPayload,
  ReassignVerifiersPayload,
  ReckonRoundPayload,
  RemoveMemberPayload,
  SetCalibrationVersionPayload,
  SetHealthBandPayload,
  SetRctAlphaPayload,
  StartElectionPayload,
  SettleContributionPayload,
  VerifyContributionPayload,
  SyncRolesPayload,
  VotePayload,
} from '@shared/types';
import {
  makeAcceptClaimHandler,
  makeAddMemberHandler,
  makeAppealVerdictHandler,
  makeAuditRoundHandler,
  makeCastBallotHandler,
  makeCastRunoffVoteHandler,
  makeCompleteRoundHandler,
  makeCreateProposalHandler,
  makeDeclareMentoringHandler,
  makeDeclareOrientationHandler,
  makeExecuteHandler,
  makeFinalizeElectionHandler,
  makeReassignVerifiersHandler,
  makeReckonRoundHandler,
  makeRemoveMemberHandler,
  makeSetCalibrationVersionHandler,
  makeSetHealthBandHandler,
  makeSetRctAlphaHandler,
  makeSettleContributionHandler,
  makeStartElectionHandler,
  makeSubmitContributionHandler,
  makeVerifyContributionHandler,
  makeVoteHandler,
} from '@shared/handlers';

export interface ContributionMirrorEntry {
  record: ContributionPayload;
  submitter: string;
  submittedAt: number;
  verifiedBy?: string;
  verifiers?: string[];
  verdict?: boolean;
  verdictReason?: string;
  settledBy?: string;
  appealedBy?: string;
  // This contribution's harm verdict as last verified ('none' when untouched —
  // legacy verify ops carry no harm field).
  harm?: HarmVerdict;
  // Recognition ties (slice #6a, C_19): stamped from the claim payload at
  // mirror time. The machine cannot enumerate the tie OR-sets, so the verify
  // flow re-carries both fields on the verify payload — the handler's gate
  // reads the payload AND pins it against the claim's submit-stamped sets.
  // Undefined on every other claim.
  recognized?: string;  // the member whose work the claim recognizes
  taught?: string;      // the member whose competence the claim demonstrates (C_5)
  recordIdTie?: string; // the claim's tied contribution id (both claim shapes)
  // The adopted-decision tie (slice #6h, C_9): parsed straight off the claim
  // payload — absent on every other submission, and absent on the NO-TIE
  // discovery claims. The verify flow re-carries it; a forged re-carry dies
  // at the machine's adoptedTie pin.
  proposalTie?: string;
  // The crisis tie (slice #6j, C_16): parsed straight off the RESPONSE claim
  // payload — absent on the DETECTION shape (its presence drawing the two
  // shapes' line exactly as the machine dispatches on the payload's
  // `crisisId`). The verify flow re-carries it (the crisisTie pin); on a
  // DETECTION the verify flow instead requires the reviewer's severity.
  crisisId?: string;
  // The multi-party ties (slice #6n): C_8's two disputants (the payload's
  // partyA/partyB — participation, the neutrality screen, the accept flow's
  // universe) and C_6's co-builder (the jointWith re-carry on the verify AND
  // the settle payloads — the joint pin). Absent on every other claim.
  partyA?: string;
  partyB?: string;
  jointWith?: string;
}

export class BrowserDao {
  private Node: any;
  private KeyPair: any;
  private Operation: any;
  node: any;
  nodeId = 'browser';
  private adminId = 'admin';
  private signingKey: any;
  private keyVersion = 0;

  async init(username: string, signingSeedHex: string, keyVersion: number) {
    const webCrypto = globalThis.crypto;
    if (!webCrypto || !webCrypto.randomUUID) {
      throw new Error('Web Crypto API is not available. Browser DAO requires a secure browser context.');
    }
    const crabs = await loadCRABS();
    this.Node = crabs.Node;
    this.KeyPair = crabs.KeyPair;
    this.Operation = crabs.Operation;

    this.nodeId = webCrypto.randomUUID();
    // Use a unique adminId per browser node. CRABS' Node.sign stamps the
    // operation with this id, so uniqueness avoids HLC collisions on the
    // server mirror when multiple browsers submit operations.
    this.adminId = this.nodeId;
    this.signingKey = await this.KeyPair.fromPrivateHex(signingSeedHex);
    this.keyVersion = keyVersion;
    // The server returns the absolute key version after registration (register=1,
    // plus member and reputation grants = 3). Track that as the baseline so later
    // sync_roles target versions map one-to-one to key version bumps.
    this.roleChangeCount.set(username, keyVersion);
    // HLC skew policy: the live path keeps the default 5s bounded window, but
    // boot-time log ingest (replayRemote → node.replayOp) needs the 'clamp'
    // replay policy — a viewer registering >5s after an op's authorship would
    // otherwise abort its whole log replay with 'protocol_violation' (CRABS
    // brief docs/2026-10-17-hlc-bounded-skew-replay-fix-brief.md).
    this.node = await this.Node.create(this.adminId, {
      ordering: 'hlc',
      skew: { strategy: 'bounded', replayPolicy: 'clamp' },
    });
    this.node.addORSet(STATE_NAMES.members);
    this.node.addORSet(STATE_NAMES.proposals);
    this.node.addORSet(STATE_NAMES.executedProposals);
    this.node.addORSet(STATE_NAMES.contributions);
    this.node.addRegister('time_now', 0);

    // Round spine / calibration parity with server bootstrap (server/src/crabs.ts).
    this.node.addRegister(ROUND_NAMES.current(), 1);
    this.node.addRegister(ROUND_NAMES.stage(1), 0);
    this.node.addORSet(ROUND_NAMES.explanations(1));
    this.node.addRegister(CALIBRATIONS.calibrationVersion(), 1); // pilot bootstrap: matches server
    this.node.addRegister(CALIBRATIONS.alphaVersion(), 0);
    this.node.addRegister(CALIBRATIONS.voteBase(), 0);
    this.node.addRegister(CALIBRATIONS.voteCap(), 0);
    this.node.addORSet(CALIBRATIONS.explanations());

    this.node.setPolicy('create_proposal', POLICIES.create_proposal);
    this.node.setPolicy('vote', POLICIES.vote);
    this.node.setPolicy('execute', POLICIES.execute);
    this.node.setPolicy('add_member', POLICIES.add_member);

    this.node.registerHandlerJs('add_member', makeAddMemberHandler());
    this.node.registerHandlerJs('create_proposal', makeCreateProposalHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('vote', makeVoteHandler({ getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('execute', makeExecuteHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));

    this.node.setPolicy('start_election', POLICIES.start_election);
    this.node.setPolicy('cast_ballot', POLICIES.cast_ballot);
    this.node.setPolicy('finalize_election', POLICIES.finalize_election);
    this.node.setPolicy('cast_runoff_vote', POLICIES.cast_runoff_vote);
    this.node.setPolicy('remove_member', POLICIES.remove_member);
    this.node.setPolicy('submit_contribution', POLICIES.submit_contribution);
    this.node.setPolicy('verify_contribution', POLICIES.verify_contribution);
    this.node.setPolicy('settle_contribution', POLICIES.settle_contribution);
    this.node.setPolicy('appeal_verdict', POLICIES.appeal_verdict);
    this.node.setPolicy('reassign_verifiers', POLICIES.reassign_verifiers);
    this.node.setPolicy('declare_orientation', POLICIES.declare_orientation);
    this.node.setPolicy('declare_mentoring', POLICIES.declare_mentoring);
    // Acceptance (slice #6n, C_8/C_6): the ONE generic multi-party op (the
    // party gate lives IN the handler — the submit-stamped claimParties set).
    this.node.setPolicy('accept_claim', POLICIES.accept_claim);
    this.node.setPolicy('audit_round', POLICIES.audit_round);
    this.node.setPolicy('reckon_round', POLICIES.reckon_round);
    this.node.setPolicy('complete_round', POLICIES.complete_round);
    this.node.setPolicy('set_rct_alpha', POLICIES.set_rct_alpha);
    // The resource band (slice #6p, C_14): the pool's health band is a
    // custodian setting — the pairing mirrors set_rct_alpha on both nodes.
    this.node.setPolicy('set_health_band', POLICIES.set_health_band);
    this.node.setPolicy('set_calibration_version', POLICIES.set_calibration_version);

    this.node.registerHandlerJs('start_election', makeStartElectionHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('cast_ballot', makeCastBallotHandler({ getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('finalize_election', makeFinalizeElectionHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('cast_runoff_vote', makeCastRunoffVoteHandler({ getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('remove_member', makeRemoveMemberHandler());
    this.node.registerHandlerJs('submit_contribution', makeSubmitContributionHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('verify_contribution', makeVerifyContributionHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('settle_contribution', makeSettleContributionHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('appeal_verdict', makeAppealVerdictHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('reassign_verifiers', makeReassignVerifiersHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('declare_orientation', makeDeclareOrientationHandler(this.node));
    this.node.registerHandlerJs('declare_mentoring', makeDeclareMentoringHandler(this.node));
    this.node.registerHandlerJs('accept_claim', makeAcceptClaimHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('audit_round', makeAuditRoundHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('reckon_round', makeReckonRoundHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('complete_round', makeCompleteRoundHandler(this.node, { getTimeMs: () => this.getNodeTimeMs() }));
    this.node.registerHandlerJs('set_rct_alpha', makeSetRctAlphaHandler(this.node));
    this.node.registerHandlerJs('set_health_band', makeSetHealthBandHandler(this.node));
    this.node.registerHandlerJs('set_calibration_version', makeSetCalibrationVersionHandler(this.node));
    this.node.registerHandlerJs('sync_roles', () => 0);

    this.node.registerUser(username, this.signingKey.publicKeyHex());
    // PoC bootstrap: the client locally grants its own membership attributes.
    this.node.grantRole(username, 'role', 'member', this.adminId);
    this.node.grantRole(username, 'reputation', '1', this.adminId);
    this.initResRegisters(username);
    try { this.node.setAdd(STATE_NAMES.members, username, this.signingKey.publicKeyHex()); } catch (err) { /* ignore duplicate */ }

    // Push reactivity: CRABS notifies every mutation (executed ops, schedules,
    // triggers, attribute changes). The listener only forwards — never mutates
    // node state (upstream trust note).
    this.node.on('change', (event: { kind: string; type: string; signer: string; target: string; preview: string; result: number }) => {
      try {
        this.onChange?.(event);
      } catch (err) {
        console.warn('browser dao onChange handler failed', err);
      }
    });
  }

  async createProposal(userId: string, payload: ProposalPayload): Promise<Uint8Array> {
    return this.signAndSerialize('create_proposal', userId, JSON.stringify(payload));
  }

  async vote(userId: string, payload: VotePayload): Promise<Uint8Array> {
    return this.signAndSerialize('vote', userId, JSON.stringify(payload));
  }

  async execute(userId: string, payload: ExecutePayload): Promise<Uint8Array> {
    return this.signAndSerialize('execute', userId, JSON.stringify(payload));
  }

  setWalletUser(username: string) {
    this.walletUser = username;
  }

  async startElection(userId: string, payload: StartElectionPayload): Promise<Uint8Array> {
    return this.signAndSerialize('start_election', userId, JSON.stringify(payload));
  }

  async castBallot(userId: string, payload: CastBallotPayload): Promise<Uint8Array> {
    return this.signAndSerialize('cast_ballot', userId, JSON.stringify(payload));
  }

  async finalizeElection(userId: string, payload: FinalizeElectionPayload): Promise<Uint8Array> {
    return this.signAndSerialize('finalize_election', userId, JSON.stringify(payload));
  }

  async castRunoffVote(userId: string, payload: CastRunoffVotePayload): Promise<Uint8Array> {
    return this.signAndSerialize('cast_runoff_vote', userId, JSON.stringify(payload));
  }

  async submitContribution(userId: string, payload: ContributionPayload): Promise<Uint8Array> {
    return this.signAndSerialize('submit_contribution', userId, JSON.stringify(payload));
  }

  async verifyContribution(userId: string, payload: VerifyContributionPayload): Promise<Uint8Array> {
    return this.signAndSerialize('verify_contribution', userId, JSON.stringify(payload));
  }

  async settleContribution(userId: string, payload: SettleContributionPayload): Promise<Uint8Array> {
    return this.signAndSerialize('settle_contribution', userId, JSON.stringify(payload));
  }

  async appealVerdict(userId: string, payload: AppealVerdictPayload): Promise<Uint8Array> {
    return this.signAndSerialize('appeal_verdict', userId, JSON.stringify(payload));
  }

  // Targeted verification (slice #4c): the submitter grows the named set with
  // replacement verifiers (the op is handler-gated submitter-only).
  async reassignVerifiers(userId: string, payload: ReassignVerifiersPayload): Promise<Uint8Array> {
    return this.signAndSerialize('reassign_verifiers', userId, JSON.stringify(payload));
  }

  // Orientation (slice #6d, C_17): the guide declares an orientee — the
  // onboarding trail's visible event; first-wins lives in the handler.
  async declareOrientation(userId: string, payload: DeclareOrientationPayload): Promise<Uint8Array> {
    return this.signAndSerialize('declare_orientation', userId, JSON.stringify(payload));
  }

  // Mentoring (slice #6l, C_3): the mentor declares a mentee — the nurture
  // relation's visible event; the pair once-guard lives in the handler.
  async declareMentoring(userId: string, payload: DeclareMentoringPayload): Promise<Uint8Array> {
    return this.signAndSerialize('declare_mentoring', userId, JSON.stringify(payload));
  }

  // Acceptance (slice #6n, C_8/C_6): the ONE generic multi-party op — a
  // registered party signs their acceptance of a pending claim; the gates
  // (the party pin, the once-per-signer bar, the not-terminal check) live in
  // the handler.
  async acceptClaim(userId: string, payload: AcceptClaimPayload): Promise<Uint8Array> {
    return this.signAndSerialize('accept_claim', userId, JSON.stringify(payload));
  }

  async auditRound(userId: string, payload: AuditRoundPayload): Promise<Uint8Array> {
    return this.signAndSerialize('audit_round', userId, JSON.stringify(payload));
  }

  async reckonRound(userId: string, payload: ReckonRoundPayload): Promise<Uint8Array> {
    return this.signAndSerialize('reckon_round', userId, JSON.stringify(payload));
  }

  async completeRound(userId: string, payload: CompleteRoundPayload): Promise<Uint8Array> {
    return this.signAndSerialize('complete_round', userId, JSON.stringify(payload));
  }

  async setRctAlpha(userId: string, payload: SetRctAlphaPayload): Promise<Uint8Array> {
    return this.signAndSerialize('set_rct_alpha', userId, JSON.stringify(payload));
  }

  // The resource band (slice #6p, C_14): the custodian narrows or opens the
  // pool's healthy band; the validation lives in the handler.
  async setHealthBand(userId: string, payload: SetHealthBandPayload): Promise<Uint8Array> {
    return this.signAndSerialize('set_health_band', userId, JSON.stringify(payload));
  }

  async setCalibrationVersion(userId: string, payload: SetCalibrationVersionPayload): Promise<Uint8Array> {
    return this.signAndSerialize('set_calibration_version', userId, JSON.stringify(payload));
  }

  async removeMember(userId: string, payload: RemoveMemberPayload): Promise<Uint8Array> {
    return this.signAndSerialize('remove_member', userId, JSON.stringify(payload));
  }

  registerMember(username: string, publicKeyHex: string, keyVersion = 3) {
    if (this.node.getUser(username)?.status === 'active') return;
    this.node.registerUser(username, publicKeyHex);
    this.node.grantRole(username, 'role', 'member', this.adminId);
    this.node.grantRole(username, 'reputation', '1', this.adminId);
    this.initResRegisters(username);
    try { this.node.setAdd(STATE_NAMES.members, username, publicKeyHex); } catch (err) { /* ignore duplicate */ }
    // Seed the role-change baseline so sync_roles target versions map
    // one-to-one to the key-version bumps applied by the server.
    this.roleChangeCount.set(username, keyVersion);
  }

  private initResRegisters(username: string) {
    try { this.node.addRegister(RES_NAMES.balance(username), 0); } catch (err) { /* ignore duplicate */ }
  }

  private async signAndSerialize(type: string, userId: string, payloadJson: string): Promise<Uint8Array> {
    const op = await this.Operation.create(type);
    op.signerId = userId;
    op.nodeId = this.nodeId;
    // The crabs-wasm handler payload getter expects a null-terminated buffer.
    op.payload = new TextEncoder().encode(payloadJson + '\0');
    setOperationSignerKeyVersion(op, this.keyVersion);
    this.node.sign(op, this.signingKey);
    const bytes = op.serialize();
    op.destroy();
    return bytes;
  }

  private proposals = new Map<string, ProposalPayload>();
  // The creator per proposal (parseCreateProposal loses op.signerId, so the
  // mirror records it here): the adopted-decision tie's options screen the
  // viewer's OWN executed proposals through it (slice #6h).
  private proposalCreators = new Map<string, string>();
  private contributions = new Map<string, ContributionMirrorEntry>();
  private elections = new Map<string, { electionId: string; candidates: string[]; isRunoff: boolean; seats: number }>();
  custodians: string[] = [];
  private roleChangeCount = new Map<string, number>();
  private walletUser = '';

  serialize(): Uint8Array {
    return this.node.serialize();
  }

  async executeRemote(bytes: Uint8Array): Promise<void> {
    const op = await this.Operation.deserialize(bytes);
    try {
      if (op.type === 'sync_roles') {
        await this.applySyncRolesFromOp(op);
        return;
      }
      this.node.execute(op);
      await this.mirrors(bytes, op);
    } finally {
      op.destroy();
    }
  }

  // Boot-time log ingest goes through node.replayOp — the CLAMP replay path
  // enabled by Node.create skew.replayPolicy 'clamp' — so historic ops
  // older than the 5s live window materialize (clamped) instead of aborting
  // the whole replay with 'protocol_violation'. A structurally-accepted op
  // that still fails (e.g. 'unauthorized', 'already_executed') never throws;
  // the skip outcome is returned so the store can converge like the server
  // hydrate does. Throws only on malformed input (deserialize).
  async replayRemote(
    bytes: Uint8Array
  ): Promise<{ status: string; code?: number; message?: string } | null> {
    const op = await this.Operation.deserialize(bytes);
    try {
      if (op.type === 'sync_roles') {
        await this.applySyncRolesFromOp(op);
        return null;
      }
      const outcome = this.node.replayOp(op);
      if (outcome.status === 'skipped') return outcome;
      await this.mirrors(bytes, op);
      return null;
    } finally {
      op.destroy();
    }
  }

  private async mirrors(bytes: Uint8Array, op: any): Promise<void> {
    const proposal = await this.parseCreateProposal(bytes);
    if (proposal) {
      this.proposals.set(proposal.proposalId, proposal);
      this.proposalCreators.set(proposal.proposalId, op.signerId);
    }
    await this.mirrorContributionState(op);
    await this.mirrorElectionState(op);
    await this.mirrorRoundState(op);
    await this.mirrorFeedEvent(op);
  }

  private async parseCreateProposal(bytes: Uint8Array): Promise<ProposalPayload | null> {
    const op = await this.Operation.deserialize(bytes);
    try {
      if (op.type !== 'create_proposal') return null;
      const raw = op.payload;
      const json = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
      return JSON.parse(json.replace(/\0$/, '')) as ProposalPayload;
    } catch {
      return null;
    } finally {
      op.destroy();
    }
  }

  private async applySyncRolesFromOp(op: any): Promise<void> {
    let payload: SyncRolesPayload | null = null;
    try {
      const raw = op.payload;
      const json = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
      payload = JSON.parse(json.replace(/\0$/, '')) as SyncRolesPayload;
    } catch {
      return;
    }
    if (!payload || !Array.isArray(payload.custodians) || typeof payload.roleVersions !== 'object' || payload.roleVersions === null) {
      return;
    }
    this.custodians = payload.custodians.filter((u) => typeof u === 'string');
    for (const [username, version] of Object.entries(payload.roleVersions)) {
      if (typeof version !== 'number' || version < 0) continue;
      const applied = this.roleChangeCount.get(username) ?? 0;
      const isCustodian = this.custodians.includes(username);
      const roleValue = isCustodian ? 'custodian' : 'member';
      const registered = this.node.getUser(username)?.status === 'active';
      if (registered) {
        for (let i = applied; i < version; i++) {
          this.node.grantRole(username, 'role', roleValue, this.adminId);
        }
        this.roleChangeCount.set(username, version);
        if (username === this.walletUser) {
          this.keyVersion = version;
        }
      }
    }
  }

  private async mirrorContributionState(op: any): Promise<void> {
    if (op.type !== 'submit_contribution' && op.type !== 'verify_contribution' && op.type !== 'settle_contribution' && op.type !== 'appeal_verdict') {
      return;
    }
    let payload: any = null;
    try {
      const raw = op.payload;
      const json = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
      payload = JSON.parse(json.replace(/\0$/, ''));
    } catch {
      return;
    }
    if (op.type === 'submit_contribution') {
      if (typeof payload.contributionId === 'string') {
        this.contributions.set(payload.contributionId, {
          record: payload as ContributionPayload,
          submitter: op.signerId,
          submittedAt: this.getNodeTimeMs(),
          // Claim ties (slices #6a/#6e): parsed straight off the claim
          // payloads — absent on every other submission.
          ...(payload.recognized ? { recognized: payload.recognized } : {}),
          ...(payload.taught ? { taught: payload.taught } : {}),
          ...(payload.recordId ? { recordIdTie: payload.recordId } : {}),
          ...(payload.proposalId ? { proposalTie: payload.proposalId } : {}),
          ...(payload.crisisId ? { crisisId: payload.crisisId } : {}),
          // The multi-party ties (slice #6n): parsed like every tie above —
          // the store's verify/settle flows re-carry them and the machine
          // pins them against the submit-stamped sets.
          ...(payload.partyA ? { partyA: payload.partyA } : {}),
          ...(payload.partyB ? { partyB: payload.partyB } : {}),
          ...(payload.jointWith ? { jointWith: payload.jointWith } : {}),
        });
      }
      return;
    }
    if (op.type === 'appeal_verdict') {
      const entry = this.contributions.get(payload.contributionId);
      if (entry) entry.appealedBy = op.signerId;
      return;
    }
    const entry = this.contributions.get(payload.contributionId);
    if (entry) {
      if (op.type === 'verify_contribution') {
        entry.verifiedBy = op.signerId;
        entry.verifiers = [...(entry.verifiers ?? []), op.signerId];
        entry.verdict = payload.pass;
        entry.verdictReason = payload.reason;
        // Mirror the server's resolved step verdict (strongest-wins, voided >
        // reduced > none): a completing check with a plain 'yes' still carries
        // the prior check's harm in payload.priorHarm, so the effective
        // verdict must survive the overwrite.
        entry.harm = strongestHarm(payload.priorHarm, payload.harm);
      } else {
        entry.settledBy = op.signerId;
      }
    }
  }

  getContributions(): ContributionMirrorEntry[] {
    return Array.from(this.contributions.values());
  }

  private roundRecords = new Map<number, Array<Record<string, unknown>>>();
  private feedEvents: FeedEvent[] = [];
  private feedIndex = 0;
  onChange: ((event: { kind: string; type: string; signer: string; target: string; preview: string; result: number }) => void) | null = null;

  // Simplified round-spine mirror: one record per audit/reckon/complete op,
  // attributed to the round whose stage was just advanced (complete_round
  // bumps round:current before this mirror runs, so subtract 1 there).
  private async mirrorRoundState(op: any): Promise<void> {
    if (op.type !== 'audit_round' && op.type !== 'reckon_round' && op.type !== 'complete_round') return;
    let payload: any = null;
    try {
      const raw = op.payload;
      const json = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
      payload = JSON.parse(json.replace(/\0$/, ''));
    } catch {
      return;
    }
    const roundNo = this.node.getRegister(ROUND_NAMES.current()) || 1;
    const target = roundNo - (op.type === 'complete_round' ? 1 : 0);
    const record: Record<string, unknown> = {
      stepId: op.type === 'complete_round' ? 'complete' : op.type === 'audit_round' ? 'audit' : 'reckon',
      by: op.signerId,
      ...payload,
    };
    if (op.type === 'complete_round') {
      // The resource receipt (slice #6p): the publish's pool/band/stall facts.
      // The machine's own complete record carries them canonical-side (the
      // handler writes them into the round's explanations OR-set); the
      // browser cannot enumerate that OR-set, so these register reads run at
      // mirror time (execute — live or replayed — has already applied the
      // op) and ride the round text: the visible level, the band, and the
      // stall gateway's tick/alarm.
      const pool = fromRegisterUnits(this.node.getRegister(CONTRIB_NAMES.resourcePool()) || 0);
      const min = this.node.getRegister(CALIBRATIONS.healthMin()) || 1;
      const max = this.node.getRegister(CALIBRATIONS.healthMax()) || 5;
      const stall = this.node.getRegister(CONTRIB_NAMES.healthStall()) || 0;
      const inBand = pool >= min && pool <= max;
      record.pool = pool;
      record.band = { min, max };
      record.stall = stall;
      record.note = inBand
        ? `pool ${pool} in band [${min}, ${max}]`
        : `pool ${pool} OUT of band [${min}, ${max}] — stall ${stall}`;
    }
    const list = this.roundRecords.get(target) ?? [];
    list.push(record);
    this.roundRecords.set(target, list);
  }

  getRoundRecords(round: number): Array<Record<string, unknown>> {
    return this.roundRecords.get(round) ?? [];
  }

  // Feed timeline capture: consequential ops only, newest first, bounded.
  // Runs AFTER execute() so handler effects (status registers) are already
  // applied — timestamps and round:current are exact at capture time.
  private async mirrorFeedEvent(op: any): Promise<void> {
    let payloadJson = '';
    try {
      const raw = op.payload;
      payloadJson = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
    } catch {
      payloadJson = '';
    }
    const event = feedEventFromOp(
      op.type, op.signerId, payloadJson,
      this.getNodeTimeMs(), this.getCurrentRound(), ++this.feedIndex,
    );
    if (!event) return;
    this.feedEvents.unshift(event);
    if (this.feedEvents.length > 200) this.feedEvents.length = 200;
  }

  getFeedEvents(): FeedEvent[] {
    return Array.from(this.feedEvents);
  }

  private async mirrorElectionState(op: any): Promise<void> {
    if (op.type !== 'start_election' && op.type !== 'finalize_election') {
      return;
    }
    let payload: any = null;
    try {
      const raw = op.payload;
      const json = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
      payload = JSON.parse(json.replace(/\0$/, ''));
    } catch {
      return;
    }
    if (op.type === 'start_election') {
      if (typeof payload.electionId === 'string' && Array.isArray(payload.candidates)) {
        this.elections.set(payload.electionId, {
          electionId: payload.electionId,
          candidates: payload.candidates,
          isRunoff: false,
          seats: CUSTODIAN_SEATS,
        });
      }
      return;
    }
    // finalize_election: if it spawned a runoff, mirror it.
    const id = payload.electionId;
    if (typeof id !== 'string' || !this.elections.has(id)) {
      return;
    }
    if (this.node.getRegister(ELECTION_NAMES.isRunoff(id)) === 1) {
      const rid = runoffId(id);
      const seats = this.node.getRegister(ELECTION_NAMES.seats(rid)) || 0;
      const tied: string[] = [];
      const parent = this.elections.get(id)!;
      for (const candidate of parent.candidates) {
        if (this.node.setContains(ELECTION_NAMES.candidates(rid), candidate)) {
          tied.push(candidate);
        }
      }
      this.elections.set(rid, { electionId: rid, candidates: tied, isRunoff: true, seats });
    }
  }

  getProposals(): ProposalPayload[] {
    return Array.from(this.proposals.values());
  }

  getProposalOptionVotes(id: string): number[] {
    const optionCount = this.node.getRegister(TOKEN_NAMES.proposalOptionCount(id)) || 0;
    const counts: number[] = [];
    for (let i = 0; i < optionCount; i++) {
      counts.push(this.node.getPNCounter(TOKEN_NAMES.optionVoteCount(id, i)) || 0);
    }
    return counts;
  }

  isProposalExecuted(id: string): boolean {
    return this.node.setContains(STATE_NAMES.executedProposals, id);
  }

  // The mirrored creator per proposal (the slice #6k C_4 re-carry): the
  // execute op's payload carries it so a THIRD-PARTY execution still credits
  // the proposal's true creator (the handler pins it against the
  // create-stamped OR-set — a wrong name can only credit nobody).
  getProposalCreator(id: string): string | undefined {
    return this.proposalCreators.get(id);
  }

  // The viewer's EXECUTED proposals (slice #6h, the adopted-decision tie's
  // options): the mirror's proposals the VIEWER created, filtered by the
  // machine's executed state (the same set/registered truth the submit gate
  // reads). Empty until an execute op lands — the optional pick rides the
  // dynamic count 0|1.
  myExecutedProposals(): string[] {
    return Array.from(this.proposals.keys())
      .filter((id) => this.proposalCreators.get(id) === this.walletUser)
      .filter((id) => this.isProposalExecuted(id));
  }

  // Scaled balance namespaces (res:, dim:, rct:, config:alpha:*) store
  // per-mille register units; getters return LOGICAL values.
  getResBalance(username: string): number {
    return fromRegisterUnits(this.node.getRegister(RES_NAMES.balance(username)) || 0);
  }

  getDimensionBalance(username: string, dimIndex: number): number {
    return fromRegisterUnits(this.node.getRegister(CONTRIB_NAMES.dimensionBalance(username, dimIndex)) || 0);
  }

  // C_16's crisis severity (slice #6j): the register stores the RAW severity
  // integer (1..5 — NO per-mille scaling; the stamp's own unit is the
  // reviewer's sizing), read raw here. 0/absent → null (the machine's
  // un-sized state: a crisis whose detection never completed a passing
  // verify) — the same machine truth the response's submit gate reads.
  getCrisisSeverity(contributionId: string): number | null {
    const raw = this.node.getRegister(CONTRIB_NAMES.crisisSeverity(contributionId)) || 0;
    return raw > 0 ? raw : null;
  }

  getContributionStatus(contributionId: string): 'pending' | 'accepted' | 'rejected' | 'unknown' {
    if (!this.node.setContains(STATE_NAMES.contributions, contributionId)) return 'unknown';
    const status = this.node.getRegister(CONTRIB_NAMES.status(contributionId));
    return status === 1 ? 'accepted' : status === 2 ? 'rejected' : 'pending';
  }

  getContributionStepIndex(contributionId: string): number {
    return this.node.getRegister(CONTRIB_NAMES.step(contributionId)) || 0;
  }

  getVerifierStats(username: string): { total: number; upheld: number } {
    return {
      total: this.node.getRegister(CHECK_NAMES.total(username)) || 0,
      upheld: this.node.getRegister(CHECK_NAMES.upheld(username)) || 0,
    };
  }

  getContributionAppealed(contributionId: string): boolean {
    return (this.node.getRegister(CONTRIB_NAMES.appealed(contributionId)) || 0) === 1;
  }

  // The NAMED verifier assignment (targeted verification, slice #4c): the
  // known members filtered against the contribution's verifiers OR-set.
  // [] when untargeted — the count register is the targeting marker (>0 =
  // targeted; legacy submissions leave it at 0/absent).
  //
  // The member list is the traversal universe: the browser wasm exposes no
  // AM-level set enumeration (only the handler-side set readers), so the
  // client cannot list an OR-set — the server-pushed member list (the same
  // list the wizard's steps offer) filtered by setContains is the plan-
  // specified read (Task 7's knownMembers sketch).
  getDefinedVerifiers(contributionId: string, members: string[]): string[] {
    const count = this.node.getRegister(CONTRIB_NAMES.verifierCount(contributionId)) || 0;
    if (count <= 0) return [];
    return members.filter((m) => m && this.node.setContains(CONTRIB_NAMES.verifiers(contributionId), m));
  }

  getContributionStepDone(contributionId: string, stepId: string): number {
    return this.node.getPNCounter(CONTRIB_NAMES.stepDone(contributionId, stepId)) || 0;
  }

  // ---- Orientation (slice #6d, C_17) ----

  // The orientee's WINNING guide (the registry's stamp): the browser wasm
  // cannot enumerate an OR-set, so the server-pushed member list filtered by
  // setContains is the read (the same traversal getDefinedVerifiers uses) —
  // null when the member is not oriented.
  getOrientationGuide(orientee: string, members: string[]): string | null {
    for (const m of members) {
      if (m && this.node.setContains(CONTRIB_NAMES.orientedBy(orientee), m)) return m;
    }
    return null;
  }

  // The first-proven register: TRUE once the member's oriented work has been
  // proven (the verify hook's own stamp). Its UNSET read is the verify flow's
  // ride window for the payload's orientedBy ("first-proven-unset" per the
  // design — an un-oriented member simply never has a guide to ride).
  isFirstProven(member: string): boolean {
    return (this.node.getRegister(CONTRIB_NAMES.firstProven(member)) || 0) === 1;
  }

  // The panel's candidates: members minus self minus each member the
  // once-register already stamps (the first-wins read per candidate).
  eligibleOrientees(members: string[]): string[] {
    return members
      .filter((m) => m && m !== this.walletUser)
      .filter((m) => (this.node.getRegister(CONTRIB_NAMES.oriented(m)) || 0) !== 1)
      .sort();
  }

  // ---- Mentoring (slice #6l, C_3) ----

  // The pair read: TRUE when this mentor/mentee pair is declared (the
  // declare op's OR-set stamps are the machine's registry).
  isMentoring(mentor: string, mentee: string): boolean {
    return this.node.setContains(CONTRIB_NAMES.mentoring(mentor), mentee);
  }

  // The mentee's declared mentor: the browser wasm cannot enumerate an
  // OR-set, so the server-pushed member list filtered by setContains is the
  // read (the same traversal getOrientationGuide uses) — null when the
  // mentee is un-mentored. The single-mentor design means the FIRST found
  // is the one; the settle flow re-carries this name (the machine pins it).
  getMentor(mentee: string, members: string[]): string | null {
    for (const m of members) {
      if (m && this.node.setContains(CONTRIB_NAMES.mentoring(m), mentee)) return m;
    }
    return null;
  }

  // The panel's candidates: members minus self minus every member who
  // ALREADY carries a declared mentor — the single-mentor-per-mentee design
  // screened client-side (the machine's pair once-guard cannot enumerate
  // the other mentors' sets; the member scan can).
  eligibleMentees(members: string[]): string[] {
    return members
      .filter((m) => m && m !== this.walletUser)
      .filter((m) => this.getMentor(m, members) === null)
      .sort();
  }

  // ---- Acceptance (slice #6n, C_8/C_6) ----

  // The signed read: TRUE once this member's acceptance stands in the
  // claim's accepted OR-set (the once-per-signer signatures).
  isAccepted(claimId: string, member: string): boolean {
    return this.node.setContains(CONTRIB_NAMES.accepted(claimId), member);
  }

  // The acceptance registry read (the waiting lines' + the accept flow's
  // facts): the required-acceptance count (the rule's submit stamp; 0 =
  // ungated — every pre-#6n claim) and the KNOWN members whose signatures
  // stand (the browser wasm cannot enumerate an OR-set, so the server-pushed
  // member list filtered by setContains is the read — the same traversal
  // getDefinedVerifiers uses). The per-party trace is exact for the two-party
  // designs: the client enumerates members, the machine holds the truth.
  getAcceptanceState(claimId: string, members: string[]): { acceptedBy: string[]; required: number } {
    const required = this.node.getRegister(CONTRIB_NAMES.requiredAcceptCount(claimId)) || 0;
    if (required <= 0) return { acceptedBy: [], required: 0 };
    const acceptedBy = members.filter((m) => m && this.node.setContains(CONTRIB_NAMES.accepted(claimId), m));
    return { acceptedBy, required };
  }

  getCurrentRound(): number {
    return this.node.getRegister(ROUND_NAMES.current()) || 1;
  }

  getRoundStage(round: number): number {
    return this.node.getRegister(ROUND_NAMES.stage(round)) || 0;
  }

  getRctBalance(username: string): number {
    return fromRegisterUnits(this.node.getRegister(RCT_NAMES.balance(username)) || 0);
  }

  // ---- The resource system (slice #6p, C_13/C_14) ----

  // The pool level: the register accumulates PER-MILLE units (the release
  // writes toRegisterUnits(match)); the getter returns the LOGICAL value —
  // the same unit the band comparison in complete_round converts to.
  getResourcePool(): number {
    return fromRegisterUnits(this.node.getRegister(CONTRIB_NAMES.resourcePool()) || 0);
  }

  // The health band: the RAW logical integers the custodian's
  // set_health_band op stamped, with the [1,5] defaults riding the || idiom
  // (an unset register reads 0 — the same read ambiguity the complete_round
  // branch documents about a custodian-set min of 0).
  getHealthBand(): { min: number; max: number } {
    return {
      min: this.node.getRegister(CALIBRATIONS.healthMin()) || 1,
      max: this.node.getRegister(CALIBRATIONS.healthMax()) || 5,
    };
  }

  // The stall gateway's tick count (0 in-band, prev + 1 out-of-band, reset
  // on the next in-band publish).
  getHealthStall(): number {
    return this.node.getRegister(CONTRIB_NAMES.healthStall()) || 0;
  }

  getContributionRound(contributionId: string): number {
    return this.node.getRegister(CONTRIB_NAMES.contributionRound(contributionId)) || 0;
  }

  getVoteBalance(proposalId: string, username: string): number {
    // UI mirrors the handler's derived-balance math so cards and state agree.
    const mask = this.node.getRegister(TOKEN_NAMES.proposalSalient(proposalId)) || 0;
    return derivedVoteBalance(
      mask,
      // Alpha weights and dimension tallies are stored in per-mille register
      // units — divide before the balance math (mirrors the vote handler).
      (i) => fromRegisterUnits(this.node.getRegister(CALIBRATIONS.alpha(i)) || 0) || 1,
      (i) => fromRegisterUnits(this.node.getRegister(CONTRIB_NAMES.dimensionBalance(username, i)) || 0),
      this.node.getRegister(CALIBRATIONS.voteBase()) || 3,
      this.node.getRegister(CALIBRATIONS.voteCap()) || 50
    );
  }

  getProposalType(id: string): 'direct' | 'quadratic' | null {
    const type = this.node.getRegister(`proposals:${id}:type`);
    if (type === 1) return 'direct';
    if (type === 2) return 'quadratic';
    return null;
  }

  getProposalExpiry(id: string): number {
    return this.node.getRegister(`proposals:${id}:expires`) || 0;
  }

  getProposalVoteCount(proposalId: string, username: string): number {
    const mirrorSet = TOKEN_NAMES.proposalMirrorSet(proposalId);
    let voteCount = 0;
    const maxVoteCheck = 100;
    for (let i = 1; i <= maxVoteCheck; i++) {
      if (this.node.setContains(mirrorSet, TOKEN_NAMES.proposalMirrorElement(proposalId, username, i))) {
        voteCount = i;
      } else {
        break;
      }
    }
    return voteCount;
  }

  getProposalTokenUsage(proposalId: string, username: string): number {
    const voteCount = this.getProposalVoteCount(proposalId, username);
    // Cumulative quadratic cost: sum of i^2 for i=1..voteCount
    return (voteCount * (voteCount + 1) * (2 * voteCount + 1)) / 6;
  }

  getElections(): Array<{ electionId: string; candidates: string[]; isRunoff: boolean; seats: number }> {
    return Array.from(this.elections.values());
  }

  getElectionVotes(id: string): Record<string, number> {
    const election = this.elections.get(id);
    if (!election) return {};
    const votes: Record<string, number> = {};
    for (const candidate of election.candidates) {
      votes[candidate] = this.node.getPNCounter(ELECTION_NAMES.candVotes(id, candidate)) || 0;
    }
    return votes;
  }

  getElectionExpiry(id: string): number {
    return this.node.getRegister(ELECTION_NAMES.expires(id)) || 0;
  }

  getElectionFinalized(id: string): number {
    return this.node.getRegister(ELECTION_NAMES.finalized(id)) || 0;
  }

  hasBallot(id: string): boolean {
    return this.node.setContains(ELECTION_NAMES.ballots(id), this.walletUser);
  }

  getRunoffUsage(id: string): number {
    let used = 0;
    for (let i = 1; i <= 100; i++) {
      if (this.node.setContains(ELECTION_NAMES.mirrorSet(id), ELECTION_NAMES.mirrorElement(id, this.walletUser, i))) {
        used = i;
      } else {
        break;
      }
    }
    return (used * (used + 1) * (2 * used + 1)) / 6;
  }

  getNodeTimeMs(): number {
    return this.node.getRegister('time_now') || Date.now();
  }

  setTime(nowMs: number) {
    this.node.setRegister('time_now', nowMs);
  }

  destroy() {
    try { this.signingKey.destroy(); } catch { /* ignore */ }
    try { this.node.destroy(); } catch { /* ignore */ }
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let result = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    result += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(result);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
