// C_13 Death + C_14 Temperance (slice #6p) — THE RESOURCE SYSTEM, the final
// dimension slice. The design lives in
// docs/superpowers/specs/2026-11-16-c13-c14-resources-design.md; the two
// closes the board (all 22 dimensions implemented):
//   - C_13 Death becomes a PICKABLE claim ({13:1}, submit -> verify(single) ->
//     settle). THE PRESERVED-LEARNING GATE: the payload's `learning` string is
//     REQUIRED at submit (non-empty — an empty closure is machine-rejected:
//     staged endings earn no credit) and stamps into the claim's learning
//     OR-set (the permanent record). The final verify pays the standing
//     credit (match × alphaFor(13) × harm) AND THE RELEASE: the resource pool
//     register += match (per-mille accumulate — toRegisterUnits, raw prev),
//     and `releasedIn(id)` stamps the round CURRENT at the release.
//   - C_14 Temperance is the publish-side HOLDING credit (implemented, never
//     pickable): the complete_round handler reads the pool RAW and converts
//     with fromRegisterUnits; when the pool level sits IN the custodian band
//     ([1,5] by default — CALIBRATIONS.healthMin/healthMax, the || default
//     idiom) every dims-13 entry of the round pays its submitter the holding
//     tally (match × alphaFor(14), harm-adjusted with the aggregation); OUT
//     of band the entry earns NOTHING and the stall gateway ticks (in-band
//     resets it to 0; a stall ≥ 2 writes the round's stall explanation
//     record).
//   - the band: `set_health_band {min,max}` — custodian policy, integer
//     validation (0 ≤ min ≤ max), the band registers store the LOGICAL
//     integers RAW (the crisis-severity unit; the comparison converts the
//     POOL side, never the band side), and the set bumps a bandVersion
//     register + appends the band explanation record (the every-decision
//     invariant — the set_rct_alpha pattern).
import { HandlerState, HandlerOperation } from 'crabs-wasm';
import {
  CALIBRATION_VERSION,
  DIMENSIONS,
  REG_SCALE,
  SCHEMAS,
} from '../../shared/src/contribution';
import {
  makeCompleteRoundHandler,
  makeSetHealthBandHandler,
  makeSettleContributionHandler,
  makeSubmitContributionHandler,
  makeVerifyContributionHandler,
} from '../../shared/src/handlers';
import {
  CALIBRATIONS,
  CONTRIB_NAMES,
  RES_NAMES,
  ROUND_NAMES,
  RCT_NAMES,
  STATE_NAMES,
} from '../../shared/src/policies';
import {
  ContributionPayload,
  SetHealthBandPayload,
  SettleContributionPayload,
  VerifyContributionPayload,
} from '../../shared/src/types';

// The mock surface mirrors c10-wheel-credit.test.ts (real handlers, real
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

// Shared fixture idioms (matching c10-wheel-credit.test.ts).
const STAGE_RECKONED = 2;

function makeOp(type: string, signerId: string, payload: object): HandlerOperation {
  return {
    type,
    signerId,
    nodeId: 'browser',
    payload: JSON.stringify(payload),
    resources: [],
  };
}

const evidenceRef = { hash: 'a'.repeat(64), uri: 'https://example.com/evidence', mediaType: 'text/uri-list', size: 0 };

// A fresh harness: alice + bob + carol wired as members, the calibration
// register pre-set (the pilot's wiring), and the five handlers the arc needs.
function fresh() {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob', 'carol']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  try { node.addRegister(CALIBRATIONS.calibrationVersion(), 1); } catch { /* wiring */ }
  return {
    node,
    state,
    submit: makeSubmitContributionHandler(node, { getTimeMs: () => 3000 }),
    verify: makeVerifyContributionHandler(node, { getTimeMs: () => 3000 }),
    settle: makeSettleContributionHandler(node, { getTimeMs: () => 3000 }),
    complete: makeCompleteRoundHandler(node, { getTimeMs: () => 3000 }),
    setBand: makeSetHealthBandHandler(node),
  };
}
type Harness = ReturnType<typeof fresh>;

// Fractional-bearing registers store Math.round(value × 1000) — the helper
// divides by REG_SCALE, so the expectations read as logical tallies.
function logical(h: Harness, register: string): number {
  return (h.state.getRegister(register) || 0) / REG_SCALE;
}

