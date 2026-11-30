// Slice #6n — the multi-party pair (C_8 Strength + C_6 Lovers), sharing ONE
// generic acceptance op. The contracts under test (the spec's M-A..M-E):
//   M-A  the accept_claim op gates: a REGISTERED PARTY only (the submit-stamped
//        claimParties set), never twice per signer, never on a terminal claim,
//        never on a nonexistent claim, never on a forged re-carry — and it
//        pays nobody (the machine's own numeric registry: acceptCount
//        increments, the accepted OR-set carries the signer-tagged element).
//   M-B  the C_8 arc: the resolution → the named reviewer's SIZING verify (the
//        register stamps RAW) → the parties' acceptances → the settle → the
//        resolver's severity-scaled C_8 tally ONCE at settle (never at verify);
//        the settle WITHOUT both acceptances dies all-or-nothing.
//   M-C  the C_6 arc: the joint filing → the CO-AUTHOR's acceptance (the filer
//        never accepts their own) → the pinned jointWith re-carry at verify →
//        the settle splits matched credit EVENLY between the two builders.
//   M-D  pre-#6n dims are byte-green: no acceptance requirement rides any
//        other claim — the settle walks unchanged.
//   M-E  the $RES invariant: the whole multi-party world moves no money to
//        filers/resolvers/party/accepters — tallies are the sole writer; only
//        the standing verifier per-check credit (+2) ever pays.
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
  makeAcceptClaimHandler,
  makeSettleContributionHandler,
  makeSubmitContributionHandler,
  makeVerifyContributionHandler,
} from '../../shared/src/handlers';
import {
  CHECK_NAMES,
  CONTRIB_NAMES,
  RECIP_NAMES,
  RES_NAMES,
  STATE_NAMES,
} from '../../shared/src/policies';
import {
  AcceptClaimPayload,
  ContributionPayload,
  SettleContributionPayload,
  VerifyContributionPayload,
} from '../../shared/src/types';

// The mock surface mirrors c12-reframe.test.ts (real handlers, real register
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

// C_8's resolution claim: the RESOLVER dave files, naming the two disputants
// (carol + eve) and the single neutral reviewer (bob — the targeted verify's
// exact count 1).
function resolutionClaimOp(payload: Partial<ContributionPayload>): ContributionPayload {
  return {
    contributionId: 'c-dispute',
    dims: { '8': 1 },
    summary: 'resolving the carol-eve dispute',
    evidenceRef: GOOD_REF,
    schemaVersion: SCHEMA_VERSION,
    verifiers: ['bob'],
    partyA: 'carol',
    partyB: 'eve',
    ...payload,
  } as ContributionPayload;
}

// C_6's joint build: the filer bob, the co-author carol, the reviewer gina.
function jointClaimOp(payload: Partial<ContributionPayload>): ContributionPayload {
  return {
    contributionId: 'c-joint',
    dims: { '6': 1 },
    summary: 'the bob-carol joint build',
    evidenceRef: GOOD_REF,
    schemaVersion: SCHEMA_VERSION,
    verifiers: ['gina'],
    jointWith: 'carol',
    ...payload,
  } as ContributionPayload;
}

