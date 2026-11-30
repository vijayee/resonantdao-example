// C_4 Emperor (slice #6k) — the adopted-governance credit, embedded on the
// execute op (the C_11 idiom, one handler over): at a COMPLETED execute op
// (proposalExecuted flips), the proposal's CREATOR's C_4 tally +=
// dimensionDeltaFor(4, 1) × alphaFor(4) (match 1, no harm term — the exec op
// carries none).
//
// The creator resolution: the CREATE op's signer is the creator, stamped into
// CONTRIB_NAMES.creator(proposalId) (an OR-set, tag `create:${signer}`) — the
// machine's authorship pin (the owner-set idiom). The execute handler cannot
// enumerate that registry, so the credited candidate resolves as the exec
// payload's OPTIONAL `creator` re-carry (the C_19/C_5 pattern) falling back to
// the op's own signer, and the candidate must be IN the machine pin — a
// forged re-carry names the credit's TARGET correctly or credits nobody; it
// can never credit a non-creator. "Proposing alone earns nothing": the
// executed register is the once-guard — the same register also rejects a
// re-execution (E-B), so one exec ever credits.
import { HandlerState, HandlerOperation } from 'crabs-wasm';
import { DIMENSIONS, REG_SCALE } from '../../shared/src/contribution';
import {
  makeCreateProposalHandler,
  makeExecuteHandler,
  makeVoteHandler,
} from '../../shared/src/handlers';
import { CALIBRATIONS, CONTRIB_NAMES, RES_NAMES, STATE_NAMES, TOKEN_NAMES } from '../../shared/src/policies';
import { ExecutePayload, ProposalPayload, VotePayload } from '../../shared/src/types';

// The mock surface mirrors c11-c0-credits.test.ts (real handlers, real register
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
    this.addORSet(name);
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

// Shared fixture idioms (matching c9-discovery.test.ts exec fixtures): real
// handlers only so every arc's registers are handler-stamped.
function makeOp(type: string, signerId: string, payload: object): HandlerOperation {
  return {
    type,
    signerId,
    nodeId: 'browser',
    payload: JSON.stringify(payload),
    resources: [],
  };
}

function proposalPayload(proposalId: string): ProposalPayload {
  return {
    proposalId,
    title: 'Adopt the governance act',
    description: 'the decision the DAO takes',
    proposalType: 'direct',
    options: ['Yes', 'No'],
    expiresAt: 1000 + 60_000,
  };
}

// A fresh harness: four members wired (alice the creator, dave the third-party
// executor), every handler stamped against the same node.
function fresh() {
  const node = new MockNode();
  const state = new MockState(node);
  for (const u of ['alice', 'bob', 'carol', 'dave']) {
    state.setAdd(STATE_NAMES.members, u, u);
  }
  const create = makeCreateProposalHandler(node, { getTimeMs: () => 1000 });
  const vote = makeVoteHandler({ getTimeMs: () => 1000 });
  const execute = makeExecuteHandler(node, { getTimeMs: () => 1000 });
  return {
    node,
    state,
    createProposal: (proposalId: string, creator = 'alice') =>
      expect(create(state, makeOp('create_proposal', creator, proposalPayload(proposalId)))).toBe(0),
    vote: (voter: string, proposalId: string) =>
      expect(vote(state, makeOp('vote', voter, { proposalId, choice: 0 } as VotePayload))).toBe(0),
    execute: (executor: string, proposalId: string, creator?: string) =>
      execute(state, makeOp('execute', executor, {
        proposalId,
        ...(creator !== undefined ? { creator } : {}),
      } as ExecutePayload)),
    tally: (username: string, dimIndex: number) =>
      (state.getRegister(CONTRIB_NAMES.dimensionBalance(username, dimIndex)) || 0) / REG_SCALE,
    res: (username: string) =>
      (state.getRegister(RES_NAMES.balance(username)) || 0) / REG_SCALE,
  };
}

// A register the machine never declared: getRegister reads 0 on both the mock
// and the real wasm, so absence is pinned against the node's wiring map — the
// register was never addRegister'd at all.
function neverDeclared(node: MockNode, register: string): boolean {
  return !node.registers.has(register);
}

// The adoption arc: create (alice the creator) → quorum → any exec. The exec
// fires BEFORE expiry on a 2-of-2 majority (the threshold met), so the
// executed register flips on the drive through.
function adopted(h: ReturnType<typeof fresh>, proposalId: string, executor = 'alice', creator?: string): void {
  h.createProposal(proposalId);
  h.vote('bob', proposalId);
  h.vote('carol', proposalId);
  expect(h.state.setContains(CONTRIB_NAMES.creator(proposalId), 'alice')).toBe(true); // the machine pin
  expect(h.execute(executor, proposalId, creator)).toBe(0);
  expect(h.state.getRegister(TOKEN_NAMES.proposalExecuted(proposalId))).toBe(1);
}