// A register the machine never declared: getRegister reads 0 on both the mock
// and the real wasm, so absence is pinned against the node's wiring map — the
// register was never addRegister'd at all.
function neverDeclared(h: Harness, register: string): boolean {
  return !h.node.registers.has(register);
}

interface ClosureEntry { contributionId: string; submitter: string; dims: Record<string, number>; harm?: 'none' | 'reduced' | 'voided' }

// A C_13 closure claim: dims {13:1} + the REQUIRED learning text.
function claimPayload(claimId: string, learning: string | undefined): ContributionPayload {
  return {
    contributionId: claimId,
    dims: { '13': 1 },
    summary: `the clean ending of ${claimId}`,
    evidenceRef,
    schemaVersion: 'v2',
    ...(learning !== undefined ? { learning } : {}),
  } as ContributionPayload;
}

// One full C_13 arc for ONE claim: submit -> verify -> settle (accepted).
function runClosureArc(
  h: Harness,
  submitter: string, verifier: string, claimId: string,
  harm: 'none' | 'reduced' | 'voided' = 'none'
) {
  expect(h.submit(h.state, makeOp('submit_contribution', submitter, claimPayload(claimId, 'the preserved learning: what ending taught us')))).toBe(0);
  const verifyPayload: VerifyContributionPayload = {
    contributionId: claimId,
    submitter,
    dims: { '13': 1 },
    stepId: 'verify',
    pass: true,
    reason: 'the closure releases its resources and preserves its learning',
    ...(harm !== undefined ? { harm } : {}),
  };
  expect(h.verify(h.state, makeOp('verify_contribution', verifier, verifyPayload))).toBe(0);
  const settlePayload: SettleContributionPayload = {
    contributionId: claimId,
    submitter,
    reason: 'accepting the verified closure',
    dims: { '13': 1 },
    schemaVersion: 'v2',
  };
  expect(h.settle(h.state, makeOp('settle_contribution', submitter, settlePayload))).toBe(0);
}

// Publish the round's accepted entries (the client-collected shape).
function publish(h: Harness, signer: string, entries: ClosureEntry[]) {
  return h.complete(h.state, makeOp('complete_round', signer, { entries }));
}

// The stall gateway's op: the custodian sets the band.
function setBand(h: Harness, signer: string, min: number, max: number) {
  return h.setBand(h.state, makeOp('set_health_band', signer, { min, max } as SetHealthBandPayload));
}