function verifyOp(signer: string, payload: Partial<VerifyContributionPayload>): HandlerOperation {
  return makeOp('verify_contribution', signer, {
    contributionId: 'c-dispute', submitter: 'dave', dims: { '8': 1 }, stepId: 'verify',
    pass: true, reason: 'the resolution sizes the dispute', schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as VerifyContributionPayload);
}

function jointVerifyOp(signer: string, payload: Partial<VerifyContributionPayload>): HandlerOperation {
  return makeOp('verify_contribution', signer, {
    contributionId: 'c-joint', submitter: 'bob', dims: { '6': 1 }, stepId: 'verify',
    pass: true, reason: 'the joint build checks out', schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as VerifyContributionPayload);
}

function settleOp(signer: string, payload: Partial<SettleContributionPayload>): HandlerOperation {
  return makeOp('settle_contribution', signer, {
    contributionId: 'c-dispute', submitter: 'dave', reason: 'accepting the resolution',
    dims: { '8': 1 }, schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as SettleContributionPayload);
}

function jointSettleOp(signer: string, payload: Partial<SettleContributionPayload>): HandlerOperation {
  return makeOp('settle_contribution', signer, {
    contributionId: 'c-joint', submitter: 'bob', reason: 'accepting the joint build',
    dims: { '6': 1 }, schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as SettleContributionPayload);
}

function acceptOp(signer: string, payload: Partial<AcceptClaimPayload>): HandlerOperation {
  return makeOp('accept_claim', signer, { claimId: 'c-dispute', ...payload } as AcceptClaimPayload);
}

// The multi-party arc's shared fixture: real handlers over real register ids.
function arc(): {
  node: MockNode; state: MockState;
  submit: (state: HandlerState, op: HandlerOperation) => number;
  verify: (state: HandlerState, op: HandlerOperation) => number;
  settle: (state: HandlerState, op: HandlerOperation) => number;
  accept: (state: HandlerState, op: HandlerOperation) => number;
  tally: (username: string, dimIndex: number) => number;
  res: (username: string) => number;
} {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob', 'carol', 'dave', 'eve', 'gina']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  const submit = makeSubmitContributionHandler(node, { getTimeMs: () => 1000 });
  const verify = makeVerifyContributionHandler(node, { getTimeMs: () => 2000 });
  const settle = makeSettleContributionHandler(node, { getTimeMs: () => 3000 });
  const accept = makeAcceptClaimHandler(node, { getTimeMs: () => 2500 });
  return {
    node, state, submit, verify, settle, accept,
    tally: (username, dimIndex) => fromRegisterUnits(state.getRegister(CONTRIB_NAMES.dimensionBalance(username, dimIndex))),
    res: (username) => fromRegisterUnits(state.getRegister(RES_NAMES.balance(username))),
  };
}

describe('the multi-party schema wiring (slice #6n: C_8 + C_6)', () => {
  // Contracts:
  // W-n-A: SCHEMAS.get(8) and SCHEMAS.get(6) hold the single-verify walk —
  //        submit → verify → settle (the resolution and the joint build are
  //        one decisive act each, one named gate).
  // W-n-B: both dims are implemented AND pickable; the match rule is the
  //        generic 1; NEITHER pays a $RES bounty (the classification rule —
  //        this is what keeps the verify handler from ever touching these
  //        dims: the credit's sole site is the settle branch).
  it('W-n-A. SCHEMAS.get(8) and SCHEMAS.get(6) hold submit/verify/settle; one plain single-count check', () => {
    for (const dim of [8, 6]) {
      const schema = SCHEMAS.get(dim);
      expect(schema).toBeDefined();
      expect(schema!.schemaVersion).toBe(SCHEMA_VERSION);
      expect(schema!.steps.map((s) => s.stepId)).toEqual(['submit', 'verify', 'settle']);
      const verify = schema!.steps[1];
      expect(verify.op).toBe('verify_contribution');
      expect(verify.requirement).toEqual({ mode: 'single', count: 1 });
      expect(schema!.steps[2].op).toBe('settle_contribution');
    }
  });

  it('W-n-B. both dims are implemented AND pickable; no bounty — the tally rides the settle branch only', () => {
    expect(DIMENSIONS[8].implemented).toBe(true);
    expect(DIMENSIONS[8].pickable).toBe(true);
    expect(DIMENSIONS[6].implemented).toBe(true);
    expect(DIMENSIONS[6].pickable).toBe(true);
    expect(dimensionDeltaFor(8, 1)).toBe(1);
    expect(dimensionDeltaFor(6, 1)).toBe(1);
    expect(paymentFor(8, 1)).toBe(0);
    expect(paymentFor(6, 1)).toBe(0);
  });
});

describe('M-A: the accept_claim op (the ONE generic acceptance gate)', () => {
  // Contracts:
  // M-A-1: a registered party accepts → 0; the accepted OR-set carries the
  //        signer, the numeric acceptCount register increments (the settle
  //        gate's machine read — handlers cannot count OR-set elements), and
  //        the explanation record exists (every decision emits one).
  // M-A-2: a NON-party member → -1 all-or-nothing (no set element, no count);
  //        a second accept by the SAME party → -1 (the once-per-signer gate);
  //        a nonexistent claim → -1; a forged submitter re-carry → -1.
  // M-A-3: a TERMINAL claim accepts nobody (status 1 — the accepted settle
  //        closes the door; only a pending/appealed claim still takes
  //        signatures).
  // M-A-4: accepting PAYS NOBODY — the op is a signature, not a wage.
  it('M-A-1. a party accepts: the set carries the signer, the count increments, the record exists', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    expect(h.accept(h.state, acceptOp('carol', {}))).toBe(0);
    expect(h.state.setContains(CONTRIB_NAMES.accepted('c-dispute'), 'carol')).toBe(true);
    expect(h.state.getRegister(CONTRIB_NAMES.acceptCount('c-dispute'))).toBe(1);
    const records = h.state.getSetElements(CONTRIB_NAMES.explanations('c-dispute')).map((r) => JSON.parse(r));
    expect(records.some((r) => r.accepter === 'carol' && r.claimId === 'c-dispute')).toBe(true);
    expect(h.accept(h.state, acceptOp('eve', {}))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.acceptCount('c-dispute'))).toBe(2);
  });

  it('M-A-2. a non-party, a repeat signer, a ghost claim, and a forged re-carry all die with nothing moved', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    // A member OUTSIDE the submit-stamped claimParties set: -1, all-or-nothing.
    expect(h.accept(h.state, acceptOp('alice', {}))).toBe(-1);
    expect(h.state.setContains(CONTRIB_NAMES.accepted('c-dispute'), 'alice')).toBe(false);
    expect(h.state.getRegister(CONTRIB_NAMES.acceptCount('c-dispute'))).toBe(0);
    // The once-per-signer gate: carol's SECOND accept is refused.
    expect(h.accept(h.state, acceptOp('carol', {}))).toBe(0);
    expect(h.accept(h.state, acceptOp('carol', {}))).toBe(-1);
    expect(h.state.getRegister(CONTRIB_NAMES.acceptCount('c-dispute'))).toBe(1);
    // A nonexistent claim: -1.
    expect(h.accept(h.state, acceptOp('alice', { claimId: 'c-ghost' }))).toBe(-1);
    // A forged re-carry (the payload names someone the owner set never stamped):
    expect(h.accept(h.state, acceptOp('carol', { claimId: 'c-ghost2', submitter: 'eve' }))).toBe(-1);
    expect(h.state.getRegister(CONTRIB_NAMES.acceptCount('c-dispute'))).toBe(1);
  });

  it('M-A-3. an accepted (terminal) claim takes no further signatures', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    expect(h.verify(h.state, verifyOp('bob', { severity: 3 }))).toBe(0);
    expect(h.accept(h.state, acceptOp('carol', {}))).toBe(0);
    expect(h.accept(h.state, acceptOp('eve', {}))).toBe(0);
    expect(h.settle(h.state, settleOp('dave', {}))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-dispute'))).toBe(STATUS_ACCEPTED);
    expect(h.accept(h.state, acceptOp('alice', { claimId: 'c-dispute' }))).toBe(-1);
  });

  it('M-A-4. the accept op pays nobody; the parties stand at zero through their signatures', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    expect(h.accept(h.state, acceptOp('carol', {}))).toBe(0);
    expect(h.accept(h.state, acceptOp('eve', {}))).toBe(0);
    expect(h.res('carol')).toBe(0);
    expect(h.res('eve')).toBe(0);
    expect(h.res('dave')).toBe(0);
    expect(h.tally('carol', 8)).toBe(0);
    expect(h.tally('eve', 8)).toBe(0);
  });
});

