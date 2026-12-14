import { FlowStep } from '../types';

// The claim family's tie steps (slices #6a/#6e), reduced to a pure function of
// the dim answer + the mirror's read: the store-read options arrive as plain
// params, so the derivation is testable without the browser store.
//   - C_19 (slice #6a): the recognized-member pick (members minus self — the
//     machine's only barring is self-recognition, S-B) + the record tie pick
//     (the recognizer's OWN accepted records).
//   - C_5 (slice #6e): the taught-member pick (members minus self — a claim
//     demonstrates competence in ANOTHER member, S-5-B) + the DYNAMIC record
//     tie pick: the chosen TAUGHT member's accepted records — the
//     demonstration's proven work must belong to the student (the machine's
//     owner-set pin; the picker mirrors exactly that so a bogus tie is never
//     offerable). The options re-read per the taught answer: the flow's step
//     list re-evaluates on every answer commit, so the record pick renders
//     from the taught member's accepted work.
//   - C_15 (slice #6f): ZERO tie steps — the corroboration IS the gate, and
//     the corroborators are the shared VERIFIERS pick the contribute-new
//     flow already walks for every dim (its count derives from the C_15
//     schema's all-parties count-2 verify: exactly two names).
//   - C_7 (slice #6g): ZERO tie steps too — the milestone claim's gates are
//     the gate; the SAME single named verifier carries both of the
//     two-verify-step schema's milestones (the count derives from the
//     schema's FIRST verify step: exactly one name).
//   - C_9 (slice #6h): ONE OPTIONAL tie step — the adopted-decision pick (the
//     members kind): the options are the VIEWER'S OWN EXECUTED proposals
//     (their ids; the machine's executed state is the adoption truth), and
//     the count is DYNAMIC 0|1 — exactly 1 when the viewer has executed
//     proposals, exactly 0 when they have none (an empty pick validates Next
//     straight through; the no-tie claim walks the deep-work path only).
//   - C_16 (slice #6j): the SAME dynamic 0|1 shape, the CRISIS pick — the
//     options are the VERIFIED-SIZED crises of ANY member (the machine's
//     severity register stamps them, the machine truth the submit gate
//     reads), and the count is DYNAMIC 0|1: with a sized crisis offered the
//     claim is a RESPONSE (exactly 1 must be ticked); with none the pick is
//     empty and count 0 passes Next straight through — the plain DETECTION
//     walk (stabilize vs. report, the payload's `crisisId` drawing the line).
//   - C_12 (slice #6m): the REFRAME pick — the tie is REQUIRED (any live
//     decision may be reframed, of ANY member: a reframe may move someone
//     else's poll), so the step is a single-select CHOICE whose options ride
//     the raw proposal id as the value and name the decision in the label
//     (the creator rides the proposalCreators mirror). An empty decision
//     world leaves Next unpassable — the machine's submit gate mirrors it
//     (a nonexistent tie is -1).
//   - C_8 (slice #6n): TWO disputant picks (partyA/partyB, each count 1,
//     members minus self) — and the SECOND re-reads per the first answer
//     (the C_5 record-pick dynamic): a member already named as partyA is
//     never offered again, so the disputants can never collide on the picker
//     (the machine's distinctness gate mirrors it).
//   - C_6 (slice #6n): the ONE co-builder pick (the jointWith tie — members
//     minus self, count 1; the machine's ≠-filer gate mirrors the screen).
// The exact count-1 members picks are the flow's validation (Choose exactly
// 1); EMPTY options leave Next unpassable — the machine's gate mirrors it
// (EXCEPT a count-0 members step: exactly 0 is the valid pick there).
export interface ClaimTieWorld {
  members: string[]; // the store's known member list
  username: string | null; // the viewer (the filer)
  acceptedContributions: Array<{ id: string; submitter: string }>; // the mirror's accepted records
  executedProposals: string[]; // the viewer's EXECUTED proposals (ids; slice #6h)
  sizedCrises: string[]; // the VERIFIED-SIZED crises of ANY member (ids; slice #6j)
  proposals: Array<{ id: string; title: string; creator: string }>; // EVERY live proposal (ids + labels; slice #6m)
}