describe('C_13/C_14 resources (slice #6p): the board closes — all 22 dims implemented', () => {
  it('pins the registry: C_13 implemented+pickable, C_14 implemented-embedded, [0..21] ALL implemented', () => {
    expect(DIMENSIONS.every((d) => d.implemented)).toBe(true);
    expect(DIMENSIONS.map((d) => d.index).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    const c13 = DIMENSIONS.find((d) => d.index === 13)!;
    const c14 = DIMENSIONS.find((d) => d.index === 14)!;
    expect(c13.implemented).toBe(true);
    expect(c13.pickable).toBe(true);
    expect(c14.implemented).toBe(true);
    expect(c14.pickable).toBe(false); // the holding credit rides the publish, never a picker type
    // The schema: the standard single-verify walk (submit -> verify -> settle).
    expect(SCHEMAS.has(13)).toBe(true);
    expect(SCHEMAS.has(14)).toBe(false); // C_14 rides complete_round, not a claim lifecycle
    expect(SCHEMAS.get(13)!.steps.map((s) => s.stepId)).toEqual(['submit', 'verify', 'settle']);
  });
});

describe('R-A: the C_13 arc — the tally credit, the pool release, the release-round stamp', () => {
  it('a verified closure pays match × alpha(13) × harm, releases match into the pool, stamps releasedIn', () => {
    const h = fresh();
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', claimPayload('death-1', 'what ending taught')))).toBe(0);
    const verifyPayload: VerifyContributionPayload = {
      contributionId: 'death-1',
      submitter: 'alice',
      dims: { '13': 1 },
      stepId: 'verify',
      pass: true,
      reason: 'the ending is clean',
    };
    expect(h.verify(h.state, makeOp('verify_contribution', 'bob', verifyPayload))).toBe(0);
    // The standing C_13 credit at the claim's final verify: match 1 × the
    // unset alpha default 1 × harm none → 1.
    expect(logical(h, CONTRIB_NAMES.dimensionBalance('alice', 13))).toBe(1);
    // THE RELEASE: the pool register += match (per-mille units — 1000).
    expect(h.state.getRegister(CONTRIB_NAMES.resourcePool())).toBe(1000);
    // The release attribution: `releasedIn(id)` = the round CURRENT at the
    // final verify (round 1 — the fresh harness never advanced it).
    expect(h.state.getRegister(CONTRIB_NAMES.releasedIn('death-1'))).toBe(1);
    // The preserved learning OR-set: the claim's permanent record.
    expect(h.state.setContains(CONTRIB_NAMES.learning('death-1'), 'what ending taught')).toBe(true);
    // The lifecycle still closes like every schema: the settle accepts.
    const settlePayload: SettleContributionPayload = {
      contributionId: 'death-1',
      submitter: 'alice',
      reason: 'accepting the verified closure',
      dims: { '13': 1 },
      schemaVersion: 'v2',
    };
    expect(h.settle(h.state, makeOp('settle_contribution', 'alice', settlePayload))).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.status('death-1'))).toBe(1);
    expect(neverDeclared(h, RES_NAMES.balance('alice'))).toBe(true); // tally-only
    expect(neverDeclared(h, RCT_NAMES.balance('alice'))).toBe(true);
  });

  it('a harmed closure scales the tally but releases the plain match', () => {
    const h = fresh();
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', claimPayload('death-2', 'the learning')))).toBe(0);
    const verifyPayload: VerifyContributionPayload = {
      contributionId: 'death-2',
      submitter: 'alice',
      dims: { '13': 1 },
      stepId: 'verify',
      pass: true,
      reason: 'the ending worked, harm found',
      harm: 'reduced',
    };
    expect(h.verify(h.state, makeOp('verify_contribution', 'bob', verifyPayload))).toBe(0);
    // The tally: match 1 × alpha 1 × harmFactor('reduced') 0.5 → 0.5.
    expect(logical(h, CONTRIB_NAMES.dimensionBalance('alice', 13))).toBe(0.5);
    // The release: the plain match, never harm-scaled (the resources left the
    // room whatever the verdict says about the ending's cleanliness).
    expect(h.state.getRegister(CONTRIB_NAMES.resourcePool())).toBe(1000);
  });
});

describe('R-B: the preserved-learning gate — an empty closure is machine-rejected', () => {
  it.each([
    ['absent', undefined],
    ['empty string', ''],
    ['whitespace only', '   '],
  ])('a closing claim with %s learning returns -1 and stamps nothing', (_label, learning) => {
    const h = fresh();
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', claimPayload('staged-1', learning)))).toBe(-1);
    // All-or-nothing: no contribution registered, so no learning stamp — and
    // the learning OR-set was never even declared for this id.
    expect(h.state.setContains(STATE_NAMES.contributions, 'staged-1')).toBe(false);
    expect(h.node.orSets.has(CONTRIB_NAMES.learning('staged-1'))).toBe(false);
  });

  it('a NON-closure claim submits without any learning field (the gate keys on dims 13)', () => {
    const h = fresh();
    expect(h.submit(h.state, makeOp('submit_contribution', 'alice', {
      contributionId: 'plain-1', dims: { '1': 1 }, summary: 'built it', evidenceRef, schemaVersion: 'v2',
      verifiers: ['bob', 'carol'],
    } as ContributionPayload))).toBe(0);
  });
});

