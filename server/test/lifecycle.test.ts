import { lifecycleModel, isParticipant, LifecycleModel } from '../../client/src/wizard/lifecycle';
import { SCHEMAS } from '../../shared/src/contribution';
import { ContributionFacts } from '../../shared/src/wizard';
import { ContributionMirrorEntry } from '../../client/src/dao';
import type { FeedEvent } from '../../shared/src/feed';

const schema = SCHEMAS.get(2)!; // C_2: submit → verify → settle (single verify)

function entry(overrides: Partial<ContributionMirrorEntry> = {}): ContributionMirrorEntry {
  return {
    record: {
      contributionId: 'c-1',
      dims: { '2': 1 },
      summary: 'Built a shelf',
      evidenceRef: { hash: 'h1', uri: 'https://example.com/e', mediaType: 'text/uri-list', size: 30 },
      schemaVersion: 'v2',
    },
    submitter: 'alice',
    submittedAt: 1000,
    ...overrides,
  } as ContributionMirrorEntry;
}
const facts = (stepIndex: number, done: Record<string, number>, status = 0): ContributionFacts =>
  ({ status, stepIndex, done, submitter: 'alice' });

function verifyEvent(actor: string, at: number): FeedEvent {
  return { index: 1, type: 'contribution_verified', actor, at, round: 1, summary: 'x', targetId: 'c-1' };
}

