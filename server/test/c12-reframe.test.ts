// C_12 Hanged Man (slice #6m) — the reframe claim: a claim whose PAYING side
// is the machine's decision state. The filer ties a REAL proposal; the submit
// handler snapshots the proposal's decision (the summed option-vote counters
// + the leading option's index, read with the execute handler's own idiom);
// the final verify RECOMPUTES the decision and pays the filer's C_12 tally
// only when the SNAPSHOT'S LEADER FLIPPED (the strong form — a vote anywhere
// is noise, the decision's direction is the bar). No $RES moves (the
// classification dim pays no bounty; the tally is the sole write).
import { HandlerState, HandlerOperation } from 'crabs-wasm';
import {
  DIMENSIONS,
  SCHEMA_VERSION,
  SCHEMAS,
  STATUS_ACCEPTED,
  dimensionDeltaFor,
  fromRegisterUnits,
  paymentFor,
} from '../../shared/src/contribution';
import {
  makeCreateProposalHandler,
  makeSettleContributionHandler,
  makeSubmitContributionHandler,
  makeVerifyContributionHandler,
  makeVoteHandler,
} from '../../shared/src/handlers';
import {
  CHECK_NAMES,
  CONTRIB_NAMES,
  RECIP_NAMES,
  RES_NAMES,
  STATE_NAMES,
  TOKEN_NAMES,
} from '../../shared/src/policies';
import {
  ContributionPayload,
  ProposalPayload,
  SettleContributionPayload,
  VerifyContributionPayload,
  VotePayload,
} from '../../shared/src/types';

// The mock surface mirrors c9-discovery.test.ts (real handlers, real register
// ids, so every arc's writes are handler-stamped).
class MockNode {
  orSets = new Set<string>();
  registers = new Map<string, number>();
  pnCounters = new Map<string, number>();

  addORSet(name: string) {
    if (this.orSets.has(name)) throw new Error('duplicate_operation');
    this.orSets.add(name);
  }
  addRegister(name: string, initial = 0) {
    if (this.registers.has(name)) throw new Error('duplicate_operation');
    this.registers.set(name, initial);
  }
  addPNCounter(name: string) {
    if (this.pnCounters.has(name)) throw new Error('duplicate_operation');
    this.pnCounters.set(name, 0);
  }
  addOneShotSet(name: string) {
    if (this.orSets.has(name)) throw new Error('duplicate_operation');
    this.orSets.add(name);
  }
}

class MockState implements HandlerState {
  private sets = new Map<string, Set<string>>();
  private setTags = new Map<string, Map<string, string>>();
  private registers = new Map<string, number>();
  private pnCounters = new Map<string, number>();
  private node: MockNode;

  constructor(node: MockNode) {
    this.node = node;
  }

  private ensureSet(name: string) {
    if (!this.sets.has(name)) {
      this.sets.set(name, new Set());
      this.setTags.set(name, new Map());
    }
  }

  incrementCounter(): void { throw new Error('not implemented'); }
  incrementPNCounter(name: string, delta = 1): void {
    this.pnCounters.set(name, (this.pnCounters.get(name) || 0) + delta);
  }
  decrementPNCounter(name: string, delta = 1): void {
    this.pnCounters.set(name, (this.pnCounters.get(name) || 0) - delta);
  }
  setRegister(name: string, value: number, _nodeId?: string): void {
    this.registers.set(name, value);
  }
  setRegisterBytes(): void { throw new Error('not implemented'); }
  getResource(): number { throw new Error('not implemented'); }
  adjustResource(): void { throw new Error('not implemented'); }
  getRegisterBytes(): Uint8Array { throw new Error('not implemented'); }
  getSetSize(name: string): number {
    return this.sets.has(name) ? this.sets.get(name)!.size : 0;
  }
  getSetElements(name: string): string[] {
    return Array.from(this.sets.get(name) ?? []).sort();
  }
  getSetTags(name: string, element: string): string[] {
    return this.setContains(name, element) ? [this.setTags.get(name)?.get(element) ?? ''] : [];
  }
  setAdd(name: string, element: string, tag = element): void {
    this.ensureSet(name);
    // Real CRABS dedupes OR-Set adds by TAG: a reused tag silently drops the
    // earlier element (the documented rule above the explanation records). The
    // mock mirrors it, so a tag-collision regression fails HERE, not on a real
    // replica.
    for (const [priorElement, priorTag] of this.setTags.get(name) ?? []) {
      if (priorTag === tag && priorElement !== element) {
        this.sets.get(name)!.delete(priorElement);
        this.setTags.get(name)!.delete(priorElement);
      }
    }
    this.sets.get(name)!.add(element);
    this.setTags.get(name)!.set(element, tag);
  }
  setRemove(name: string, element: string): void {
    this.ensureSet(name);
    this.sets.get(name)!.delete(element);
    this.setTags.get(name)!.delete(element);
  }
  flagSet(): void { throw new Error('not implemented'); }
  getCounter(): number { return 0; }
  getPNCounter(name: string): number {
    return this.pnCounters.get(name) || 0;
  }
  getRegister(name: string): number {
    return this.registers.get(name) ?? this.node.registers.get(name) ?? 0;
  }
  setContains(name: string, element: string): boolean {
    return this.sets.has(name) && this.sets.get(name)!.has(element);
  }
}