describe('R-C: the in-band publish pays the C_14 holding credit (the defaults [1,5])', () => {
  it('two closures released pool 2; the publish credits both filers C_14, resets the stall', () => {
    const h = fresh();
    runClosureArc(h, 'alice', 'bob', 'death-1');
    runClosureArc(h, 'bob', 'carol', 'death-2');
    expect(logical(h, CONTRIB_NAMES.resourcePool())).toBe(2);

    h.state.setRegister(ROUND_NAMES.stage(1), STAGE_RECKONED);
    expect(publish(h, 'alice', [
      { contributionId: 'death-1', submitter: 'alice', dims: { '13': 1 }, harm: 'none' },
      { contributionId: 'death-2', submitter: 'bob', dims: { '13': 1 }, harm: 'none' },
    ])).toBe(0);

    // The holding credit: match 1 × alphaFor(14) (the unset default 1).
    expect(logical(h, CONTRIB_NAMES.dimensionBalance('alice', 14))).toBe(1);
    expect(logical(h, CONTRIB_NAMES.dimensionBalance('bob', 14))).toBe(1);
    expect(neverDeclared(h, CONTRIB_NAMES.dimensionBalance('carol', 14))).toBe(true);
    // In-band: the stall resets (it was 0 anyway — the explicit write pins it).
    expect(h.state.getRegister(CONTRIB_NAMES.healthStall())).toBe(0);
    // The publish's own explanation record exists (the standing invariant),
    // and the pool is untouched by the publish (releases ride the verifies).
    const records = h.state.allSetElements(ROUND_NAMES.explanations(1)).map((r) => JSON.parse(r));
    expect(records.some((r) => r.stepId === 'complete')).toBe(true);
    expect(logical(h, CONTRIB_NAMES.resourcePool())).toBe(2);
  });

  it('the DOUBLE-CREDIT trace: the C_13 entry aggregates the standard RCT beside the extra C_14 register', () => {
    const h = fresh();
    runClosureArc(h, 'alice', 'bob', 'death-1');
    h.state.setRegister(ROUND_NAMES.stage(1), STAGE_RECKONED);
    expect(publish(h, 'alice', [
      { contributionId: 'death-1', submitter: 'alice', dims: { '13': 1 }, harm: 'none' },
    ])).toBe(0);
    // The C_13 entry's aggregation stays standard (its dims-13 match through
    // roundRctTotals with alpha(13)); the C_14 credit is EXTRA, its own dim
    // register — separate from rct:, so a published closure earns both.
    const total = h.state.getRegister(RCT_NAMES.balance('alice')) / REG_SCALE;
    expect(total).toBe(1);
    expect(logical(h, CONTRIB_NAMES.dimensionBalance('alice', 14))).toBe(1);
  });
});

describe('R-D: the out-of-band publish — no C_14, the stall gateway ticks', () => {
  it('band [3,5] over pool 1: the holding credit stays unpaid and the stall ticks; a stall ≥ 2 writes the round record', () => {
    const h = fresh();
    runClosureArc(h, 'alice', 'bob', 'death-1');
    expect(logical(h, CONTRIB_NAMES.resourcePool())).toBe(1);
    // The custodian narrows the band above the pool's level.
    expect(setBand(h, 'alice', 3, 5)).toBe(0);

    h.state.setRegister(ROUND_NAMES.stage(1), STAGE_RECKONED);
    expect(publish(h, 'alice', [
      { contributionId: 'death-1', submitter: 'alice', dims: { '13': 1 }, harm: 'none' },
    ])).toBe(0);
    // OUT of band: no credit — the tally register never comes to exist — and
    // the stall ticks.
    expect(neverDeclared(h, CONTRIB_NAMES.dimensionBalance('alice', 14))).toBe(true);
    expect(h.state.getRegister(CONTRIB_NAMES.healthStall())).toBe(1);
    // The stall-1 record: not yet an alarm (the ≥2 gateway unmet) — the only
    // record in the round's explanations is the standing complete record.
    expect(h.state.allSetElements(ROUND_NAMES.explanations(1))).toHaveLength(1);

    // The SECOND out-of-band publish: the first publish flipped the stage to
    // PUBLISHED and advanced the round, so rewind to the reckon stage and
    // current round 1 (the W-E replay idiom — no dedupe guard; the publish
    // op's writes are once-per-stage).
    h.state.setRegister(ROUND_NAMES.current(), 1);
    h.state.setRegister(ROUND_NAMES.stage(1), STAGE_RECKONED);
    expect(publish(h, 'alice', [
      { contributionId: 'death-1', submitter: 'alice', dims: { '13': 1 }, harm: 'none' },
    ])).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.healthStall())).toBe(2);
    // THE STALL GATEWAY: a stall ≥ 2 writes the round's own explanation
    // record — the visible alarm.
    const records = h.state.allSetElements(ROUND_NAMES.explanations(1)).map((r) => JSON.parse(r));
    const stallRecord = records.find((r) => r.stepId === 'stall');
    expect(stallRecord).toBeDefined();
    expect(stallRecord.stall).toBe(2);
    expect(stallRecord.pool).toBe(1);
  });

  it('an IN-band publish after a stall resets the gateway to 0', () => {
    const h = fresh();
    runClosureArc(h, 'alice', 'bob', 'death-1');
    expect(setBand(h, 'alice', 3, 5)).toBe(0);
    h.state.setRegister(ROUND_NAMES.stage(1), STAGE_RECKONED);
    expect(publish(h, 'alice', [{ contributionId: 'death-1', submitter: 'alice', dims: { '13': 1 } }])).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.healthStall())).toBe(1);
    // The custodian re-opens the band around the pool; the NEXT in-band
    // publish resets the stall (the alarm has been answered).
    expect(setBand(h, 'alice', 0, 5)).toBe(0);
    h.state.setRegister(ROUND_NAMES.current(), 1);
    h.state.setRegister(ROUND_NAMES.stage(1), STAGE_RECKONED);
    expect(publish(h, 'alice', [{ contributionId: 'death-1', submitter: 'alice', dims: { '13': 1 } }])).toBe(0);
    expect(h.state.getRegister(CONTRIB_NAMES.healthStall())).toBe(0);
  });
});