describe('M-B: the C_8 resolution arc', () => {
  // Contracts:
  // M-B-1: the submit stamps the parties machinery — claimParties carries BOTH
  //        disputants (the accept op reads this ONE set), resolutionParties
  //        the same pair (the verify belt), and the required-acceptance count
  //        is 2 (both parties sign before the settle gate opens).
  // M-B-2: the reviewer must SIZE the dispute — a pass without the severity
  //        is -1 all-or-nothing; the sized pass stamps the RAW register and
  //        credits NOTHING at verify (the tally-timing shift: the C_8 tally's
  //        sole site is the settle branch).
  // M-B-3: the reviewer-is-a-party belt — a named reviewer who IS a disputant
  //        is refused at the verify gate (the targeted pick's client screen
  //        is only ever a screen).
  // M-B-4: the settle WITHOUT both acceptances is -1 all-or-nothing (no
  //        stepDone, no status move, no tally); with both, the resolver's
  //        C_8 gains match × alpha × (severity × 0.5) EXACTLY ONCE.
  it('M-B-1. the submit stamps both parties, the shared accept set, and the required count 2', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    expect(h.state.setContains(CONTRIB_NAMES.claimParties('c-dispute'), 'carol')).toBe(true);
    expect(h.state.setContains(CONTRIB_NAMES.claimParties('c-dispute'), 'eve')).toBe(true);
    expect(h.state.getSetSize(CONTRIB_NAMES.claimParties('c-dispute'))).toBe(2);
    expect(h.state.setContains(CONTRIB_NAMES.resolutionParties('c-dispute'), 'carol')).toBe(true);
    expect(h.state.setContains(CONTRIB_NAMES.resolutionParties('c-dispute'), 'eve')).toBe(true);
    expect(h.state.getRegister(CONTRIB_NAMES.requiredAcceptCount('c-dispute'))).toBe(2);
  });

  it('M-B-2. a pass without the severity is refused; the sized pass stamps the register and pays no tally', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    // A severity-less pass: the gate refuses, all-or-nothing (bob's own
    // per-check credit never fires either).
    expect(h.verify(h.state, verifyOp('bob', { severity: undefined }))).toBe(-1);
    expect(h.res('bob')).toBe(0);
    expect(h.state.getPNCounter(CONTRIB_NAMES.stepDone('c-dispute', 'verify'))).toBe(0);
    // The SIZED pass: the register stamps RAW (3), the filer earns NOTHING.
    expect(h.verify(h.state, verifyOp('bob', { severity: 3 }))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.resolutionSeverity('c-dispute'))).toBe(3);
    expect(h.tally('dave', 8)).toBe(0);
    expect(h.res('bob')).toBe(2); // the standing per-check credit only
  });

  it('M-B-3. the reviewer-is-a-party belt: a named reviewer who is a disputant verifies -1', () => {
    const h = arc();
    // The submit names CAROL (a disputant) as the reviewer — the machine gate
    // (not a UI screen) must refuse her check.
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({ verifiers: ['carol'] })))).toBe(0);
    const partyOp = makeOp('verify_contribution', 'carol', {
      contributionId: 'c-dispute', submitter: 'dave', dims: { '8': 1 }, stepId: 'verify',
      pass: true, reason: 'sizing my own dispute', schemaVersion: SCHEMA_VERSION, severity: 4,
    } as VerifyContributionPayload);
    expect(h.verify(h.state, partyOp)).toBe(-1);
    // ALL-OR-NOTHING: no per-check credit, no guard set, no step move, no stamp.
    expect(h.res('carol')).toBe(0);
    expect(h.state.getPNCounter(CONTRIB_NAMES.stepDone('c-dispute', 'verify'))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.resolutionSeverity('c-dispute'))).toBe(0);
    expect(h.state.setContains(RECIP_NAMES.verifiedBy('dave'), 'carol')).toBe(false);
  });

  it('M-B-4. the settle without both acceptances is -1 all-or-nothing; with both, the severity-scaled tally fires once', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    expect(h.verify(h.state, verifyOp('bob', { severity: 3 }))).toBe(0);
    // ONE acceptance only: the gate holds the settle — the whole op dies
    // before any write.
    expect(h.accept(h.state, acceptOp('carol', {}))).toBe(0);
    expect(h.settle(h.state, settleOp('dave', {}))).toBe(-1);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-dispute'))).toBe(0);
    expect(h.state.getPNCounter(CONTRIB_NAMES.stepDone('c-dispute', 'settle'))).toBe(0);
    expect(h.tally('dave', 8)).toBe(0);
    // The second party signs: the settle opens.
    expect(h.accept(h.state, acceptOp('eve', {}))).toBe(0);
    expect(h.settle(h.state, settleOp('dave', {}))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-dispute'))).toBe(STATUS_ACCEPTED);
    // THE SEVERITY-SCALED CREDIT: match 1 × alpha 1 (the unset default) ×
    // severity 3 × 0.5 = 1.5 — the raw register read, exactly once.
    expect(h.tally('dave', 8)).toBe(1.5);
    // The dispute paid no bounty and the accepting parties nothing: $RES is
    // the verifier +2 alone (M-E's arc leg).
    expect(h.res('dave')).toBe(0);
    expect(h.res('carol')).toBe(0);
    expect(h.res('eve')).toBe(0);
    expect(h.res('bob')).toBe(2);
  });
});