const GOOD_REF = { hash: 'a'.repeat(64), uri: 'content://' + 'b'.repeat(64), mediaType: 'text/plain', size: 3 };

function makeOp(type: string, signerId: string, payload: object): HandlerOperation {
  return {
    type,
    signerId,
    nodeId: 'browser',
    payload: JSON.stringify(payload),
    resources: [],
  };
}

function reframeProposalPayload(proposalId: string, options: string[] = ['Water', 'Fire']): ProposalPayload {
  return {
    proposalId,
    title: 'Which element drives the round',
    description: 'the live decision the reframe targets',
    proposalType: 'direct',
    options,
    expiresAt: 1000 + 60_000,
  };
}

function submitOp(payload: Partial<ContributionPayload>): ContributionPayload {
  return {
    contributionId: 'c-reframe',
    dims: { '12': 1 },
    summary: 'reframed the funding question onto the other option',
    evidenceRef: GOOD_REF,
    schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as ContributionPayload;
}

function reframeClaimOp(payload: Partial<ContributionPayload>): ContributionPayload {
  return submitOp({ verifiers: ['carol'], ...payload } as Partial<ContributionPayload>);
}

function verifyOp(signer: string, payload: Partial<VerifyContributionPayload>): HandlerOperation {
  return makeOp('verify_contribution', signer, {
    contributionId: 'c-reframe', submitter: 'alice', dims: { '12': 1 }, stepId: 'verify',
    pass: true, reason: 'the decision moved', schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as VerifyContributionPayload);
}

function settleOp(signer: string, payload: Partial<SettleContributionPayload>): HandlerOperation {
  return makeOp('settle_contribution', signer, {
    contributionId: 'c-reframe', submitter: 'alice', reason: 'the reframe landed',
    ...payload,
  } as SettleContributionPayload);
}

// The reframe arc's shared fixture: the proposal ops so every snapshot/gate
// read lands on REAL machine state (the vote handler's own tally writes), plus
// the reframe claim's walk.
function arc(): {
  node: MockNode; state: MockState;
  createProposal: (proposalId: string, options?: string[]) => number;
  vote: (voter: string, proposalId: string, choice: number) => number;
  submit: (state: HandlerState, op: HandlerOperation) => number;
  verify: (state: HandlerState, op: HandlerOperation) => number;
  settle: (state: HandlerState, op: HandlerOperation) => number;
  tally: (username: string, dimIndex: number) => number;
  res: (username: string) => number;
} {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob', 'carol', 'dave']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  const create = makeCreateProposalHandler(node, { getTimeMs: () => 1000 });
  const vote = makeVoteHandler({ getTimeMs: () => 1000 });
  const submit = makeSubmitContributionHandler(node, { getTimeMs: () => 2000 });
  const verify = makeVerifyContributionHandler(node, { getTimeMs: () => 3000 });
  const settle = makeSettleContributionHandler(node, { getTimeMs: () => 4000 });
  return {
    node, state,
    createProposal: (id, options) => create(state, makeOp('create_proposal', 'alice', reframeProposalPayload(id, options))),
    vote: (voter, id, choice) => vote(state, makeOp('vote', voter, { proposalId: id, choice } as VotePayload)),
    submit, verify, settle,
    tally: (username, dimIndex) => fromRegisterUnits(state.getRegister(CONTRIB_NAMES.dimensionBalance(username, dimIndex))),
    res: (username) => fromRegisterUnits(state.getRegister(RES_NAMES.balance(username))),
  };
}

describe('the C_12 schema is wired (the reframe claim, slice #6m)', () => {
  // Contracts:
  // W-12-A: SCHEMAS.get(12) holds the SINGLE-verify walk — submit → verify →
  //        settle (the reframe is one decisive act; one named gate).
  // W-12-B: the dim is implemented AND pickable; the match rule is the generic
  //        1; the dim pays NO $RES bounty (the classification rule).
  it('W-12-A. SCHEMAS.get(12) holds submit/verify/settle; one plain single-count check', () => {
    const schema = SCHEMAS.get(12);
    expect(schema).toBeDefined();
    expect(schema!.schemaVersion).toBe(SCHEMA_VERSION);
    expect(schema!.steps.map((s) => s.stepId)).toEqual(['submit', 'verify', 'settle']);
    const verify = schema!.steps[1];
    expect(verify.op).toBe('verify_contribution');
    expect(verify.requirement).toEqual({ mode: 'single', count: 1 });
    expect(verify.actors).toEqual(['verifier']);
    expect(schema!.steps[2].op).toBe('settle_contribution');
  });

  it('W-12-B. the dim is implemented AND pickable; the match rule is the generic 1; no $RES bounty', () => {
    expect(DIMENSIONS[12].implemented).toBe(true);
    expect(DIMENSIONS[12].pickable).toBe(true);
    expect(dimensionDeltaFor(12, 1)).toBe(1);
    expect(paymentFor(12, 1)).toBe(0);
  });
});

describe('C_12 submit: the tie is REQUIRED and the decision is snapshotted', () => {
  // Contracts:
  // S-12-A: a real proposal with an existing leader submits → 0; the snapshot
  //        stamps exactly: the reframedTie OR-set carries the proposal, the
  //        reframeTotal register the summed option counters, reframeLeader
  //        the leading INDEX + 1 (the winner-register idiom: 0 = none).
  // S-12-B: a ZERO-VOTE proposal submits → 0; the snapshot is honest all-zero:
  //        total 0, the leader register stays UNSET (0).
  // S-12-C: a TIE-SHOT idiom pin — on counts [2,2] the leader is option 0
  //        (the strict-greater read, the execute handler's own idiom; no
  //        first-max-index off-by-one).
  // S-12-D: a nonexistent proposal → -1; an ABSENT proposalId → -1 (the tie
  //        is REQUIRED — a reframe without a decision is noise). All-or-
  //        nothing: nothing exists after either rejection.
  it('S-12-A. a voted proposal submits and stamps the snapshot: tie set, total, leader+1', () => {
    const h = arc();
    expect(h.createProposal('p-ref')).toBe(0);
    expect(h.vote('bob', 'p-ref', 0)).toBe(0);
    expect(h.vote('carol', 'p-ref', 1)).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-ref' })))).toBe(0);
    expect(h.state.setContains(STATE_NAMES.contributions, 'c-reframe')).toBe(true);
    expect(h.state.setContains(CONTRIB_NAMES.reframedTie('c-reframe'), 'p-ref')).toBe(true);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeTotal('c-reframe'))).toBe(2);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeLeader('c-reframe'))).toBe(1); // option 0 leads → index+1
  });

  it('S-12-B. a zero-vote proposal submits; the snapshot is all-zero and the leader register stays unset', () => {
    const h = arc();
    expect(h.createProposal('p-zero')).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-zero' })))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeTotal('c-reframe'))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeLeader('c-reframe'))).toBe(0); // 0 = no leader yet
    expect(h.state.setContains(CONTRIB_NAMES.reframedTie('c-reframe'), 'p-zero')).toBe(true);
  });

  it('S-12-C. the leader idiom is the execute handler\'s strict-greater read — a tie leads with option 0', () => {
    const h = arc();
    expect(h.createProposal('p-tie')).toBe(0);
    expect(h.vote('alice', 'p-tie', 1)).toBe(0);
    expect(h.vote('bob', 'p-tie', 1)).toBe(0);
    expect(h.vote('carol', 'p-tie', 0)).toBe(0);
    expect(h.vote('dave', 'p-tie', 0)).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-tie' })))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeTotal('c-reframe'))).toBe(4);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeLeader('c-reframe'))).toBe(1); // the LOWEST max index wins
  });

  it('S-12-D. a nonexistent tie is rejected (-1); a missing proposalId is rejected (-1) — nothing exists after', () => {
    const h = arc();
    expect(h.createProposal('p-real')).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-ghost' })))).toBe(-1);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', {
      ...reframeClaimOp({ contributionId: 'c-no-tie' }), contributionId: 'c-no-tie', proposalId: undefined,
    }))).toBe(-1);
    expect(h.state.setContains(STATE_NAMES.contributions, 'c-reframe')).toBe(false);
    expect(h.state.setContains(STATE_NAMES.contributions, 'c-no-tie')).toBe(false);
    expect(h.state.getSetElements(STATE_NAMES.contributions)).toEqual([]);
  });
});