describe('R-E: the set_health_band op — custodian policy, integer validation, raw band units', () => {
  it.each([
    ['min below 0', { min: -1, max: 5 }],
    ['max below 0', { min: 5, max: -1 }],
    ['min above max', { min: 5, max: 3 }],
    ['non-integer min', { min: 0.5, max: 5 }],
    ['non-integer max', { min: 1, max: 5.5 }],
    ['missing fields', {}],
  ])('rejects %s and stamps nothing', (_label, payload) => {
    const h = fresh();
    expect(h.setBand(h.state, makeOp('set_health_band', 'alice', payload as SetHealthBandPayload))).toBe(-1);
    expect(neverDeclared(h, CALIBRATIONS.healthMin())).toBe(true);
    expect(neverDeclared(h, CALIBRATIONS.healthMax())).toBe(true);
  });

  it('accepts a valid band, stamps BOTH registers RAW (logical integers, not per-mille), bumps the band version, records the decision', () => {
    const h = fresh();
    expect(setBand(h, 'alice', 3, 5)).toBe(0);
    // RAW integers: a register value 3 reads 3 (the crisis-severity unit) —
    // NOT 3000 (a per-mille-scaled band against a per-mille pool read would
    // have compared across two unit systems — the units-bridge comment in
    // complete_round pins the chosen convention).
    expect(h.state.getRegister(CALIBRATIONS.healthMin())).toBe(3);
    expect(h.state.getRegister(CALIBRATIONS.healthMax())).toBe(5);
    expect(h.state.getRegister(CALIBRATIONS.healthBandVersion())).toBe(1);
    const records = h.state.allSetElements(CALIBRATIONS.explanations()).map((r) => JSON.parse(r));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ min: 3, max: 5, bandVersion: 1 });

    expect(setBand(h, 'bob', 1, 2)).toBe(0);
    expect(h.state.getRegister(CALIBRATIONS.healthBandVersion())).toBe(2);
    // Unique tags per version: the OR-set holds BOTH records (a bare tag
    // would have silently dropped one).
    expect(h.state.allSetElements(CALIBRATIONS.explanations())).toHaveLength(2);
  });
});

describe('R-F: the $RES invariant — the resource credits are tally-only everywhere', () => {
  it('the arc (releases, holding credit, stall ticks) moves no res: register for the filers', () => {
    const h = fresh();
    runClosureArc(h, 'alice', 'bob', 'death-1');
    runClosureArc(h, 'bob', 'carol', 'death-2');
    expect(setBand(h, 'alice', 3, 5)).toBe(0);
    h.state.setRegister(ROUND_NAMES.stage(1), STAGE_RECKONED);
    expect(publish(h, 'alice', [
      { contributionId: 'death-1', submitter: 'alice', dims: { '13': 1 } },
      { contributionId: 'death-2', submitter: 'bob', dims: { '13': 1 } },
    ])).toBe(0);
    // The filers carry NO $RES beyond their standing check credits
    // (classification dims pay no bounty; the closure credit, the released
    // pool and the holding credit write tallies and the pool — never money).
    expect(neverDeclared(h, RES_NAMES.balance('alice'))).toBe(true);
    // The released pool is its OWN register, never a res: namespace entry.
    expect(CONTRIB_NAMES.resourcePool().startsWith('res:')).toBe(false);
    // The verifiers carry exactly the standing +2 per completed check (the
    // C_18 rule) and nothing more from this slice: bob checked alice's
    // closure, carol checked bob's.
    expect(logical(h, RES_NAMES.balance('bob'))).toBe(2);
    expect(logical(h, RES_NAMES.balance('carol'))).toBe(2);
  });
});
