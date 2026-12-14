import { validateStep, flowSteps, FlowDefinition, FlowStep } from '../../client/src/wizard/types';
import { claimTieSteps } from '../../client/src/wizard/flows/claim-steps';

describe('validateStep', () => {
  const choice: FlowStep = { kind: 'choice', id: 'decision', title: 'Decision', options: [] };
  const text: FlowStep = { kind: 'text', id: 'reason', title: 'Reason' };
  const review: FlowStep = { kind: 'review' };

  it('requires exactly one choice selection', () => {
    expect(validateStep(choice, {})).toBe('Choose one to continue.');
    expect(validateStep(choice, { decision: '' })).toBe('Choose one to continue.');
    expect(validateStep(choice, { decision: 'yes' })).toBeNull();
  });

  it('requires non-empty trimmed text', () => {
    expect(validateStep(text, {})).toBe('A written note is required.');
    expect(validateStep(text, { reason: '   ' })).toBe('A written note is required.');
    expect(validateStep(text, { reason: ' checks out ' })).toBeNull();
  });

  it('review steps are always valid', () => {
    expect(validateStep(review, {})).toBeNull();
  });

  it('members steps require EXACTLY count selections', () => {
    // The screened eligible list rides on the kind (options); the answer
    // serializes as a comma-joined string of the picked names. count may be a
    // number or a function of the answers so far (slice #4c: targeted
    // verification needs the schema's verify requirement count).
    const fixed: FlowStep = { kind: 'members', id: 'verifiers', title: 'Verifiers', options: ['bob', 'carol'], count: 1 };
    const dynamic: FlowStep = {
      kind: 'members', id: 'verifiers', title: 'Verifiers', options: ['bob', 'carol'],
      count: (a) => Number(a.dim === '1' ? 2 : 1),
    };
    expect(validateStep(fixed, {})).toBe('Choose exactly 1 verifier(s).');
    expect(validateStep(fixed, { verifiers: 'bob' })).toBeNull();
    expect(validateStep(dynamic, { dim: '1', verifiers: 'bob' })).toBe('Choose exactly 2 verifier(s).');
    expect(validateStep(dynamic, { dim: '1', verifiers: 'bob,carol' })).toBeNull();
  });

  it('evidence steps are optional (both paths empty is valid)', () => {
    // One new kind in slice #4b: the submit wizard's evidence step. BOTH
    // inputs are optional at the shell — the store's own gate
    // ('Attach evidence or give a pointer') is the authority that rejects
    // submitting with nothing, at the submit boundary.
    const evidence: FlowStep = { kind: 'evidence', id: 'evidence', title: 'Evidence', pointerPlaceholder: 'URL, commit, record id…' };
    expect(validateStep(evidence, {})).toBeNull();
    expect(validateStep(evidence, { evidence: 'https://example.com/e1' })).toBeNull();
  });
});

describe('flowSteps', () => {
  const text: FlowStep = { kind: 'text', id: 'reason', title: 'Reason' };
  const review: FlowStep = { kind: 'review' };

  it('FlowDefinition steps may be a function of the answers (the claim family varies per type)', () => {
    // A structural test: the fn form compiles + the type is honest. Slice
    // #6a: the contribute-new flow varies its step LIST by the chosen type —
    // C_19 gains the recognized-member + record-tie picks; C_1/C_2 walk the
    // plain 5-step form.
    const flow: FlowDefinition = {
      id: 'claim', title: 'Claim',
      steps: (a) => (a.dim === '19' ? [text, review] : [review]),
      reviewSummary: () => [],
      submit: async () => {},
    };
    expect(typeof flow.steps).toBe('function');
    expect(flowSteps(flow, { dim: '19' })).toEqual([text, review]);
    expect(flowSteps(flow, { dim: '2' })).toEqual([review]);
  });

  it('FlowDefinition steps may stay a plain list (the static flows unchanged)', () => {
    const flow: FlowDefinition = {
      id: 'settle', title: 'Settle',
      steps: [review],
      reviewSummary: () => [],
      submit: async () => {},
    };
    expect(Array.isArray(flow.steps)).toBe(true);
    expect(flowSteps(flow, { dim: '19' })).toEqual([review]);
  });
});

