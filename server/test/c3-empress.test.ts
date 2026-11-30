// C_3 Empress (slice #6l) — the NURTURE multiplier, the campaign's last
// EMBEDDED hook:
//   - The declaration op `declare_mentoring` (mentor-signed payload
//     `{mentee}`): both members, ≠ self, and the PAIR once-guard — a mentor
//     may nurture several distinct mentees, but never the same mentee twice
//     (setContains on the per-mentor `mentoring:` OR-set is the guard).
//   - The C_3 hook (the settle handler, at an ACCEPTED settle whose record
//     re-carries a machine-pinned mentor): the mentor's C_3 tally += a 25%
//     share of the mentee's CREDITED tally for the record's dims. The #5
//     finding settled the timing — the tally credits fired at the FINAL
//     VERIFY, so the share READS the mentee's already-credited
//     dimensionBalance registers raw (per-mille units; an unset read is ~ 0)
//     instead of re-deriving the delta. The mentor's delta rounds ONCE
//     (toRegisterUnits(base × 0.25)) and accumulates per-mille. The share
//     itself is ONCE-GATED per pair per round
//     (`nurturePaid(mentor, mentee, round)` 0→1) — a second settle inside
//     the round still succeeds but pays nothing; the NEXT round re-shares
//     against the then-live tallies. $RES untouched (tally-only).
import { HandlerState, HandlerOperation } from 'crabs-wasm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DIMENSIONS,
  REG_SCALE,
  SCHEMA_VERSION,
} from '../../shared/src/contribution';
import {
  makeDeclareMentoringHandler,
  makeSettleContributionHandler,
  makeSubmitContributionHandler,
  makeVerifyContributionHandler,
} from '../../shared/src/handlers';
import {
  CALIBRATIONS,
  CONTRIB_NAMES,
  POLICIES,
  RES_NAMES,
  RCT_NAMES,
  ROUND_NAMES,
  STATE_NAMES,
} from '../../shared/src/policies';
import { CONSEQUENTIAL_OPS, feedEventFromOp, FeedEvent } from '../../shared/src/feed';
import {
  ContributionPayload,
  DeclareMentoringPayload,
  SettleContributionPayload,
  VerifyContributionPayload,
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
    // Real CRABS dedupes OR-Set adds by TAG: a reused tag silently drops the
    // earlier element. The mock mirrors it, so a tag-collision regression
    // fails HERE, not on a real replica.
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

// Shared fixture idioms (c11-c0-credits.test.ts): real handlers only.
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
    contributionId: 'c-1', submitter: 'bob', dims: { '2': 1 }, stepId: 'verify',
    pass: true, reason: 'checks out', schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as VerifyContributionPayload);
}

function settleOp(signer: string, payload: Partial<SettleContributionPayload>): HandlerOperation {
  return makeOp('settle_contribution', signer, {
    contributionId: 'c-1', submitter: 'bob', reason: 'the record is real',
    dims: { '2': 1 }, schemaVersion: SCHEMA_VERSION,
    ...payload,
  } as SettleContributionPayload);
}

// A fresh harness: four members wired (alice the mentor, bob the mentee,
// carol + dave the spare verifiers), every handler stamped against the same
// node.
function fresh() {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob', 'carol', 'dave']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  return {
    node,
    state,
    declare: makeDeclareMentoringHandler(node),
    submit: makeSubmitContributionHandler(node, { getTimeMs: () => 1000 }),
    verify: makeVerifyContributionHandler(node, { getTimeMs: () => 2000 }),
    settle: makeSettleContributionHandler(node, { getTimeMs: () => 4000 }),
  };
}

// Fractional-bearing registers store Math.round(value × 1000) — the helper
// divides by REG_SCALE, so the expectations read as logical tallies (the
// spine-credit suites' `logical` idiom).
function logical(node: MockNode, state: MockState, register: string): number {
  void node;
  return (state.getRegister(register) || 0) / REG_SCALE;
}

// A register the machine never declared: getRegister reads 0 on both the mock
// and the real wasm, so absence is pinned against the node's wiring map.
function neverDeclared(node: MockNode, register: string): boolean {
  return !node.registers.has(register);
}