describe('C_4 Emperor: the adopted-governance credit (slice #6k)', () => {
  // Contracts:
  // E-A: the execute op credits the proposal's CREATOR's C_4 tally (delta =
  //      dimensionDeltaFor(4, 1) × the unset-alpha default 1) — the C_11
  //      block's exact shape — and the exec op's standing effects are
  //      UNTOUCHED (passed/winner/executed registers and the executed set as
  //      before the credit; nobody else's tally; no $RES/RCT register moves).
  // E-A (seeded): a seeded alpha(4)=2 scales the same credit to 2.
  // E-A (re-carry): a THIRD-PARTY exec re-carrying the true creator on the
  //      payload credits the creator (the C_19 pattern; the machine pin
  //      decides). A FORGED re-carry credits nobody.
  // E-B: the executed register is the once-guard — a re-execution is rejected
  //      (-1) and adds NOTHING.
  // E-C: the credit moves no $RES balance.
  // E-D: a proposal that never EXECUTES never credits (the pre-threshold exec
  //      no-ops the flip) — proposing alone earns nothing.
  it('E-A. the creator-exec credits the creator; the exec’s standing effects untouched', () => {
    const h = fresh();
    adopted(h, 'p-adopt');
    expect(h.tally('alice', 4)).toBe(1);
    // The credited member ONLY: bob/carol/dave — voters and executor alike —
    // never gain a C_4 tally.
    expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('bob', 4))).toBe(true);
    expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('carol', 4))).toBe(true);
    expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('dave', 4))).toBe(true);
    // The exec's own effects stand exactly as before the credit block.
    expect(h.state.getRegister(TOKEN_NAMES.proposalPassed('p-adopt'))).toBe(1);
    expect(h.state.getRegister(TOKEN_NAMES.proposalWinner('p-adopt'))).toBe(1); // option 0 + 1
    expect(h.state.setContains(STATE_NAMES.executedProposals, 'p-adopt')).toBe(true);
  });

  it('E-A (seeded). alpha(4)=2 scales the same credit to 2.000', () => {
    const h = fresh();
    try { h.node.addRegister(CALIBRATIONS.alpha(4), 2 * REG_SCALE); } catch { /* wiring */ }
    adopted(h, 'p-adopt');
    expect(h.tally('alice', 4)).toBe(2);
  });

  it('E-A (re-carry). a third-party exec re-carrying the true creator credits HIM; a forged re-carry credits nobody', () => {
    const h = fresh();
    adopted(h, 'p-adopt', 'dave', 'alice'); // dave fires; the payload re-carries alice
    expect(h.tally('alice', 4)).toBe(1);
    expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('dave', 4))).toBe(true);
    // The forged re-carry: the pin denies the non-creator — the op still
    // executes (its standing effects are independent of the credit), but the
    // C_4 tally credits NOBODY.
    const h2 = fresh();
    h2.createProposal('p-forge');
    h2.vote('bob', 'p-forge');
    h2.vote('carol', 'p-forge');
    expect(h2.execute('dave', 'p-forge', 'mallory')).toBe(0);
    expect(h2.state.getRegister(TOKEN_NAMES.proposalExecuted('p-forge'))).toBe(1);
    expect(h2.tally('mallory', 4)).toBe(0);
    expect(h2.tally('alice', 4)).toBe(0);
    expect(h2.tally('dave', 4)).toBe(0);
  });

  it('E-B. the re-execution is rejected — the once-guard adds NOTHING', () => {
    const h = fresh();
    adopted(h, 'p-adopt');
    expect(h.tally('alice', 4)).toBe(1);
    expect(h.execute('alice', 'p-adopt')).toBe(-1);
    expect(h.tally('alice', 4)).toBe(1);
  });

  it('E-C. the credit moves no res: register', () => {
    const h = fresh();
    try { h.node.addRegister(RES_NAMES.balance('alice'), 3.5 * REG_SCALE); } catch { /* wiring */ }
    adopted(h, 'p-adopt');
    expect(h.tally('alice', 4)).toBe(1);
    expect(h.res('alice')).toBe(3.5); // $RES stands — contribution-token credits only
  });

  it('E-D. a proposal that never EXECUTES never credits', () => {
    const h = fresh();
    h.createProposal('p-open');
    h.vote('bob', 'p-open'); // quorum unmet: the exec drive-through no-ops below threshold
    expect(h.execute('alice', 'p-open')).toBe(0);
    expect(h.state.getRegister(TOKEN_NAMES.proposalExecuted('p-open'))).toBe(0);
    expect(h.tally('alice', 4)).toBe(0);
    expect(neverDeclared(h.node, CONTRIB_NAMES.dimensionBalance('alice', 4))).toBe(true);
  });
});

describe('C_4 joins the registry (slice #6k)', () => {
  // The C_11/C_17/C_20/C_21 idiom: an EMBEDDED rule — implemented, never
  // pickable (it surfaces through the execute flow, never as a claim type).
  it('w9k. DIMENSIONS[4] is implemented and NOT pickable', () => {
    expect(DIMENSIONS[4].code).toBe('C_4');
    expect(DIMENSIONS[4].implemented).toBe(true);
    expect(DIMENSIONS[4].pickable).toBe(false);
  });
});
