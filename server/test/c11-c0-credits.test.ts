// C_11 Justice + C_0 Fool (slice #6i) — the two EMBEDDED credits on moments
// that already machine-exist, no new ops:
//   - C_11: the fairness-audit credit — the C_20 spine-credit block's exact
//     shape, one handler over (delta = dimensionDeltaFor(11, 1) × alphaFor(11):
//     match 1, NO harm term — the audit op carries no harm verdict).
//   - C_0: the first-crossing credit — at a contribution's final verify
//     completion, if the SUBMITTER's first-proven register is still unset the
//     submitter's C_0 tally credits (delta = dimensionDeltaFor(0, 1) ×
//     alphaFor(0)). The once-condition SHARES the first-proven register the
//     C_17 hook stamps: the #6d rule realized (the register stamps on the
//     member's FIRST completed verify step), re-ordered into ONE shared
//     read/stamp at the verify handler's tally block — (1) the C_0 credit,
//     (2) the C_17 hook, (3) the ONE stamp. Un-oriented members earn C_0
//     only; oriented ones earn both at the same event.
import { HandlerState, HandlerOperation } from 'crabs-wasm';
import {
  CALIBRATION_VERSION,
  REG_SCALE,
  SCHEMA_VERSION,
} from '../../shared/src/contribution';
import {
  makeAuditRoundHandler,
  makeDeclareOrientationHandler,
  makeSettleContributionHandler,
  makeSubmitContributionHandler,
  makeVerifyContributionHandler,
} from '../../shared/src/handlers';
import {
  CALIBRATIONS,
  CONTRIB_NAMES,
  RES_NAMES,
  RCT_NAMES,
  ROUND_NAMES,
  STATE_NAMES,
} from '../../shared/src/policies';
import {
  AuditRoundPayload,
  ContributionPayload,
  DeclareOrientationPayload,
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
  decrementPNCounter(name: string, delta = 1, _nodeId?: string): void {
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
  allSetElements(name: string): string[] {
    return this.getSetElements(name);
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

// Shared fixture idioms (matching c9-discovery.test.ts): real handlers only so
// every arc's registers are handler-stamped.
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

function submitOp(payload: Partial<ContributionPayload>): ContributionPayload {
  return {
    contributionId: 'c-1',
    dims: { '2': 1 },
    summary: 'Wrote an architecture record',
    evidenceRef: GOOD_REF,
    schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as ContributionPayload;
}

function verifyOp(signer: string, payload: Partial<VerifyContributionPayload>): HandlerOperation {
  return makeOp('verify_contribution', signer, {
    contributionId: 'c-star', submitter: 'bob', dims: { '2': 1 }, stepId: 'verify',
    pass: true, reason: 'checks out', schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as VerifyContributionPayload);
}

// A fresh harness: four members wired (alice the guide, bob the star, carol +
// dave the verifiers), every handler stamped against the same node.
function fresh() {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob', 'carol', 'dave']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  return {
    node,
    state,
    submit: makeSubmitContributionHandler(node, { getTimeMs: () => 1000 }),
    verify: makeVerifyContributionHandler(node, { getTimeMs: () => 2000 }),
    settle: makeSettleContributionHandler(node, { getTimeMs: () => 4000 }),
    declare: makeDeclareOrientationHandler(node),
    audit: makeAuditRoundHandler(node, { getTimeMs: () => 3000 }),
  };
}

// Fractional-bearing registers store Math.round(value × 1000) — the helper
// divides by REG_SCALE, so the expectations read as logical tallies (the
// spine-credit suite's `logical` idiom).
function logical(node: MockNode, state: MockState, register: string): number {
  void node;
  return (state.getRegister(register) || 0) / REG_SCALE;
}

// A register the machine never declared: getRegister reads 0 on both the mock
// and the real wasm, so absence is pinned against the node's wiring map — the
// register was never addRegister'd at all.
function neverDeclared(node: MockNode, register: string): boolean {
  return !node.registers.has(register);
}

describe('C_11 Justice: the fairness-audit credit (slice #6i)', () => {
  // Contracts:
  // J-A: a fair audit credits the driving member's C_11 tally (match 1 × the
  //      unset-alpha default 1) — the C_20 block's exact shape, one handler
  //      over — and the op's standing effects are UNTOUCHED (the audited stage
  //      register, the audit's explanation record, nobody else's tally, and no
  //      $RES/RCT register moves).
  // J-A (seeded): a seeded alpha(11)=2 scales the same audit's credit to 2.
  it('J-A. the fair audit credits the driver (default arc); the op’s standing effects untouched', () => {
    const { node, state, audit } = fresh();
    // The pilot's wiring: the calibration register rides the node from init.
    try { node.addRegister(CALIBRATIONS.calibrationVersion(), 1); } catch { /* wiring */ }
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: true, note: 'all good', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(1);
    expect(neverDeclared(node, CONTRIB_NAMES.dimensionBalance('bob', 11))).toBe(true); // the driver only
    // The audit's own effects stand exactly as before the credit block.
    expect(state.getRegister(ROUND_NAMES.stage(1))).toBe(1); // STAGE_AUDITED
    const records = state.allSetElements(ROUND_NAMES.explanations(1));
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0]).stepId).toBe('audit');
    expect(neverDeclared(node, RES_NAMES.balance('alice'))).toBe(true); // no $RES movement
    expect(neverDeclared(node, RCT_NAMES.balance('alice'))).toBe(true); // no RCT movement
  });

  it('J-A (seeded). alpha(11)=2 scales the same audit’s credit to 2.000', () => {
    const { node, state, audit } = fresh();
    try { node.addRegister(CALIBRATIONS.calibrationVersion(), 1); } catch { /* wiring */ }
    try { node.addRegister(CALIBRATIONS.alpha(11), 2 * REG_SCALE); } catch { /* wiring */ }
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: true, note: 'all good', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(2);
  });
});

// The oriented fixture (the C_17 suite's arc shape): alice declares bob; his
// Recording claim goes to carol — the completing check whose payload re-carries
// the guide is the credit event.
function orientAndSubmit(h: ReturnType<typeof fresh>, contributionId = 'c-star', dims: Record<string, number> = { '2': 1 }, verifier = 'carol') {
  expect(h.declare(h.state, makeOp('declare_orientation', 'alice', { orientee: 'bob' } as DeclareOrientationPayload))).toBe(0);
  expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({
    contributionId,
    dims,
    summary: 'the star’s proven record',
    verifiers: [verifier],
  })))).toBe(0);
}