// The nurture fixture: alice declares mentoring for bob; bob's Recording
// claim (dims '2') goes to carol — the completing check whose tally write the
// share later reads is the mentee's credited dim-2 register. Returns the
// contributionId used, so the settle helper can address it.
function mentorAndSubmit(h: ReturnType<typeof fresh>, contributionId = 'c-1', dims: Record<string, number> = { '2': 1 }, verifier = 'carol') {
  expect(h.declare(h.state, makeOp('declare_mentoring', 'alice', { mentee: 'bob' } as DeclareMentoringPayload))).toBe(0);
  expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({
    contributionId,
    dims,
    summary: 'the mentee’s proven record',
    verifiers: [verifier],
  })))).toBe(0);
}

describe('C_3 declare: the mentoring declaration (slice #6l)', () => {
  it('N-A. a happy declare returns 0 and stamps the mentor’s registry set', () => {
    const h = fresh();
    expect(h.declare(h.state, makeOp('declare_mentoring', 'alice', { mentee: 'bob' } as DeclareMentoringPayload))).toBe(0);
    expect(h.state.setContains(CONTRIB_NAMES.mentoring('alice'), 'bob')).toBe(true);
  });

  it('N-A. the pair once-guard: the same pair -1, other pairs fine', () => {
    const h = fresh();
    expect(h.declare(h.state, makeOp('declare_mentoring', 'alice', { mentee: 'bob' } as DeclareMentoringPayload))).toBe(0);
    // The SAME mentor/mentee pair is a rejected re-declare.
    expect(h.declare(h.state, makeOp('declare_mentoring', 'alice', { mentee: 'bob' } as DeclareMentoringPayload))).toBe(-1);
    // A mentor may nurture SEVERAL distinct mentees; another mentor may
    // declare the same mentee (the machine's guard is per PAIR; the
    // client-side single-mentor screen lives in the panel's eligibility
    // read — the settle re-carries one mentor, the machine's truth).
    expect(h.declare(h.state, makeOp('declare_mentoring', 'alice', { mentee: 'carol' } as DeclareMentoringPayload))).toBe(0);
    expect(h.declare(h.state, makeOp('declare_mentoring', 'carol', { mentee: 'bob' } as DeclareMentoringPayload))).toBe(0);
    expect(h.state.setContains(CONTRIB_NAMES.mentoring('alice'), 'carol')).toBe(true);
    expect(h.state.setContains(CONTRIB_NAMES.mentoring('carol'), 'bob')).toBe(true);
    expect(h.state.getSetSize(CONTRIB_NAMES.mentoring('alice'))).toBe(2);
  });

  it('N-C. self-mentoring and non-members are rejected', () => {
    const h = fresh();
    expect(h.declare(h.state, makeOp('declare_mentoring', 'alice', { mentee: 'alice' } as DeclareMentoringPayload))).toBe(-1);
    expect(h.declare(h.state, makeOp('declare_mentoring', 'alice', { mentee: 'ghost' } as DeclareMentoringPayload))).toBe(-1);
    expect(h.declare(h.state, makeOp('declare_mentoring', 'ghost', { mentee: 'bob' } as DeclareMentoringPayload))).toBe(-1);
    expect(neverDeclared(h.node, CONTRIB_NAMES.mentoring('alice'))).toBe(true);
    expect(neverDeclared(h.node, CONTRIB_NAMES.mentoring('ghost'))).toBe(true);
  });
});