describe('M-C: the C_6 joint-build arc', () => {
  // Contracts:
  // M-C-1: the submit stamps the joint machinery — the jointWith set carries
  //        BOTH builders (the tie/half-split reads), claimParties the
  //        CO-AUTHOR only (the filer never signs their own build), and the
  //        required count is 1.
  // M-C-2: the verify payload's jointWith re-carry is pinned against the
  //        submit-stamped set — a forged co-author (or an absent one) is -1
  //        all-or-nothing; the honest one completes and pays NO tally yet.
  // M-C-3: the settle without the co-author's acceptance is -1; with it, the
  //        matched credit splits EVENLY (half each) through the settle branch.
  // M-C-4: a forged settle re-carry credits nobody (the settle itself stands)
  //        — the mentor-pattern re-carry.
  it('M-C-1. the submit stamps both builders, the co-author-only accept set, and the required count 1', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', jointClaimOp({})))).toBe(0);
    expect(h.state.setContains(CONTRIB_NAMES.jointWith('c-joint'), 'bob')).toBe(true);
    expect(h.state.setContains(CONTRIB_NAMES.jointWith('c-joint'), 'carol')).toBe(true);
    expect(h.state.getSetSize(CONTRIB_NAMES.jointWith('c-joint'))).toBe(2);
    expect(h.state.setContains(CONTRIB_NAMES.claimParties('c-joint'), 'carol')).toBe(true);
    expect(h.state.getSetSize(CONTRIB_NAMES.claimParties('c-joint'))).toBe(1);
    expect(h.state.getRegister(CONTRIB_NAMES.requiredAcceptCount('c-joint'))).toBe(1);
    // The FILER is not an accept party of their own build.
    expect(h.state.setContains(CONTRIB_NAMES.claimParties('c-joint'), 'bob')).toBe(false);
  });

  it('M-C-2. the verify re-carry is pinned: forged or absent is -1; the honest carry completes tally-free', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', jointClaimOp({})))).toBe(0);
    // ABSENT re-carry: the pin refuses.
    expect(h.verify(h.state, jointVerifyOp('gina', { jointWith: undefined }))).toBe(-1);
    expect(h.res('gina')).toBe(0);
    // FORGED re-carry (a name the submit never stamped): -1.
    expect(h.verify(h.state, jointVerifyOp('gina', { jointWith: 'eve' }))).toBe(-1);
    expect(h.state.getPNCounter(CONTRIB_NAMES.stepDone('c-joint', 'verify'))).toBe(0);
    // The honest carry: the gate passes, and NO tally moves at verify (the
    // settle branch is the sole credit site).
    expect(h.verify(h.state, jointVerifyOp('gina', { jointWith: 'carol' }))).toBe(0);
    expect(h.tally('bob', 6)).toBe(0);
    expect(h.tally('carol', 6)).toBe(0);
    expect(h.res('gina')).toBe(2);
  });

  it('M-C-3. the settle without the co-author\'s acceptance dies; with it both halves pay exactly', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', jointClaimOp({})))).toBe(0);
    expect(h.verify(h.state, jointVerifyOp('gina', { jointWith: 'carol' }))).toBe(0);
    // The co-author hasn't signed: the settle gate holds — the whole op dies
    // before any write.
    expect(h.settle(h.state, jointSettleOp('bob', { jointWith: 'carol' }))).toBe(-1);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-joint'))).toBe(0);
    expect(h.state.getPNCounter(CONTRIB_NAMES.stepDone('c-joint', 'settle'))).toBe(0);
    expect(h.tally('bob', 6)).toBe(0);
    expect(h.tally('carol', 6)).toBe(0);
    // THE CO-AUTHOR'S SIGNATURE (the filer never signs their own build): the
    // gate opens and the split fires — half each, EVEN, at the settle.
    expect(h.accept(h.state, acceptOp('carol', { claimId: 'c-joint', submitter: 'bob' }))).toBe(0);
    expect(h.settle(h.state, jointSettleOp('bob', { jointWith: 'carol' }))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-joint'))).toBe(STATUS_ACCEPTED);
    // THE EVEN SPLIT: match 1 × alpha 1 (the unset default) × harm none ÷ 2
    // each — exactly 0.5 on BOTH builders' C_6 tallies, once.
    expect(h.tally('bob', 6)).toBe(0.5);
    expect(h.tally('carol', 6)).toBe(0.5);
    // $RES: the filers earned nothing (tally-only), the verifier +2.
    expect(h.res('bob')).toBe(0);
    expect(h.res('carol')).toBe(0);
    expect(h.res('gina')).toBe(2);
  });

  it('M-C-4. a forged settle re-carry credits nobody; the settle itself still stands', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', jointClaimOp({})))).toBe(0);
    expect(h.verify(h.state, jointVerifyOp('gina', { jointWith: 'carol' }))).toBe(0);
    expect(h.accept(h.state, acceptOp('carol', { claimId: 'c-joint', submitter: 'bob' }))).toBe(0);
    // The re-carry pins against the submit-stamped jointWith set: 'eve' was
    // never stamped → the C_6 credit names nobody (the settle's standing
    // effects stay independent, the mentor re-carry pattern).
    expect(h.settle(h.state, jointSettleOp('bob', { jointWith: 'eve' }))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-joint'))).toBe(STATUS_ACCEPTED);
    expect(h.tally('bob', 6)).toBe(0);
    expect(h.tally('carol', 6)).toBe(0);
    expect(h.tally('eve', 6)).toBe(0);
  });
});

