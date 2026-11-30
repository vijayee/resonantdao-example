// C_16 Tower (slice #6j) — the crisis chain: ONE dimension riding TWO claim
// shapes (dispatched on the payload's `crisisId` presence). The DETECTION
// (no crisisId) pays the filer nothing — its purpose is to be VERIFIED, at
// which its reviewer SIZES the crisis: the verify payload carries `severity`
// (an integer 1..5) and the machine stamps the RAW integer into the crisis
// severity register. The RESPONSE (crisisId carried) ties a VERIFIED-SIZED
// crisis: the tie validates at submit (the crisis must exist AND be sized),
// is re-carried + pinned at verify (the C_19 pattern), and the FILER's C_16
// tally gains match × alpha × (severity × 0.5) — the demo's sizing knob.
import { HandlerState, HandlerOperation } from 'crabs-wasm';
import {
  DIMENSIONS,
  SCHEMA_VERSION,
  SCHEMAS,
  STATUS_ACCEPTED,
  dimensionDeltaFor,
  fromRegisterUnits,
} from '../../shared/src/contribution';
import { CONTRIB_NAMES, RES_NAMES, STATE_NAMES } from '../../shared/src/policies';
import {
  makeSettleContributionHandler,
  makeSubmitContributionHandler,
  makeVerifyContributionHandler,
} from '../../shared/src/handlers';
import {
  ContributionPayload,
  SettleContributionPayload,
  VerifyContributionPayload,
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

function submitOp(contributionId: string, payload: Partial<ContributionPayload>): ContributionPayload {
  return {
    contributionId,
    dims: { '16': 1 },
    summary: 'the crisis is live',
    evidenceRef: GOOD_REF,
    schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as ContributionPayload;
}

function detectionOp(contributionId: string): ContributionPayload {
  // The DETECTION shape: no crisisId field at all.
  return submitOp(contributionId, { verifiers: ['bob'] });
}

function responseOp(contributionId: string, crisisId: string): ContributionPayload {
  // The RESPONSE shape: dims 16 + the carried crisisId.
  return submitOp(contributionId, { crisisId, verifiers: ['eve'] });
}

function verifyOp(signer: string, payload: Partial<VerifyContributionPayload>): HandlerOperation {
  return makeOp('verify_contribution', signer, {
    contributionId: 'c-crisis', submitter: 'alice', dims: { '16': 1 }, stepId: 'verify',
    pass: true, reason: 'the crisis is real', schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as VerifyContributionPayload);
}

// A verify payload pinned to a NON-default contribution (the re-carry pins
// read the payload's contributionId + submitter; the helper keeps the
// overrides explicit).
function contributionVerify(submitter: string, contributionId: string, payload: Partial<VerifyContributionPayload>): Partial<VerifyContributionPayload> {
  return { contributionId, submitter, ...payload };
}

function settleOp(signer: string, contributionId: string): HandlerOperation {
  return makeOp('settle_contribution', signer, {
    contributionId, submitter: signer, reason: 'the chain stands',
    dims: { '16': 1 }, schemaVersion: SCHEMA_VERSION,
  } as SettleContributionPayload);
}

// The shared fixture: a detection sized by its reviewer, and the read handles
// the contracts pin (severity RAW — the integer, never per-mille-scaled).
function arc() {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob', 'carol', 'dave', 'eve']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  const submit = makeSubmitContributionHandler(node, { getTimeMs: () => 1000 });
  const verify = makeVerifyContributionHandler(node, { getTimeMs: () => 2000 });
  const settle = makeSettleContributionHandler(node, { getTimeMs: () => 4000 });
  return {
    node, state, submit, verify, settle,
    // The severity register's RAW read (the store's own unit — no /1000).
    severity: (contributionId: string) => state.getRegister(CONTRIB_NAMES.crisisSeverity(contributionId)),
    crisisTie: (contributionId: string) => state.getSetElements(CONTRIB_NAMES.crisisTie(contributionId)),
    tally: (username: string, dimIndex: number) => fromRegisterUnits(state.getRegister(CONTRIB_NAMES.dimensionBalance(username, dimIndex))),
    res: (username: string) => fromRegisterUnits(state.getRegister(RES_NAMES.balance(username))),
    stepDone: (contributionId: string, stepId: string) => state.getPNCounter(CONTRIB_NAMES.stepDone(contributionId, stepId)),
  };
}

// A detection walked to its SIZED state: alice reports, bob upholds with the
// given severity. The machine's stamp is the response tie's truth.
function sizedCrisis(h: ReturnType<typeof arc>, severity: number): void {
  expect(h.submit(h.state, makeOp('submit_contribution', 'alice', detectionOp('c-crisis')))).toBe(0);
  expect(h.verify(h.state, verifyOp('bob', { severity }))).toBe(0);
  expect(h.severity('c-crisis')).toBe(severity);
}

describe('the C_16 schema is wired (the crisis chain, slice #6j)', () => {
  // Contracts:
  // W-16-A: SCHEMAS.get(16) holds the single-verify walk — submit → verify →
  //         settle; plain single-count check.
  // W-16-B: the dim is implemented AND pickable; dimensionDeltaFor(16, 1) === 1
  //         (the generic rule — the sizing lives in the response's credit).
  // W-16-C: the registry pins both C_16 names.
  it('W-16-A. SCHEMAS.get(16) holds submit/verify/settle; one plain single-count check', () => {
    const schema = SCHEMAS.get(16);
    expect(schema).toBeDefined();
    expect(schema!.schemaVersion).toBe(SCHEMA_VERSION);
    expect(schema!.steps.map((s) => s.stepId)).toEqual(['submit', 'verify', 'settle']);
    const [v] = schema!.steps.filter((s) => s.op === 'verify_contribution');
    expect(v.requirement).toEqual({ mode: 'single', count: 1 });
    expect(v.actors).toEqual(['verifier']);
    expect(schema!.steps[2].op).toBe('settle_contribution');
  });

  it('W-16-B. the dim is implemented AND pickable; the match rule is the generic 1', () => {
    expect(DIMENSIONS[16].implemented).toBe(true);
    expect(DIMENSIONS[16].pickable).toBe(true);
    expect(dimensionDeltaFor(16, 1)).toBe(1);
  });

  it('W-16-C. the registry carries both names (the tie set + the severity register)', () => {
    expect(CONTRIB_NAMES.crisisTie('x')).toBeTruthy();
    expect(CONTRIB_NAMES.crisisSeverity('x')).toBeTruthy();
    expect(CONTRIB_NAMES.crisisTie('x')).not.toBe(CONTRIB_NAMES.crisisSeverity('x'));
  });
});

describe('C_16 detection: the review SIZES the crisis, the filer earns nothing', () => {
  // Contracts (the spec's T-A):
  // T-A: the detection arc — the final pass stamps the severity register with
  //      the RAW integer (NO per-mille scaling — the reads read it raw); the
  //      filer's C_16 tally stays 0 ("spotting one earns nothing") and she
  //      settles to accepted; the verifier carries the standing +2.
  // T-A2: a pass without a severity (absent, 0, 6, non-integer) → -1
  //       all-or-nothing: no per-check credit, no counter, no step move, no
  //       stamp.
  // T-A3: a REJECT leaves the crisis UNSIZED (the severity register stays 0 —
  //       a reject never sizes) — a response can never tie it afterwards.
  it('T-A. the sized detection: the RAW stamp, no filer credit, accepted at settle', () => {
    const h = arc();
    sizedCrisis(h, 4);
    // The RAW integer is the stored unit — a /1000-scaled write (4000) would
    // read as 4000 here, failing the pin.
    expect(h.severity('c-crisis')).toBe(4);
    expect(h.tally('alice', 16)).toBe(0);
    expect(h.res('alice')).toBe(0);
    expect(h.res('bob')).toBe(2);
    expect(h.settle(h.state, settleOp('alice', 'c-crisis'))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-crisis'))).toBe(STATUS_ACCEPTED);
  });

  it('T-A2. a pass without a valid severity dies all-or-nothing', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', detectionOp('c-crisis')))).toBe(0);
    // Absent.
    expect(h.verify(h.state, verifyOp('bob', { severity: undefined }))).toBe(-1);
    // Out of range.
    expect(h.verify(h.state, verifyOp('bob', { severity: 0 }))).toBe(-1);
    expect(h.verify(h.state, verifyOp('bob', { severity: 6 }))).toBe(-1);
    // Non-integer.
    expect(h.verify(h.state, verifyOp('bob', { severity: 3.5 }))).toBe(-1);
    // All-or-nothing: the check never happened.
    expect(h.stepDone('c-crisis', 'verify')).toBe(0);
    expect(h.res('bob')).toBe(0);
    expect(h.tally('alice', 16)).toBe(0);
    expect(h.severity('c-crisis')).toBe(0);
    // The honest pass still walks (the severity is the only missing piece).
    expect(h.verify(h.state, verifyOp('bob', { severity: 2 }))).toBe(0);
    expect(h.severity('c-crisis')).toBe(2);
  });

  it('T-A3. a REJECT never sizes: the register stays 0 and a response can never tie it', () => {
    const h = arc();
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', detectionOp('c-crisis')))).toBe(0);
    expect(h.verify(h.state, verifyOp('bob', { pass: false, severity: undefined }))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-crisis'))).toBe(2);
    expect(h.severity('c-crisis')).toBe(0);
    // dave's response against the rejected (un-sized) crisis → -1.
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', responseOp('c-response', 'c-crisis')))).toBe(-1);
    expect(h.state.setContains(STATE_NAMES.contributions, 'c-response')).toBe(false);
  });
});

describe('C_16 response: the credit scales with the crisis\'s verified severity', () => {
  // Contracts (the spec's T-B): the FILER's C_16 tally gains
  // match × alpha × (severity × 0.5) × harmFactor — severity 1 → ×0.5,
  // severity 3 → ×1.5, severity 4 → ×2.0. The response's verifier carries
  // the standing +2; the filer carries NO $RES (T-E next).
  it('T-B. the sized response credits the filer: severity 4 → 2.0, 3 → 1.5, 1 → 0.5', () => {
    for (const [severity, expected] of [[4, 2], [3, 1.5], [1, 0.5]] as const) {
      const h = arc();
      sizedCrisis(h, severity);
      // A fresh filer + verifier pair per case (the reciprocity bars).
      h.state.setAdd(STATE_NAMES.members, 'frank', 'frank');
      h.state.setAdd(STATE_NAMES.members, 'gina', 'gina');
      expect(h.submit(h.state, makeOp('submit_contribution', 'frank', submitOp('c-response', { crisisId: 'c-crisis', verifiers: ['gina'] })))).toBe(0);
      // The response's tie is stamped at submit (the pin's set).
      expect(h.crisisTie('c-response')).toEqual(['c-crisis']);
      expect(h.verify(h.state, verifyOp('gina', {
        contributionId: 'c-response', submitter: 'frank', crisisId: 'c-crisis',
      }))).toBe(0);
      expect(h.tally('frank', 16)).toBe(expected);
      expect(h.res('frank')).toBe(0);
    }
  });
});

describe('C_16 submit gates: only a VERIFIED-SIZED crisis may be tied (the spec\'s T-C)', () => {
  it('T-C. a missing, unverified, un-sized, or non-string tie is rejected (-1)', () => {
    const h = arc();
    // A ghost crisis.
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', responseOp('c-r-ghost', 'c-ghost')))).toBe(-1);
    // A real but NEVER-VERIFIED detection: its severity register sits at 0.
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', detectionOp('c-unverified')))).toBe(0);
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', responseOp('c-r-unverified', 'c-unverified')))).toBe(-1);
    // A non-string crisisId: the machine cannot dispatch it into the response
    // shape — rejected outright, never defaulted silently.
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', submitOp('c-r-nonstring', { crisisId: 42 as unknown as string, verifiers: ['eve'] })))).toBe(-1);
    // All-or-nothing: no response exists.
    expect(h.state.getSetSize(STATE_NAMES.contributions)).toBe(1); // the unverified detection only
    // The honest tie: a SIZED crisis submits.
    sizedCrisis(h, 3);
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', responseOp('c-r-ok', 'c-crisis')))).toBe(0);
  });
});

describe('C_16 verify gate: the two-shape dispatch and the re-carry pin (the spec\'s T-D)', () => {
  // Contract T-D: the re-carry is NOT trusted. A response claim's verify with
  // a DIFFERENT crisis dies at the submit-stamped crisisTie pins
  // (all-or-nothing); a detection claim's verify that carries ANY crisisId
  // dispatches the RESPONSE gate (whose stamps are empty for a detection) →
  // -1; a response claim's verify that DROPS the re-carry dispatches the
  // DETECTION gate (the severity is then required — and the credit, whose
  // target dispatches on the re-carry's presence, stays unpaid: dropping it
  // can only forfeit the filer's own credit, never gain).
  it('T-D. the forged re-carry, the forged hybrid, and the dropped re-carry', () => {
    const h = arc();
    sizedCrisis(h, 4);
    // A second, ALSO-sized crisis for the forged re-carry to name (fresh
    // verifier pairs per check — the reciprocity bars).
    h.state.setAdd(STATE_NAMES.members, 'frank', 'frank');
    h.state.setAdd(STATE_NAMES.members, 'gina', 'gina');
    h.state.setAdd(STATE_NAMES.members, 'harry', 'harry');
    expect(h.submit(h.state, makeOp('submit_contribution', 'frank', submitOp('c-crisis-2', { verifiers: ['gina'] })))).toBe(0);
    expect(h.verify(h.state, verifyOp('gina', { contributionId: 'c-crisis-2', submitter: 'frank', severity: 5 }))).toBe(0);
    expect(h.severity('c-crisis-2')).toBe(5);
    // dave ties the FIRST crisis.
    expect(h.submit(h.state, makeOp('submit_contribution', 'dave', responseOp('c-response', 'c-crisis')))).toBe(0);
    // A forged re-carry (the OTHER crisis): -1, nothing moved.
    expect(h.verify(h.state, verifyOp('eve', contributionVerify('dave', 'c-response', { crisisId: 'c-crisis-2' })))).toBe(-1);
    expect(h.stepDone('c-response', 'verify')).toBe(0);
    expect(h.res('eve')).toBe(0);
    expect(h.tally('dave', 16)).toBe(0);
    // The honest re-carry walks.
    expect(h.verify(h.state, verifyOp('eve', contributionVerify('dave', 'c-response', { crisisId: 'c-crisis' })))).toBe(0);
    expect(h.tally('dave', 16)).toBe(2);

    // THE FORGED HYBRID: a DETECTION claim whose verify payload carries any
    // crisisId dispatches the RESPONSE gate — a detection's stamps are empty,
    // so any carry on it is a forgery: -1, all-or-nothing.
    expect(h.submit(h.state, makeOp('submit_contribution', 'frank', submitOp('c-detect', { verifiers: ['harry'] })))).toBe(0);
    expect(h.verify(h.state, verifyOp('harry', { contributionId: 'c-detect', submitter: 'frank', crisisId: 'c-crisis' }))).toBe(-1);
    expect(h.stepDone('c-detect', 'verify')).toBe(0);
    // ...and the same detection passes when the severity is carried instead.
    expect(h.verify(h.state, verifyOp('harry', { contributionId: 'c-detect', submitter: 'frank', severity: 3 }))).toBe(0);
    expect(h.severity('c-detect')).toBe(3);

    // THE DROPPED RE-CARRY: a response claim whose verify payload leaves the
    // crisisId out dispatches the DETECTION gate (a severity is then
    // required). With a valid severity the check completes — but the credit's
    // target dispatches on the re-carry's presence, so the filer earns
    // NOTHING (an omission can only forfeit, never gain — the C_9 pattern).
    const h2 = arc();
    sizedCrisis(h2, 4);
    h2.state.setAdd(STATE_NAMES.members, 'frank', 'frank');
    h2.state.setAdd(STATE_NAMES.members, 'gina', 'gina');
    expect(h2.submit(h2.state, makeOp('submit_contribution', 'frank', submitOp('c-response', { crisisId: 'c-crisis', verifiers: ['gina'] })))).toBe(0);
    // Without the re-carry AND without a severity → -1 (the detection dispatch).
    expect(h2.verify(h2.state, verifyOp('gina', { contributionId: 'c-response', submitter: 'frank' }))).toBe(-1);
    // With a severity the check completes, but the filer's credit stays unpaid.
    expect(h2.verify(h2.state, verifyOp('gina', { contributionId: 'c-response', submitter: 'frank', severity: 3 }))).toBe(0);
    expect(h2.tally('frank', 16)).toBe(0);
  });
});

describe('C_16 $RES invariant (the spec\'s T-E)', () => {
  it('T-E. the chain moves NO money to the filers; the verifiers carry exactly the checks', () => {
    const h = arc();
    sizedCrisis(h, 4);
    h.state.setAdd(STATE_NAMES.members, 'frank', 'frank');
    h.state.setAdd(STATE_NAMES.members, 'gina', 'gina');
    expect(h.submit(h.state, makeOp('submit_contribution', 'frank', submitOp('c-response', { crisisId: 'c-crisis', verifiers: ['gina'] })))).toBe(0);
    expect(h.verify(h.state, verifyOp('gina', { contributionId: 'c-response', submitter: 'frank', crisisId: 'c-crisis' }))).toBe(0);
    expect(h.settle(h.state, settleOp('frank', 'c-response'))).toBe(0);
    // The detection's filer (+2 check) and the response's filer (tally only).
    expect(h.res('alice')).toBe(0);
    expect(h.res('frank')).toBe(0);
    expect(h.res('bob')).toBe(2);
    expect(h.res('gina')).toBe(2);
    expect(h.tally('frank', 16)).toBe(2);
    expect(h.tally('alice', 16)).toBe(0);
  });
});