describe('C_12 verify: the gate reads the snapshot\'s leader delta', () => {
  // Contracts (the spec's H-A/H-B):
  // V-12-A (H-A): the happy arc — the leader flips AFTER the snapshot → the
  //        final verify passes; the FILER's C_12 tally gains match × alpha ×
  //        harm EXACTLY ONCE; NO $RES moves anywhere (the tally is the sole
  //        write; the settle pays nothing).
  // V-12-B (H-B): the leader HOLDS (votes arrive, direction unchanged) → -1
  //        all-or-nothing: no per-check credit, no step move, no tally.
  it('V-12-A. the flip arc: the tally fires once at the completing verify, no $RES', () => {
    const h = arc();
    expect(h.createProposal('p-ref')).toBe(0);
    expect(h.vote('bob', 'p-ref', 0)).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-ref' })))).toBe(0);
    // The snapshot stands mid-flight (bob's 1 vote, leader option 0).
    expect(h.state.getRegister(CONTRIB_NAMES.reframeTotal('c-reframe'))).toBe(1);
    // THE FLIP: two fresh votes move the leader to option 1.
    expect(h.vote('carol', 'p-ref', 1)).toBe(0);
    expect(h.vote('dave', 'p-ref', 1)).toBe(0);
    // The honest re-carry rides the completing verify (the store's spread).
    expect(h.verify(h.state, verifyOp('carol', { proposalId: 'p-ref' }))).toBe(0);
    expect(h.tally('alice', 12)).toBe(1);
    // The $RES invariant: the classification dim pays no bounty, no bonus;
    // the verifier carries EXACTLY the standing +2 per check.
    expect(h.res('alice')).toBe(0);
    expect(h.res('carol')).toBe(2);
    expect(h.state.getRegister(CHECK_NAMES.total('carol'))).toBe(1);
    // The settle: the lifecycle closes; no further payment.
    expect(h.settle(h.state, settleOp('alice', { dims: { '12': 1 }, schemaVersion: SCHEMA_VERSION }))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-reframe'))).toBe(STATUS_ACCEPTED);
    expect(h.res('alice')).toBe(0);
    // The explanation record: the completing verify's payments stay {} (no
    // bounty, no bonus rode the C_12 claim).
    const records = h.state.getSetElements(CONTRIB_NAMES.explanations('c-reframe')).map((r) => JSON.parse(r));
    const finalRecord = records.find((r) => r.stepId === 'verify');
    expect(finalRecord.payments).toEqual({});
    // The reciprocity record: the single gate walked once.
    expect(h.state.setContains(RECIP_NAMES.verifiedBy('alice'), 'carol')).toBe(true);
  });

  it('V-12-B. the no-flip arc: votes for the SAME leader reject (-1) with nothing moved', () => {
    const h = arc();
    expect(h.createProposal('p-ref')).toBe(0);
    expect(h.vote('bob', 'p-ref', 0)).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-ref' })))).toBe(0);
    // Movement WITHOUT a flip: the same leader only gains.
    expect(h.vote('carol', 'p-ref', 0)).toBe(0);
    expect(h.verify(h.state, verifyOp('carol', { proposalId: 'p-ref' }))).toBe(-1);
    // ALL-OR-NOTHING: the gate exits before ANY write — no per-check credit,
    // no accuracy, no guard set, no step move, no tally.
    expect(h.res('carol')).toBe(0);
    expect(h.state.getRegister(CHECK_NAMES.total('carol'))).toBe(0);
    expect(h.state.setContains(RECIP_NAMES.verifiedBy('alice'), 'carol')).toBe(false);
    expect(h.state.getPNCounter(CONTRIB_NAMES.stepDone('c-reframe', 'verify'))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-reframe'))).toBe(0); // pending
    expect(h.tally('alice', 12)).toBe(0);
  });
});

describe('C_12 verify gate: the re-carry pin and the zero-vote contracts', () => {
  // Contracts:
  // V-12-C (H-D): the re-carry is NOT trusted — a payload re-pointed at a
  //        DIFFERENT proposal (even one whose leader genuinely flipped) is a
  //        forged tie: -1, all-or-nothing. An ABSENT re-carry is forged too
  //        (the tie is REQUIRED — unlike C_9's optional shape).
  // V-12-D (H-E): a ZERO-VOTE snapshot whose decision never moved → -1 (the
  //        delta is impossible — sitting in a pause earns nothing).
  // V-12-E (the H-E resolution): a ZERO-VOTE snapshot whose votes arrive
  //        LATER — the leader DOES flip, from none to a set leader with ≥1
  //        vote — is a genuine reframe: the gate PASSES and the tally fires.
  it('V-12-C. a forged re-carry (a different proposal, or an absent id) is rejected with nothing moved', () => {
    const h = arc();
    expect(h.createProposal('p-other')).toBe(0);
    expect(h.createProposal('p-ref')).toBe(0);
    // p-other carries a GENUINE flipped leader of its own (bob's vote mints
    // one there) — the delta is real on THAT proposal, and the pin must
    // still reject the re-point.
    expect(h.vote('bob', 'p-other', 1)).toBe(0);
    // The TIED proposal's honest snapshot: two tied votes mint leader 0.
    expect(h.vote('bob', 'p-ref', 1)).toBe(0);
    expect(h.vote('dave', 'p-ref', 0)).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-ref' })))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeLeader('c-reframe'))).toBe(1);
    // A pass re-carried onto p-other (a DIFFERENT proposal, one with a real
    // leader-delta of its own): forged — the submit stamps referee.
    expect(h.verify(h.state, verifyOp('carol', { proposalId: 'p-other' }))).toBe(-1);
    // The honest re-carry then walks the gate: the claim's own tie + a real
    // post-submit flip (alice's vote moves the leader to option 1).
    expect(h.vote('alice', 'p-ref', 1)).toBe(0);
    expect(h.verify(h.state, verifyOp('carol', { proposalId: 'p-ref' }))).toBe(0);
    expect(h.tally('alice', 12)).toBe(1);
    // The ABSENT re-carry (a no-tie verify payload) on a tie-required claim.
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', {
      ...reframeClaimOp({ proposalId: 'p-ref', contributionId: 'c-plain' }), contributionId: 'c-plain',
    }))).toBe(0);
    expect(h.state.setContains(CONTRIB_NAMES.reframedTie('c-plain'), 'p-ref')).toBe(true);
    expect(h.verify(h.state, verifyOp('bob', { contributionId: 'c-plain', proposalId: undefined }))).toBe(-1);
    expect(h.state.getPNCounter(CONTRIB_NAMES.stepDone('c-plain', 'verify'))).toBe(0);
    expect(h.tally('alice', 12)).toBe(1); // only c-reframe's gate ever paid
  });

  it('V-12-D. a zero-vote snapshot that never moves verifies -1 (the pause earns nothing)', () => {
    const h = arc();
    expect(h.createProposal('p-zero')).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-zero' })))).toBe(0);
    expect(h.verify(h.state, verifyOp('carol', { proposalId: 'p-zero' }))).toBe(-1);
    expect(h.res('carol')).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-reframe'))).toBe(0);
    expect(h.tally('alice', 12)).toBe(0);
    // The snapshot registers stand honest: total 0, leader unset.
    expect(h.state.getRegister(CONTRIB_NAMES.reframeTotal('c-reframe'))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.reframeLeader('c-reframe'))).toBe(0);
  });

  it('V-12-E. a zero-vote snapshot whose votes arrive LATER (leader none → set with ≥1 vote) IS a flip: the gate passes', () => {
    const h = arc();
    expect(h.createProposal('p-zero2')).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', reframeClaimOp({ proposalId: 'p-zero2' })))).toBe(0);
    // The decision LIVES after the snapshot: two votes mint a leader at
    // option 1 — the delta from NONE is exactly the strong form's edge.
    expect(h.vote('bob', 'p-zero2', 1)).toBe(0);
    expect(h.vote('carol', 'p-zero2', 1)).toBe(0);
    expect(h.verify(h.state, verifyOp('carol', { proposalId: 'p-zero2' }))).toBe(0);
    expect(h.tally('alice', 12)).toBe(1);
    expect(h.res('alice')).toBe(0);
    // The no-votes-since counterexample holds beside it: a single later vote
    // would mint the leader too, but ZERO later movement stays the pause.
    expect(h.createProposal('p-zero3')).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', {
      ...reframeClaimOp({ proposalId: 'p-zero3', contributionId: 'c-zero3' }), contributionId: 'c-zero3',
    }))).toBe(0);
    expect(h.verify(h.state, verifyOp('dave', { contributionId: 'c-zero3', proposalId: 'p-zero3' }))).toBe(-1);
    expect(h.tally('alice', 12)).toBe(1); // unchanged: the second claim paid nothing
  });
});