describe('C_3 settle: the nurture share reads the mentee’s credited tallies', () => {
  it('N-B. the accepted settle pays the mentor 25% of the mentee’s credited tally', () => {
    const h = fresh();
    mentorAndSubmit(h);
    expect(h.verify(h.state, verifyOp('carol', {}))).toBe(0);
    // The verify-era credit: bob's Recording tally (match 1 × alpha 1 × harm
    // 1) sits at 1 in the machine BEFORE the settle — the share's read base.
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 2))).toBe(1);
    expect(h.settle(h.state, settleOp('bob', { mentor: 'alice' }))).toBe(0);
    // The mentor's C_3 tally: 0.25 of the read base, rounded to per-mille.
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(0.25);
    // The once-gate stamps exactly one pair/round register.
    expect(h.state.getRegister(CONTRIB_NAMES.nurturePaid('alice', 'bob', 1))).toBe(1);
    // The mentee earns no nurture credit and keeps their own tally verbatim.
    expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('bob', 3))).toBe(true);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 2))).toBe(1);
  });

  it('N-B (seeded alpha). alpha(2)=2 scales the read base — the share rides the credited tally', () => {
    const h = fresh();
    try { h.node.addRegister(CALIBRATIONS.alpha(2), 2 * REG_SCALE); } catch { /* wiring */ }
    mentorAndSubmit(h);
    expect(h.verify(h.state, verifyOp('carol', {}))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 2))).toBe(2);
    expect(h.settle(h.state, settleOp('bob', { mentor: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(0.5);
  });

  it('N-B. a second settle of the pair in the SAME round pays nothing — the op still succeeds', () => {
    const h = fresh();
    mentorAndSubmit(h, 'c-bob-1');
    expect(h.verify(h.state, verifyOp('carol', { contributionId: 'c-bob-1' }))).toBe(0);
    expect(h.settle(h.state, settleOp('bob', { contributionId: 'c-bob-1', mentor: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(0.25);
    // Bob's SECOND contribution in the same round verifies (dave — carol is
    // reciprocity-barred now) and settles: the pair's once-register kills the
    // share, but the SETTLE itself completes (the settle is legitimate; only
    // the share is once-gated).
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({
      contributionId: 'c-bob-2',
      summary: 'the mentee’s second record',
      verifiers: ['dave'],
    })))).toBe(0);
    expect(h.verify(h.state, verifyOp('dave', { contributionId: 'c-bob-2' }))).toBe(0);
    // The verify doubled bob's credited tally — the gate still holds it back.
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 2))).toBe(2);
    expect(h.settle(h.state, settleOp('bob', { contributionId: 'c-bob-2', mentor: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(0.25);
    expect(h.state.getRegister(CONTRIB_NAMES.status('c-bob-2'))).toBe(1);
  });

  it('N-B. the NEXT round re-shares against the then-live tallies', () => {
    const h = fresh();
    mentorAndSubmit(h);
    expect(h.verify(h.state, verifyOp('carol', {}))).toBe(0);
    expect(h.settle(h.state, settleOp('bob', { mentor: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(0.25);
    // Round 2: the once-register is per (pair, round) — a fresh round opens
    // the gate, and the share reads the mentee's LIVE tally (two records
    // credited now).
    h.state.setRegister(ROUND_NAMES.current(), 2, 'admin');
    expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({
      contributionId: 'c-bob-3',
      summary: 'the mentee’s round-two record',
      verifiers: ['alice'],
    })))).toBe(0);
    expect(h.verify(h.state, verifyOp('alice', { contributionId: 'c-bob-3' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('bob', 2))).toBe(2);
    expect(h.settle(h.state, settleOp('bob', { contributionId: 'c-bob-3', mentor: 'alice' }))).toBe(0);
    // 25% of 2 = 0.5 this round; the mentor's total accumulates per-mille.
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(0.75);
    expect(h.state.getRegister(CONTRIB_NAMES.nurturePaid('alice', 'bob', 2))).toBe(1);
  });

  it('N-C. an un-declared or forged mentor re-carry credits nobody', () => {
    // No declaration at all: the plain settle keeps its standing effects and
    // the share never fires.
    {
      const h = fresh();
      expect(h.submit(h.state, makeOp('submit_contribution', 'bob', submitOp({ verifiers: ['carol'] })))).toBe(0);
      expect(h.verify(h.state, verifyOp('carol', {}))).toBe(0);
      expect(h.settle(h.state, settleOp('bob', { mentor: 'alice' }))).toBe(0);
      expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(true);
      expect(neverDeclared(h.node, CONTRIB_NAMES.nurturePaid('alice', 'bob', 1))).toBe(true);
    }
    // A FORGED name (nobody's declared mentor) credits nobody — pin fails.
    {
      const h = fresh();
      mentorAndSubmit(h);
      expect(h.verify(h.state, verifyOp('carol', {}))).toBe(0);
      expect(h.settle(h.state, settleOp('bob', { mentor: 'carol' }))).toBe(0);
      expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('carol', 3))).toBe(true);
      expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(true);
    }
    // No dims re-carry (legacy settle shape): no base, no share, no stamp.
    {
      const h = fresh();
      mentorAndSubmit(h);
      expect(h.verify(h.state, verifyOp('carol', {}))).toBe(0);
      expect(h.settle(h.state, settleOp('bob', { mentor: 'alice', dims: undefined, schemaVersion: undefined }))).toBe(0);
      expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(true);
      expect(neverDeclared(h.node, CONTRIB_NAMES.nurturePaid('alice', 'bob', 1))).toBe(true);
    }
    // A zero-credited mentee dims set consumes the pair's round gate honestly
    // (the pin passed; the share's base is empty): a C_18 (verifying) record
    // is wired but the verify handler credits NO tally for it — dim 18's
    // register never comes to exist, so the raw read is 0 and the share
    // writes nothing.
    {
      const h = fresh();
      mentorAndSubmit(h, 'c-zero', { '18': 1 }, 'carol');
      expect(h.verify(h.state, verifyOp('carol', { contributionId: 'c-zero', dims: { '18': 1 } }))).toBe(0);
      expect(h.settle(h.state, settleOp('bob', { contributionId: 'c-zero', mentor: 'alice', dims: { '18': 1 } }))).toBe(0);
      expect(h.state.getRegister(CONTRIB_NAMES.nurturePaid('alice', 'bob', 1))).toBe(1);
      expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(true);
    }
  });
});

describe('C_3 invariants (N-D) + the policy/feed pairing (N-E)', () => {
  it('N-D. the share moves no $RES or RCT register — tally-only', () => {
    const h = fresh();
    try { h.node.addRegister(RES_NAMES.balance('alice'), 5 * REG_SCALE); } catch { /* wiring */ }
    try { h.node.addRegister(RCT_NAMES.balance('alice'), 4 * REG_SCALE); } catch { /* wiring */ }
    mentorAndSubmit(h);
    expect(h.verify(h.state, verifyOp('carol', {}))).toBe(0);
    expect(h.settle(h.state, settleOp('bob', { mentor: 'alice' }))).toBe(0);
    expect(logical(h.node, h.state, CONTRIB_NAMES.dimensionBalance('alice', 3))).toBe(0.25);
    // The mentor's seeded balances are EXACTLY where they were; the mentee's
    // bounty (recording 3, plus carol's per-check 2) rode the VERIFY, not
    // the share.
    expect(logical(h.node, h.state, RES_NAMES.balance('alice'))).toBe(5);
    expect(logical(h.node, h.state, RCT_NAMES.balance('alice'))).toBe(4);
  });

  it('N-E. the policy line is the member-or-custodian class and is PAIRED on both nodes', () => {
    expect(POLICIES.declare_mentoring).toBe('role:member OR role:custodian');
    const serverSrc = readFileSync(join(__dirname, '..', 'src', 'crabs.ts'), 'utf8');
    const clientSrc = readFileSync(join(__dirname, '..', '..', 'client', 'src', 'dao.ts'), 'utf8');
    const pairing = "this.node.setPolicy('declare_mentoring', POLICIES.declare_mentoring);";
    expect(serverSrc).toContain(pairing);
    expect(clientSrc).toContain(pairing);
    const serverWire = "registerHandlerJs('declare_mentoring', makeDeclareMentoringHandler(this.node));";
    expect(serverSrc).toContain(serverWire);
    expect(clientSrc).toContain(serverWire);
  });

  it('N-E. C_3 is implemented but stays unpickable (embedded)', () => {
    expect(DIMENSIONS[3].implemented).toBe(true);
    expect(DIMENSIONS[3].pickable).toBe(false);
  });

  it('N-E. the feed mirrors declare_mentoring — "X nurtures Y\'s growth"', () => {
    expect(CONSEQUENTIAL_OPS.has('declare_mentoring')).toBe(true);
    const ev = feedEventFromOp(
      'declare_mentoring', 'alice',
      JSON.stringify({ mentee: 'bob' }), 12000, 1, 30,
    ) as FeedEvent;
    expect(ev!.type).toBe('mentoring_declared');
    expect(ev!.summary).toBe("alice nurtures bob's growth");
  });
});