describe('lifecycleModel', () => {
  it('renders submitted state: submit done (who/when), verify current + waiting, settle locked', () => {
    const m: LifecycleModel = lifecycleModel(schema, facts(1, { submit: 1 }), entry(), 'bob', false, []);
    expect(m.outcome).toBe('pending');
    const [sub, ver, set] = m.phases;
    expect(sub.state).toBe('complete');
    expect(sub.doneBy).toBe('alice');
    expect(sub.doneAt).toBe(1000);
    expect(ver.state).toBe('current');
    expect(ver.mayAct).toBe(true);        // bob may verify (no-self bars only alice)
    expect(ver.flow).toBeUndefined();     // flows are attached page-side, never in the pure model
    expect(set.state).toBe('locked');
  });

  it('waiting text is ROLE-based, never a member name (the domain cannot know who acts next)', () => {
    const m = lifecycleModel(schema, facts(1, { submit: 1 }), entry(), 'carol', false, []);
    expect(m.phases[1].mayAct).toBe(true);    // carol also eligible — the model says WHO MAY act, not who will
    const notMine = lifecycleModel(schema, facts(2, { submit: 1, verify: 1 }), entry(), 'bob', false, []);
    expect(notMine.phases[2].mayAct).toBe(false);
    expect(notMine.phases[2].waitingOn).toMatch(/submitter/i);
  });

  it('targeted verify waits on NAMED people; untargeted keeps the role text', () => {
    // facts carry the targeting — the waiting text names the remaining:
    const daveLocked = lifecycleModel(schema, { status: 0, stepIndex: 1, done: { submit: 1 }, submitter: 'alice', verifiers: ['bob'] }, entry(), 'dave', false, []);
    expect(daveLocked.phases[1].mayAct).toBe(false);
    expect(daveLocked.phases[1].waitingOn).toMatch(/bob/);
    // a named verifier may act — no waiting text on his view
    const named = lifecycleModel(schema, { status: 0, stepIndex: 1, done: { submit: 1 }, submitter: 'alice', verifiers: ['bob'] }, entry(), 'bob', false, []);
    expect(named.phases[1].mayAct).toBe(true);
    expect(named.phases[1].waitingOn).toBeUndefined();
    // partially targeted: only the REMAINING names show
    const partial = lifecycleModel(schema, { status: 0, stepIndex: 1, done: { submit: 1 }, submitter: 'alice', verifiers: ['bob', 'carol'] }, entry({ verifiedBy: 'bob', verifiers: ['bob'] }), 'dave', false, []);
    expect(partial.phases[1].waitingOn).toMatch(/carol/);
    expect(partial.phases[1].waitingOn).not.toMatch(/bob/);
    // untargeted (no verifiers field): the legacy role text stands — visible
    // only from a viewer who may NOT act (the submitter: no-self bars her).
    const legacy = lifecycleModel(schema, { status: 0, stepIndex: 1, done: { submit: 1 }, submitter: 'alice' }, entry(), 'alice', false, []);
    expect(legacy.phases[1].mayAct).toBe(false);
    expect(legacy.phases[1].waitingOn).toMatch(/verifier/i);
    expect(legacy.phases[1].waitingOn).not.toMatch(/bob|carol|dave/);
  });

  it('verified step annotates who verified (mirror names) + when (feed event, degrading)', () => {
    const m = lifecycleModel(schema, facts(2, { submit: 1, verify: 1 }), entry({ verifiedBy: 'bob', verifiers: ['bob'] }), 'carol', false, [verifyEvent('bob', 2000)]);
    const ver = m.phases[1];
    expect(ver.state).toBe('complete');
    expect(ver.doneBy).toBe('bob');
    expect(ver.doneAt).toBe(2000);
    // Degrade: no matching event → who stays, when drops.
    const m2 = lifecycleModel(schema, facts(2, { submit: 1, verify: 1 }), entry({ verifiedBy: 'bob', verifiers: ['bob'] }), 'carol', false, []);
    expect(m2.phases[1].doneBy).toBe('bob');
    expect(m2.phases[1].doneAt).toBeUndefined();
  });

  it('settled outcome renders the terminal banner data + allComplete', () => {
    const acc = lifecycleModel(schema, facts(3, { submit: 1, verify: 1, settle: 1 }, 1), entry({ settledBy: 'alice' }), 'bob', false, []);
    expect(acc.outcome).toBe('accepted');
    expect(acc.phases.map((p) => p.state)).toEqual(['complete', 'complete', 'complete']);
    const rej = lifecycleModel(schema, facts(2, { submit: 1, verify: 1 }, 2), entry({ verdict: false, verdictReason: 'not findable', verifiedBy: 'bob' }), 'alice', false, []);
    expect(rej.outcome).toBe('rejected');
    expect(rej.phases[1].note).toBe('not findable');
  });

  it('unknown schema version / unknown lifecycle renders read-only phases without turn info', () => {
    const m = lifecycleModel(schema, { status: -1, stepIndex: 0, done: { submit: 1 }, submitter: 'alice' }, entry(), 'bob', false, []);
    expect(m.readOnly).toBe(true);
    expect(m.phases.every((p) => p.mayAct === false)).toBe(true);
  });

  it('all-parties partial verify shows progress and stays current', () => {
    const c1 = SCHEMAS.get(1)!;
    const m = lifecycleModel(c1, facts(1, { submit: 1, verify: 1 }), entry({ record: { contributionId: 'c-1', dims: { '1': 1 }, summary: 'x', evidenceRef: { hash: 'h', uri: 'u', mediaType: 'text/uri-list', size: 3 }, schemaVersion: 'v2' }, verifiedBy: 'bob', verifiers: ['bob'] } as Partial<ContributionMirrorEntry>), 'carol', false, []);
    expect(m.phases[1].state).toBe('current');
    expect(m.phases[1].progress).toEqual({ done: 1, required: 2 });
    // The partial phase shows no verdict note — note rides DONE phases only.
    expect(m.phases[1].note).toBeUndefined();
  });

  it('a completed two-verifier phase credits BOTH verifiers', () => {
    const c1 = SCHEMAS.get(1)!;
    const mirror: Partial<ContributionMirrorEntry> = {
      record: { contributionId: 'c-1', dims: { '1': 1 }, summary: 'x', evidenceRef: { hash: 'h', uri: 'u', mediaType: 'text/uri-list', size: 3 }, schemaVersion: 'v2' },
      verifiedBy: 'carol', verifiers: ['bob', 'carol'],
    };
    const m = lifecycleModel(c1, facts(2, { submit: 1, verify: 2 }), entry(mirror as Partial<ContributionMirrorEntry>), 'alice', false, [verifyEvent('bob', 2000), verifyEvent('carol', 3000)]);
    expect(m.phases[1].state).toBe('complete');
    expect(m.phases[1].doneBy).toBe('bob & carol');
    expect(m.phases[1].doneAt).toBe(3000);
  });

  it('the completion timestamp is order-independent on the feed array (dao serves newest-first)', () => {
    const m = lifecycleModel(schema, facts(2, { submit: 1, verify: 1 }), entry({ verifiedBy: 'bob', verifiers: ['bob'] }), 'carol', false, [verifyEvent('bob', 2000), verifyEvent('alice', 1000)]);
    // newest-first (as the dao's accessor serves it): bob's 2000 is the
    // completion at; the older event must not win by array position.
    expect(m.phases[1].doneAt).toBe(2000);
  });

  describe('the milestone claim (slice #6g, C_7: two verify phases)', () => {
    const c7 = SCHEMAS.get(7)!;
    const c7Entry = entry({ verifiers: ['bob'] } as Partial<ContributionMirrorEntry>);

    it('the schema renders FOUR phases — both verify phases walk by the step register, data-only', () => {
      // Submitted: M1 current, M2 locked behind it (the register gates the
      // order — milestone N completes only when N−1 has).
      const submitted = lifecycleModel(c7, facts(1, { submit: 1 }), c7Entry, 'alice', false, []);
      expect(submitted.phases.map((p) => p.stepId)).toEqual(['submit', 'verify', 'verify-2', 'settle']);
      expect(submitted.phases[1].state).toBe('current');
      expect(submitted.phases[1].progress).toEqual({ done: 0, required: 1 });
      expect(submitted.phases[2].state).toBe('locked');
      expect(submitted.phases[2].progress).toEqual({ done: 0, required: 1 });
      // M1 complete: the register advanced to M2 — its own current phase.
      const atM2 = lifecycleModel(c7, facts(2, { submit: 1, verify: 1 }), c7Entry, 'bob', false, [verifyEvent('bob', 2000)]);
      expect(atM2.phases[1].state).toBe('complete');
      expect(atM2.phases[1].doneBy).toBe('bob');   // the done-phase annotation keys the VERIFY OP, not the id
      expect(atM2.phases[1].doneAt).toBe(2000);
      expect(atM2.phases[2].state).toBe('current');
      expect(atM2.phases[3].state).toBe('locked');
      // Both gates done: the rail is at settle.
      const atSettle = lifecycleModel(c7, facts(3, { submit: 1, verify: 1, 'verify-2': 1 }), c7Entry, 'alice', false, []);
      expect(atSettle.phases[2].state).toBe('complete');
      expect(atSettle.phases[3].state).toBe('current');
    });

    it('the second gate waits on the MILESTONE text (the targeted-name text belongs to the first gate)', () => {
      // On the named verifier's own page he may act (no waiting text); the
      // filer's page names the phase instead.
      const bobsView = lifecycleModel(c7, facts(2, { submit: 1, verify: 1 }), c7Entry, 'bob', false, []);
      expect(bobsView.phases[2].mayAct).toBe(true);
      expect(bobsView.phases[2].waitingOn).toBeUndefined();
      const aliceView = lifecycleModel(c7, facts(2, { submit: 1, verify: 1 }), c7Entry, 'alice', false, []);
      expect(aliceView.phases[2].mayAct).toBe(false);
      expect(aliceView.phases[2].waitingOn).toBe('awaiting the second milestone check');
    });
  });
});

  describe('the multi-party acceptance lines (slice #6n: C_8 + C_6)', () => {
    const c8 = SCHEMAS.get(8)!;
    const c6 = SCHEMAS.get(6)!;
    const atSettle = (done: Record<string, number>) => facts(2, done);
    const disputeEntry = entry({ dims: { '8': 1 } } as Partial<ContributionMirrorEntry>);
    const jointEntry = entry({ dims: { '6': 1 } } as Partial<ContributionMirrorEntry>);

    it('a C_8 settlement at step-wait renders the acceptance count from the facts (none yet / one)', () => {
      // The settle gate's machine truth rides the FACTS (the store's
      // acceptance read) — the pure model never enumerates OR-sets itself.
      // None yet:
      const noneFacts = { ...atSettle({ submit: 1, verify: 1 }), acceptance: { acceptedBy: [] as string[], required: 2 } };
      const none = lifecycleModel(c8, noneFacts, disputeEntry, 'bob', false, []);
      expect(none.phases[2].state).toBe('current');
      expect(none.phases[2].mayAct).toBe(false);
      expect(none.phases[2].waitingOn).toBe("awaiting both parties' acceptance — none yet");
      // One signed:
      const oneFacts = { ...atSettle({ submit: 1, verify: 1 }), acceptance: { acceptedBy: ['carol'], required: 2 } };
      const one = lifecycleModel(c8, oneFacts, disputeEntry, 'bob', false, []);
      expect(one.phases[2].waitingOn).toBe("awaiting both parties' acceptance — carol accepted");
    });

    it('with every required signature standing the settle line falls back to the submitter role text', () => {
      const bothFacts = { ...atSettle({ submit: 1, verify: 1 }), acceptance: { acceptedBy: ['carol', 'eve'], required: 2 } };
      const both = lifecycleModel(c8, bothFacts, disputeEntry, 'bob', false, []);
      expect(both.phases[2].waitingOn).toMatch(/submitter/i);
    });

    it('a C_6 joint build names the CO-AUTHOR (the required count is 1)', () => {
      const coFacts = { ...atSettle({ submit: 1, verify: 1 }), acceptance: { acceptedBy: [] as string[], required: 1 } };
      const co = lifecycleModel(c6, coFacts, jointEntry, 'bob', false, []);
      expect(co.phases[2].waitingOn).toBe("awaiting the co-author's acceptance");
      const doneFacts = { ...atSettle({ submit: 1, verify: 1 }), acceptance: { acceptedBy: ['carol'], required: 1 } };
      const done = lifecycleModel(c6, doneFacts, jointEntry, 'bob', false, []);
      expect(done.phases[2].waitingOn).toMatch(/submitter/i);
    });
  });