describe('C_0 Fool: the first-crossing credit (slice #6i)', () => {
  // Contracts:
  // J-B (oriented): the oriented member's first verify credits the SUBMITTER's
  //      C_0 tally AND the guide's C_17 tally at the SAME event — the shared
  //      read/stamp's two consumers, one stamp.
  // J-B (un-oriented): the un-oriented member's first verify credits C_0 ONLY
  //      (the hook stays absent) — and the register STAMPS, so the once-guard
  //      covers the plain arc too (the #6d rule realized).
  // J-C: the SECOND verified contribution credits NEITHER again — both
  //      consumers consume the one register, oriented or not.
  // J-D: the seeded-alpha scaling arcs (alpha(0), alpha(17)).
  // J-E: neither credit moves a single res: register.
  it('J-B (oriented). the first proven work credits BOTH C_0 + C_17 at the same event', () => {
    const h = fresh();
    orientAndSubmit(h);
    expect(h.verify(h.state, verifyOp('carol', { orientedBy: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(1);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 17))).toBe(1);
    expect(h.state.getRegister(CONTRIB_NAMES.firstProven('bob'))).toBe(1);
    // The claim's lifecycle rides on exactly like every schema (both credits
    // are the tally block's, not the lifecycle's). The settle moves neither.
    expect(h.settle(h.state, makeOp('settle_contribution', 'bob', {
      contributionId: 'c-star', submitter: 'bob', reason: 'the record is real',
    }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(1);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 17))).toBe(1);
  });

  it('J-B (un-oriented). the plain first verify credits C_0 ONLY — and stamps', () => {
    const h = fresh();
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({
      contributionId: 'c-plain',
      dims: { '3': 1 },
      summary: 'an un-oriented record',
      verifiers: ['carol'],
    })))).toBe(0);
    expect(h.verify(h.state, verifyOp('carol', { contributionId: 'c-plain', dims: { '3': 1 } }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(1);
    expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('alice', 17))).toBe(true); // the hook never wrote
    expect(h.state.getRegister(CONTRIB_NAMES.firstProven('bob'))).toBe(1);
  });

  it('J-C. the second verified contribution credits NEITHER again', () => {
    const h = fresh();
    // The ORIENTED star: first verify earns both; the second verify — the
    // client drops the re-carry once the mirror sees the stamp, so dave's
    // check rides plain — adds NEITHER tally.
    orientAndSubmit(h, 'c-star');
    expect(h.verify(h.state, verifyOp('carol', { orientedBy: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(1);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 17))).toBe(1);
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({
      contributionId: 'c-star-2',
      dims: { '2': 1 },
      summary: 'the star’s second record',
      verifiers: ['dave'],
    })))).toBe(0);
    expect(h.verify(h.state, verifyOp('dave', { contributionId: 'c-star-2', orientedBy: undefined }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(1);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 17))).toBe(1);
    // The UN-ORIENTED once-guard rides the same register: carol's first
    // verified record earns her C_0; carol's second adds NOTHING.
    expect(h.submit(h.state, makeOp('submit_contribution', 'carol', submitOp({
      contributionId: 'c-carol-1',
      dims: { '2': 1 },
      summary: 'carol’s first record',
      verifiers: ['dave'],
    })))).toBe(0);
    expect(h.verify(h.state, verifyOp('dave', { contributionId: 'c-carol-1', submitter: 'carol', orientedBy: undefined }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('carol', 0))).toBe(1);
    expect(h.submit(h.state, makeOp('submit_contribution', 'carol', submitOp({
      contributionId: 'c-carol-2',
      dims: { '2': 1 },
      summary: 'carol’s second record',
      verifiers: ['alice'],
    })))).toBe(0);
    expect(h.verify(h.state, verifyOp('alice', { contributionId: 'c-carol-2', submitter: 'carol', orientedBy: undefined }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('carol', 0))).toBe(1);
  });

  it('J-D. the seeded-alpha scaling arcs (alpha(0), alpha(17))', () => {
    const h = fresh();
    try { h.node.addRegister(CALIBRATIONS.alpha(0), 2 * REG_SCALE); } catch { /* wiring */ }
    try { h.node.addRegister(CALIBRATIONS.alpha(17), 3 * REG_SCALE); } catch { /* wiring */ }
    orientAndSubmit(h);
    expect(h.verify(h.state, verifyOp('carol', { orientedBy: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(2);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 17))).toBe(3);
  });

  it('J-E. neither credit moves a single res: register', () => {
    // The AUDIT side: the driving member's res register never comes to exist.
    {
      const { node, state, audit } = fresh();
      try { node.addRegister(CALIBRATIONS.calibrationVersion(), 1); } catch { /* wiring */ }
      try { node.addRegister(RES_NAMES.balance('alice'), 3.5 * REG_SCALE); } catch { /* wiring */ }
      expect(audit(state, makeOp('audit_round', 'alice', {
        fair: true, note: 'x', calibrationVersion: CALIBRATION_VERSION,
      } as AuditRoundPayload))).toBe(0);
      expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(1);
      expect(logical(node, state, RES_NAMES.balance('alice'))).toBe(3.5);
    }
    // The VERIFY side, un-oriented + a no-bounty record (dims '3'): the
    // recording bounty would bob the balance — dims '3' renders nothing, so
    // the only candidate mover is the C_0 credit itself; the balance stands.
    {
      const h = fresh();
      try { h.node.addRegister(RES_NAMES.balance('bob'), 7.5 * REG_SCALE); } catch { /* wiring */ }
      expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({
        contributionId: 'c-plain',
        dims: { '3': 1 },
        summary: 'an un-oriented record',
        verifiers: ['carol'],
      })))).toBe(0);
      expect(h.verify(h.state, verifyOp('carol', { contributionId: 'c-plain', dims: { '3': 1 } }))).toBe(0);
      expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(1);
      expect(logical(h.node, h.state, RES_NAMES.balance('bob'))).toBe(7.5);
    }
    // The VERIFY side, oriented on a Recording record: the balance gains the
    // schema's own bounty EXACTLY (3) — the C_0 credit adds nothing beyond it.
    {
      const h = fresh();
      orientAndSubmit(h);
      expect(h.verify(h.state, verifyOp('carol', { orientedBy: 'alice' }))).toBe(0);
      expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 0))).toBe(1);
      expect(logical(h.node, h.state, RES_NAMES.balance('bob'))).toBe(3);
      expect(logical(h.node, h.state, RES_NAMES.balance('carol'))).toBe(2); // the check credit alone
    }
  });
});