// The claim family's tie steps (slices #6a/#6e): the contribute-new factory's
// dynamic picks, reduced to a pure function of the dim answer + the mirror's
// read (the store-read options arrive as plain params, so the derivation is
// testable without the browser store). Contract per the registry's derivation
// (contribution.test.ts's picker pin): only the wired claim dims gain steps —
// plain walks (C_1, C_2) and the embedded rule (C_18) get none.
describe('claimTieSteps — the claim flows walk their ties per the dim answer', () => {
  // A members-kind step, assertively narrowed: kind + id are part of the
  // contract (the shell renders the class from the id), so this helper both
  // narrows the union and pins the ids.
  function memberStep(step: FlowStep, id: string): Extract<FlowStep, { kind: 'members' }> {
    expect(step.kind).toBe('members');
    expect((step as Extract<FlowStep, { kind: 'members' }>).id).toBe(id);
    return step as Extract<FlowStep, { kind: 'members' }>;
  }

  // A structural fake of the store/mirror read: the members list, the
  // accepted contributions (id + submitter), and the VIEWER'S EXECUTED
  // proposals (the adopted-decision tie's options, slice #6h).
  const world = {
    members: ['alice', 'bob', 'carol'],
    username: 'alice',
    acceptedContributions: [
      { id: 'r-bob-1', submitter: 'bob' },
      { id: 'r-bob-2', submitter: 'bob' },
      { id: 'r-alice-1', submitter: 'alice' },
      { id: 'r-carol-1', submitter: 'carol' },
    ],
    executedProposals: ['p-mine', 'p-theirs'],
    sizedCrises: ['c-sized'],
    proposals: [{ id: 'p-mine', title: 'Fund the garden', creator: 'alice' }],
  };

  it('C_19 keeps its two picks: the recognized member (non-self) + the recognizer’s OWN accepted records', () => {
    const steps = claimTieSteps(19, {}, world);
    expect(steps).toHaveLength(2);
    const recognized = memberStep(steps[0], 'recognized');
    const record = memberStep(steps[1], 'record');
    expect([recognized.options, record.options]).toEqual([['bob', 'carol'], ['r-alice-1']]);
  });

  it('C_5 gains the taught pick + the DYNAMIC record pick: the TAUGHT member’s accepted records', () => {
    const steps = claimTieSteps(5, { taught: 'bob' }, world);
    expect(steps).toHaveLength(2);
    const taught = memberStep(steps[0], 'taught');
    const record = memberStep(steps[1], 'record');
    // The taught screen: members minus the filer (bob, carol); the record
    // options are the CHOSEN taught member's accepted records only — alice's
    // and carol's records are never offered on a claim teaching bob.
    expect([taught.options, record.options]).toEqual([['bob', 'carol'], ['r-bob-1', 'r-bob-2']]);
  });

  it('the C_5 record options re-read per the chosen taught member — a taught member with no accepted work yields empty options', () => {
    // carol's record IS offered when carol is taught — a different answer
    // reads a different list (the derivation is dynamic per the taught pick).
    const steps = claimTieSteps(5, { taught: 'carol' }, world);
    expect(memberStep(steps[1], 'record').options).toEqual(['r-carol-1']);
    // An empty mirror gives the same claim empty options — the members
    // picker's exact-count gate makes Next unpassable (the machine's -1
    // mirrors it server-side).
    const empty = claimTieSteps(5, { taught: 'carol' }, { ...world, acceptedContributions: [] });
    expect(memberStep(empty[1], 'record').options).toEqual([]);
  });

  it('plain walks, the embedded rule and the tie-free exposure claim gain no tie steps', () => {
    expect(claimTieSteps(1, {}, world)).toEqual([]);
    expect(claimTieSteps(2, {}, world)).toEqual([]);
    expect(claimTieSteps(18, {}, world)).toEqual([]);
    // C_15 (slice #6f): no tie picks — the corroboration walks the shared
    // verifiers pick instead (its count derives from the all-parties count-2
    // C_15 schema, so the corroborators are exactly two).
    expect(claimTieSteps(15, {}, world)).toEqual([]);
  });

  it('C_9 gains the OPTIONAL adopted-tie pick: the viewer’s executed proposals, count 0|1 (slice #6h)', () => {
    const steps = claimTieSteps(9, {}, world);
    expect(steps).toHaveLength(1);
    const adopt = memberStep(steps[0], 'adopt');
    // The options are the VIEWER'S OWN EXECUTED proposals (machine state the
    // submit gate would accept); a proposal being offered but not the
    // viewer's is never here (the factory screens by creator before this).
    expect(adopt.options).toEqual(['p-mine', 'p-theirs']);
    expect(adopt.count).toBe(1);
    // The OPTIONALITY (the spec's dynamic 0|1): with NO executed proposals the
    // step validates EXACTLY 0 — Next passes without a pick, the no-tie path.
    const dry = claimTieSteps(9, {}, { ...world, executedProposals: [] });
    const dryAdopt = memberStep(dry[0], 'adopt');
    expect(dryAdopt.options).toEqual([]);
    expect(dryAdopt.count).toBe(0);
    expect(validateStep(dryAdopt, {})).toBeNull();
    // With options present the machine gate mirrors the pick: exactly 1.
    expect(validateStep(adopt, {})).not.toBeNull();
    expect(validateStep(adopt, { adopt: 'p-mine' })).toBeNull();
  });

  it('C_16 gains the crisis pick: the VERIFIED-SIZED crises of any member, count 0|1 — the detection/response shape (slice #6j)', () => {
    // The options are the machine-sized 16-detections (their raw ids — the
    // review line maps them through the mirror, the established LOW-cosmetic
    // pattern): the ids of ANY member's sized crises (the tie is memberless).
    const sized = claimTieSteps(16, {}, world);
    expect(sized).toHaveLength(1);
    const crisis = memberStep(sized[0], 'crisis');
    expect(crisis.options).toEqual(['c-sized']);
    expect(crisis.count).toBe(1);
    // The DETECTION path (the dynamic 0|1): with NO sized crisis the step
    // validates EXACTLY 0 — Next passes without a pick, the plain detection
    // walk (the machine mirrors it: a detection's crisisId is simply absent).
    const dry = claimTieSteps(16, {}, { ...world, sizedCrises: [] });
    const dryCrisis = memberStep(dry[0], 'crisis');
    expect(dryCrisis.options).toEqual([]);
    expect(dryCrisis.count).toBe(0);
    expect(validateStep(dryCrisis, {})).toBeNull();
    // With options present the machine gate mirrors the pick: exactly 1.
    expect(validateStep(crisis, {})).not.toBeNull();
    expect(validateStep(crisis, { crisis: 'c-sized' })).toBeNull();
  });

  it('C_12 gains the REFRAME pick: every proposal of ANY member as a choice — the id rides as the value, the label names it (slice #6m)', () => {
    // The tie is REQUIRED: any existing decision may be reframed (not just the
    // viewer's own — a reframe may move someone else's live poll), so the
    // step is a single-select CHOICE (the labeled kind — one exactly, the
    // answer rides the raw proposal id into the payload).
    const steps = claimTieSteps(12, {}, { ...world, proposals: [
      { id: 'p-one', title: 'Fund the garden', creator: 'alice' },
      { id: 'p-two', title: 'Adopt the ritual', creator: 'bob' },
    ] });
    expect(steps).toHaveLength(1);
    expect((steps[0] as Extract<FlowStep, { kind: 'choice' }>).id).toBe('reframe');
    expect((steps[0] as Extract<FlowStep, { kind: 'choice' }>).options).toEqual([
      { value: 'p-one', label: 'Fund the garden — by alice' },
      { value: 'p-two', label: 'Adopt the ritual — by bob' },
    ]);
    // The choice gate: exactly one decision must be picked.
    expect(validateStep(steps[0], {})).toBe('Choose one to continue.');
    expect(validateStep(steps[0], { reframe: 'p-one' })).toBeNull();
    // An EMPTY decision world offers nothing — Next stays unpassable (the
    // machine's submit gate mirrors it: a nonexistent tie is -1).
    const dry = claimTieSteps(12, {}, { ...world, proposals: [] });
    expect((dry[0] as Extract<FlowStep, { kind: 'choice' }>).options).toEqual([]);
    expect(validateStep(dry[0], {})).not.toBeNull();
  });
  it('C_8 gains the TWO disputant picks (slice #6n): the second pick screens the first — the neutrality shape', () => {
    // The resolver names BOTH disputants before the reviewers pick: two
    // count-1 members steps (the payload's partyA/partyB), and the SECOND
    // pick re-reads per the first answer (the C_5 record-pick dynamic) so a
    // disputant is never offered twice and never equals the resolver.
    const steps = claimTieSteps(8, {}, world);
    expect(steps).toHaveLength(2);
    const partyA = memberStep(steps[0], 'partyA');
    const partyB = memberStep(steps[1], 'partyB');
    expect([partyA.options, partyB.options]).toEqual([['bob', 'carol'], ['bob', 'carol']]);
    // The DYNAMIC screen: with bob picked first, the second pick offers
    // exactly carol.
    const after = claimTieSteps(8, { partyA: 'bob' }, world);
    const partyBAfter = memberStep(after[1], 'partyB');
    expect(memberStep(after[0], 'partyA').options).toEqual(['bob', 'carol']);
    expect(partyBAfter.options).toEqual(['carol']);
    // The count gates: exactly one disputant per pick.
    expect(validateStep(partyA, {})).not.toBeNull();
    expect(validateStep(partyA, { partyA: 'bob' })).toBeNull();
    expect(validateStep(partyB, { partyA: 'bob', partyB: 'carol' })).toBeNull();
    // A members-pool exhaustion (only one non-self member) leaves the second
    // pick empty and Next unpassable — the machine's distinct-parties gate
    // mirrors it.
    const duo = claimTieSteps(8, { partyA: 'bob' }, world);
    expect(memberStep(duo[1], 'partyB').options).toEqual(['carol']);
    const solo = claimTieSteps(8, { partyA: 'bob' }, { ...world, members: ['alice', 'bob'] });
    expect(memberStep(solo[1], 'partyB').options).toEqual([]);
    expect(validateStep(memberStep(solo[1], 'partyB'), { partyA: 'bob' })).not.toBeNull();
  });

  it('C_6 gains the ONE co-builder pick (slice #6n): members minus self, count 1', () => {
    const steps = claimTieSteps(6, {}, world);
    expect(steps).toHaveLength(1);
    const joint = memberStep(steps[0], 'jointWith');
    expect(joint.options).toEqual(['bob', 'carol']);
    expect(joint.count).toBe(1);
    expect(validateStep(joint, {})).not.toBeNull();
    expect(validateStep(joint, { jointWith: 'carol' })).toBeNull();
  });

  it('C_13 gains the REQUIRED learning text step (slice #6p): the shell’s non-empty text gate mirrors the machine’s preserved-learning rule', () => {
    const steps = claimTieSteps(13, {}, world);
    expect(steps).toHaveLength(1);
    const learning = steps[0];
    expect(learning.kind).toBe('text');
    expect((learning as Extract<FlowStep, { kind: 'text' }>).id).toBe('learning');
    // The machine rejects an empty learning at submit (-1 — staged endings
    // earn no credit); the shell's text-step validation blocks Next exactly
    // the same way, so an empty closure never reaches the picker's submit.
    expect(validateStep(learning, {})).not.toBeNull();
    expect(validateStep(learning, { learning: '   ' })).not.toBeNull();
    expect(validateStep(learning, { learning: 'what ending taught' })).toBeNull();
  });
});