describe('isParticipant', () => {
  const factsOpen = facts(1, { submit: 1 });
  it('submitter is always a participant', () => {
    expect(isParticipant(entry(), 'alice', false, schema, factsOpen)).toBe(true);
  });
  it('an eligible actor at the current step participates', () => {
    expect(isParticipant(entry(), 'bob', false, schema, factsOpen)).toBe(true);   // verifier role
    expect(isParticipant(entry(), 'carol', false, schema, factsOpen)).toBe(true); // verifiers are a class, not a fixed person
  });
  it('custodians see everything; outsiders at terminal steps stay out (already-acted keeps prior verifiers in)', () => {
    expect(isParticipant(entry(), 'dave', true, schema, factsOpen)).toBe(true);
    const settled = facts(3, { submit: 1, verify: 1, settle: 1 }, 1);
    expect(isParticipant(entry({ verifiers: ['bob'] } as Partial<ContributionMirrorEntry>), 'bob', false, schema, settled)).toBe(true);
    expect(isParticipant(entry(), 'dave', false, schema, settled)).toBe(false);
    expect(isParticipant(entry(), 'dave', false, schema, factsOpen)).toBe(true); // dave may STILL act (eligible verifier class)
  });
  it('an acceptance PARTY is a claim participant from the start (slice #6n)', () => {
    // The disputants (C_8) and the co-author (C_6) are named by the claim
    // payload — they must reach the lifecycle page to sign their acceptance,
    // at every phase (the tie names them, the machine enforces the timing).
    const settled = facts(3, { submit: 1, verify: 1, settle: 1 }, 1);
    expect(isParticipant(entry({ partyA: 'carol' } as Partial<ContributionMirrorEntry>), 'carol', false, schema, settled)).toBe(true);
    expect(isParticipant(entry({ partyB: 'eve' } as Partial<ContributionMirrorEntry>), 'eve', false, schema, settled)).toBe(true);
    expect(isParticipant(entry({ jointWith: 'carol' } as Partial<ContributionMirrorEntry>), 'carol', false, schema, settled)).toBe(true);
    // An unnamed outsider stays out at a terminal step (the standing rule).
    expect(isParticipant(entry({ partyA: 'carol' } as Partial<ContributionMirrorEntry>), 'dave', false, schema, settled)).toBe(false);
  });
});