describe('M-D + M-E: the pre-#6n world and the $RES invariant', () => {
  // Contracts:
  // M-D: no acceptance requirement rides any pre-#6n claim — requiredAcceptCount
  //      stands at 0 and the settle walks unchanged, byte-green.
  // M-E: across both arcs the machine's money truth holds: the filers' and the
  //      accepters' $RES never moves (tallies only), and only the standing +2
  //      per-check credit pays. (The individual legs are pinned in M-A/M-B/M-C.)
  it('M-D. a plain C_2 claim settles with no acceptances at all — the gate register stands at 0', () => {
    const h = arc();
    const plainClaim = {
      contributionId: 'c-plain',
      dims: { '2': 1 },
      summary: 'a plain record',
      evidenceRef: GOOD_REF,
      schemaVersion: SCHEMA_VERSION,
      verifiers: ['dave'],
    } as ContributionPayload;
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', plainClaim))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.requiredAcceptCount('c-plain'))).toBe(0);
    expect(h.verify(h.state, makeOp('verify_contribution', 'dave', {
      contributionId: 'c-plain', submitter: 'alice', dims: { '2': 1 }, stepId: 'verify',
      pass: true, reason: 'the record checks out', schemaVersion: SCHEMA_VERSION,
    }))).toBe(0);
    expect(h.settle(h.state, makeOp('settle_contribution', 'alice', {
      contributionId: 'c-plain', submitter: 'alice', reason: 'accepting the record',
      dims: { '2': 1 }, schemaVersion: SCHEMA_VERSION,
    }))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-plain'))).toBe(STATUS_ACCEPTED);
    expect(h.tally('alice', 2)).toBe(1);
  });

  it('M-E. the whole-world money read: only the verifiers hold $RES; the tallies land where the rules say', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', resolutionClaimOp({})))).toBe(0);
    expect(h.verify(h.state, verifyOp('bob', { severity: 3 }))).toBe(0);
    expect(h.accept(h.state, acceptOp('carol', {}))).toBe(0);
    expect(h.accept(h.state, acceptOp('eve', {}))).toBe(0);
    expect(h.settle(h.state, settleOp('dave', {}))).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', jointClaimOp({})))).toBe(0);
    expect(h.accept(h.state, acceptOp('carol', { claimId: 'c-joint', submitter: 'bob' }))).toBe(0);
    expect(h.verify(h.state, jointVerifyOp('gina', { jointWith: 'carol' }))).toBe(0);
    expect(h.settle(h.state, jointSettleOp('bob', { jointWith: 'carol' }))).toBe(0);
    // Only the two verifiers hold money (+2 each) — the accepters and filers hold none.
    expect(h.res('dave')).toBe(0);
    expect(h.res('bob')).toBe(2);
    expect(h.res('carol')).toBe(0);
    expect(h.res('eve')).toBe(0);
    expect(h.res('gina')).toBe(2);
    // The tallies: the resolver's severity scale, the joint halves, nobody else's.
    expect(h.tally('dave', 8)).toBe(1.5);
    expect(h.tally('bob', 6)).toBe(0.5);
    expect(h.tally('carol', 6)).toBe(0.5);
    expect(h.tally('carol', 8)).toBe(0);
    expect(h.tally('eve', 8)).toBe(0);
    // The accept op wrote no check credit of its own.
    expect(h.state.getRegister(CHECK_NAMES.total('carol'))).toBe(0);
  });
});