export function claimTieSteps(
  dim: number,
  answers: { taught?: string; partyA?: string },
  world: ClaimTieWorld
): FlowStep[] {
  const nonSelf = world.members.filter((m) => m && m !== world.username).sort();
  const acceptedBy = (submitter: string | undefined) => {
    if (!submitter) return [];
    return world.acceptedContributions
      .filter((c) => c.submitter === submitter)
      .map((c) => c.id);
  };
  if (dim === 19) {
    return [
      {
        kind: 'members' as const, id: 'recognized', title: 'Whose work is recognized?',
        options: nonSelf,
        count: 1,
      },
      {
        kind: 'members' as const, id: 'record', title: 'Tie it to a proven record',
        options: acceptedBy(world.username ?? undefined),
        count: 1,
      },
    ];
  }
  if (dim === 5) {
    return [
      {
        kind: 'members' as const, id: 'taught', title: 'Who did you teach?',
        options: nonSelf,
        count: 1,
      },
      {
        kind: 'members' as const, id: 'record', title: 'Tie it to the student’s proven record',
        options: acceptedBy(answers.taught),
        count: 1,
      },
    ];
  }
  if (dim === 9) {
    return [
      {
        kind: 'members' as const, id: 'adopt', title: 'Tie it to an executed decision of yours (optional)',
        options: world.executedProposals,
        count: world.executedProposals.length > 0 ? 1 : 0,
      },
    ];
  }
  if (dim === 16) {
    // The dynamic 0|1 crisis pick (slice #6j): a ticked crisis makes the
    // claim a RESPONSE (the machine's submit gate requires the tied crisis
    // to be machine-sized — these options mirror exactly that read); the
    // empty pick IS the detection (count 0 validates Next straight through).
    return [
      {
        kind: 'members' as const, id: 'crisis', title: 'Which verified crisis does this stabilize? (pick none to report one)',
        options: world.sizedCrises,
        count: world.sizedCrises.length > 0 ? 1 : 0,
      },
    ];
  }
  if (dim === 12) {
    // The REQUIRED reframe pick (slice #6m): every live proposal of ANY
    // member — the raw id as the value (the payload's `proposalId`), the
    // decision named in the label through the mirror (the creator's name
    // rides the proposalCreators map; an unmapped creator renders the bare
    // title — the id is the machine's truth either way). Single-select:
    // exactly one decision.
    return [
      {
        kind: 'choice' as const, id: 'reframe', title: 'Which decision does this reframe?',
        options: world.proposals.map((p) => ({
          value: p.id,
          label: p.creator ? `${p.title} — by ${p.creator}` : p.title,
        })),
      },
    ];
  }
  if (dim === 8) {
    // The TWO disputant picks (slice #6n): the first pick offers the non-self
    // members; the second re-reads per the first answer — the named partyA is
    // screened out, so the resolvent pair never collides on the picker (the
    // machine's distinct-parties gate mirrors it).
    const pool = nonSelf.filter((m) => m !== answers.partyA);
    return [
      {
        kind: 'members' as const, id: 'partyA', title: 'Who is the first disputant?',
        options: nonSelf,
        count: 1,
      },
      {
        kind: 'members' as const, id: 'partyB', title: 'Who is the other disputant?',
        options: pool,
        count: 1,
      },
    ];
  }
  if (dim === 13) {
    // The REQUIRED learning step (slice #6p, C_13): the preserved-learning
    // gate rides the claim flow's dynamic steps as a TEXT step — the shell's
    // non-empty text validation blocks Next on an empty closure, mirroring
    // the machine's submit gate (the "staged endings earn no credit" rule,
    // jest S-13). The learning IS the claim's permanent record: the machine
    // stamps the text into the claim's learning OR-set at submit.
    return [
      {
        kind: 'text' as const, id: 'learning', title: 'What was learned — and preserved by ending?',
        placeholder: 'The preserved learning (the machine keeps it forever)',
      },
    ];
  }
  if (dim === 6) {
    // The co-builder pick (slice #6n): members minus self — the joint build's
    // ≠-filer gate, mirrored by the picker exactly.
    return [
      {
        kind: 'members' as const, id: 'jointWith', title: 'Who builds this with you?',
        options: nonSelf,
        count: 1,
      },
    ];
  }
  return [];
}
