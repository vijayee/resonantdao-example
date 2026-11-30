// C_10 Wheel (slice #6o) — the audit driver's tally, credited ONLY on the FAIR
// close (the designed debt-retry asymmetry):
//   - the credit: at a completed audit_round op with fair=true, the driving
//     member's C_10 tally += dimensionDeltaFor(10, 1) × alphaFor(10) — the
//     spine idiom's exact shape, no harm factor (the audit carries no harm).
//   - fair=false earns NOTHING on C_10: an unfair close records the round debt
//     and retries — the retry is the designed recovery, and only a FAIR cycle
//     completes the wheel.
//   - the C_11 block sits in the same handler and stays UNCONDITIONAL on the
//     audit's fairness (the AUDIT itself is the Just act); both blocks
//     co-exist: the C_11 tally for the audit, the C_10 tally for the fair
//     close.
import { HandlerState, HandlerOperation } from 'crabs-wasm';
import {
  CALIBRATION_VERSION,
  REG_SCALE,
} from '../../shared/src/contribution';
import {
  makeAuditRoundHandler,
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
} from '../../shared/src/types';

// The mock surface mirrors c11-c0-credits.test.ts (real handlers, real
// register ids, so every arc's writes are handler-stamped).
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

// Shared fixture idioms (matching c11-c0-credits.test.ts).
const STAGE_OPEN = 0;

function makeOp(type: string, signerId: string, payload: object): HandlerOperation {
  return {
    type,
    signerId,
    nodeId: 'browser',
    payload: JSON.stringify(payload),
    resources: [],
  };
}

// A fresh harness: alice + bob wired as members, the calibration register
// pre-set (the pilot's wiring), the audit handler stamped on the node.
function fresh() {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  try { node.addRegister(CALIBRATIONS.calibrationVersion(), 1); } catch { /* wiring */ }
  return {
    node,
    state,
    audit: makeAuditRoundHandler(node, { getTimeMs: () => 3000 }),
  };
}

// Fractional-bearing registers store Math.round(value × 1000) — the helper
// divides by REG_SCALE, so the expectations read as logical tallies.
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

describe('C_10 Wheel: the fair-cycle credit (slice #6o)', () => {
  // Contracts:
  // W-A: the FAIR audit credits BOTH C_11 (unconditional — the audit itself
  //      is the Just act) and C_10 (the fair close) at the SAME event — the
  //      two co-existing blocks, one handler — and the audit op's standing
  //      effects are UNTOUCHED (the audited stage register, the audit's
  //      explanation record, nobody else's tallies, no $RES/RCT movement).
  // W-B: the UNFAIR audit credits C_11 but NOT C_10 — the debt path records
  //      the round's debt and begins the next round; the C_10 register never
  //      comes to exist (the retry, not the reward, is the recovery).
  // W-C: a seeded alpha(10) scales the same fair audit's C_10 credit (and
  //      alpha(11) beside it scales C_11 independently — each dim reads its
  //      own calibration).
  // W-D: neither credit moves a single res: register — the driver's balances
  //      stand exactly where the wiring left them.
  // W-E: the accumulation on a re-driven rewind replay — after the rewind
  //      returns the round's stage to open, the re-driven fair audit stacks
  //      onto the standing tally (raw prev + delta, no dedupe guard).
  it('W-A. the fair audit credits BOTH C_11 + C_10 at the same event; the op’s standing effects untouched', () => {
    const { node, state, audit } = fresh();
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: true, note: 'all good', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(1);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 10))).toBe(1);
    expect(neverDeclared(node, CONTRIB_NAMES.dimensionBalance('bob', 10))).toBe(true); // the driver only
    expect(neverDeclared(node, CONTRIB_NAMES.dimensionBalance('bob', 11))).toBe(true);
    // The audit's own effects stand exactly as before the credit block.
    expect(state.getRegister(ROUND_NAMES.stage(1))).toBe(1); // STAGE_AUDITED
    const records = state.allSetElements(ROUND_NAMES.explanations(1));
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0]).stepId).toBe('audit');
    expect(JSON.parse(records[0]).fair).toBe(true);
    expect(neverDeclared(node, RES_NAMES.balance('alice'))).toBe(true); // no $RES movement
    expect(neverDeclared(node, RCT_NAMES.balance('alice'))).toBe(true); // no RCT movement
  });

  it('W-B. the UNFAIR audit credits C_11 but NOT C_10 — the debt path earns nothing on the wheel', () => {
    const { node, state, audit } = fresh();
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: false, note: 'under-measured care work', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    // The Just act still credits (the C_11 block stays unconditional).
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(1);
    // The wheel does NOT turn on an unfair close: the register never comes
    // to exist at all.
    expect(neverDeclared(node, CONTRIB_NAMES.dimensionBalance('alice', 10))).toBe(true);
    // The debt path's own effects stand exactly as before.
    expect(state.getRegister(ROUND_NAMES.stage(1))).toBe(3); // STAGE_PUBLISHED (the debt close)
    expect(state.getRegister(ROUND_NAMES.current())).toBe(2); // the next round begins (the retry)
  });

  it('W-C. alpha(10)=2 scales the same fair audit’s C_10 credit to 2.000 — alpha(11) beside it stays independent', () => {
    const { node, state, audit } = fresh();
    // Alpha weights store per-mille register units — seed the SCALED values.
    try { node.addRegister(CALIBRATIONS.alpha(10), 2 * REG_SCALE); } catch { /* wiring */ }
    try { node.addRegister(CALIBRATIONS.alpha(11), 3 * REG_SCALE); } catch { /* wiring */ }
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: true, note: 'all good', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 10))).toBe(2);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(3);
  });

  it('W-D. neither credit moves a single res: register — the driver’s balances stand', () => {
    const { node, state, audit } = fresh();
    try { node.addRegister(RES_NAMES.balance('alice'), 3.5 * REG_SCALE); } catch { /* wiring */ }
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: true, note: 'x', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(1);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 10))).toBe(1);
    expect(logical(node, state, RES_NAMES.balance('alice'))).toBe(3.5);
  });

  it('W-E. the accumulation on a re-driven rewind replay — the re-driven fair audit stacks, no dedupe guard', () => {
    const { node, state, audit } = fresh();
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: true, note: 'first cycle', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 10))).toBe(1);
    // The rewind returns the round's stage to open (the round still current);
    // the tally register stands and the re-driven fair audit stacks.
    state.setRegister(ROUND_NAMES.stage(1), STAGE_OPEN);
    expect(audit(state, makeOp('audit_round', 'alice', {
      fair: true, note: 'the re-driven cycle', calibrationVersion: CALIBRATION_VERSION,
    } as AuditRoundPayload))).toBe(0);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 10))).toBe(2);
    expect(logical(node, state, CONTRIB_NAMES.dimensionBalance('alice', 11))).toBe(2); // C beside it, matched
  });
});
