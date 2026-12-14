import { DIMENSIONS, HarmVerdict, SCHEMAS, schemaForDims } from '@shared/contribution';
import { RECIP_NAMES } from '@shared/policies';
import type { ContributionMirrorEntry } from '../../dao';
import { useDaoStore } from '../../stores/dao';
import type { FlowAnswers, FlowDefinition, FlowStep } from '../types';
import { claimTieSteps } from './claim-steps';

// Flow factories close over the dao store + target entry; each returns a
// plain FlowDefinition the shell renders. Semantics are 1:1 with the removed
// prompts — the option VALUES below are the historical tokens
// ('yes' / 'yes-harm' / 'voided' / 'no') the store's payload mapping once
// parsed from free text.
//
// The verify turn's DYNAMIC step (slice #6j, C_16): on a DETECTION claim
// (dims 16, no mirror crisisId) the reviewer must SIZE the crisis — a
// choice step appended right after the verdict (the machine's pass gate
// requires the payload's severity, and the stamp writes it RAW). Slice #6n's
// C_8 rides the SAME step: the resolution's reviewer SIZES the dispute (the
// machine's pass gate requires the severity, the stampVerify writes it RAW,
// and the settle credit scales by it). A C_16 RESPONSE's verify turn is
// byte-identical to every other claim's (the credit reads the CRISIS's
// register — the response's verifier never re-sizes).
export function verifyFlow(entry: ContributionMirrorEntry): FlowDefinition {
  const ds = useDaoStore();
  const isCrisisDetection = entry.record.dims['16'] !== undefined && !entry.crisisId;
  const isDisputeResolution = entry.record.dims['8'] !== undefined;
  const needsSizing = isCrisisDetection || isDisputeResolution;
  const severityDesc = isDisputeResolution && !isCrisisDetection
    ? (n: number) => `the resolution credit scales ×${(n * 0.5).toFixed(1)}`
    : (n: number) => `the response credit scales ×${(n * 0.5).toFixed(1)}`;
  const steps: FlowStep[] = [
    {
      kind: 'choice', id: 'decision', title: 'Your verdict',
      options: [
        { value: 'yes', label: 'Uphold', desc: 'the work checks out — full payment path' },
        { value: 'yes-harm', label: 'Uphold, harm reduced', desc: 'checks out but harm found — payment scales down per the settlement scale' },
        { value: 'voided', label: 'Void', desc: 'accepted, but the outcome does not pay' },
        { value: 'no', label: 'Reject', desc: 'record this contribution as not verifiable' },
      ],
    },
    {
      kind: 'choice', id: 'severity', title: 'How severe?',
      options: [1, 2, 3, 4, 5].map((n) => ({
        value: String(n), label: `Severity ${n}`,
        desc: severityDesc(n),
      })),
    },
    { kind: 'text', id: 'reason', title: 'Written reason', placeholder: 'What did you check? (recorded permanently)' },
    { kind: 'review' },
  ];
  // The sizing walks (the crisis DETECTION, the dispute RESOLUTION) carry the
  // severity step; every other verify turn drops it (the spread's absence IS
  // the absence rendering itself).
  const flowSteps = needsSizing
    ? steps
    : steps.filter((s) => s.kind !== 'choice' || s.id !== 'severity');
  return {
    id: 'verify',
    title: `Verify — "${entry.record.summary}"`,
    steps: flowSteps,
    reviewSummary: (a) => [
      `Verdict: ${a.decision}`,
      ...(needsSizing && a.severity ? [`Severity: ${a.severity}`] : []),
      `Reason: ${(a.reason ?? '').trim()}`,
    ],
    submit: async (a) => {
      const ok = await ds.verifyContribution(entry, {
        pass: a.decision !== 'no',
        harm: (a.decision === 'yes-harm' ? 'reduced' : a.decision === 'voided' ? 'voided' : 'none') as HarmVerdict,
        reason: (a.reason ?? '').trim(),
        severity: needsSizing && a.severity ? Number(a.severity) : undefined,
      });
      if (!ok) throw new Error('The verification did not record — check the message below the page.');
    },
  };
}

export function settleFlow(entry: ContributionMirrorEntry): FlowDefinition {
  const ds = useDaoStore();
  return {
    id: 'settle',
    title: `Settle — "${entry.record.summary}"`,
    steps: [
      { kind: 'text', id: 'note', title: 'Settlement note', placeholder: 'Recorded permanently' },
      { kind: 'review' },
    ],
    reviewSummary: (a) => [`Note: ${(a.note ?? '').trim()}`],
    submit: async (a) => {
      const ok = await ds.settleContribution(entry, { reason: (a.note ?? '').trim() });
      if (!ok) throw new Error('The settlement did not record — check the message below the page.');
    },
  };
}

export function appealFlow(entry: ContributionMirrorEntry): FlowDefinition {
  const ds = useDaoStore();
  return {
    id: 'appeal',
    title: `Appeal — "${entry.record.summary}"`,
    steps: [
      { kind: 'text', id: 'reason', title: 'Appeal reason', placeholder: 'Why is this verdict wrong? (recorded permanently)' },
      { kind: 'review' },
    ],
    reviewSummary: (a) => [`Reason: ${(a.reason ?? '').trim()}`],
    submit: async (a) => {
      const ok = await ds.appealContribution(entry, { reason: (a.reason ?? '').trim() });
      if (!ok) throw new Error('The appeal did not record — check the message below the page.');
    },
  };
}

// ---- The derived picker (slice #6a) ----

// The picker derives from the machine's own vocabulary: submittable =
// implemented ∧ schema-wired ∧ pickable (C_19 enters the form without a
// hand-edit; C_18 leaves it by rule — its verify rule is embedded in the
// claims it verifies). The descs are client copy (the domain carries
// names/classes; the selling lines live here).
const DIM_DESCS: Record<number, string> = {
  1: 'built something real — bounty 12 $RES',
  2: 'a durable, findable record — base credit 3 $RES',
  5: 'taught something real — credited on the student’s demonstrated competence',
  19: 'recognize someone’s proven work — credits their C_19 tally (the tie is machine-checked)',
  15: 'expose a skewed incentive — two corroborators named up front, and false exposures cost the same weight (the symmetric penalty)',
  7: 'drove something across its milestones — two verified gates, one same-name checker, credited once at the last',
  9: 'discovered something real — the milestone walk plus an optional tie to an executed decision of yours, worth a +5 $RES adoption bonus',
  16: 'stabilize a verified crisis — the response credit scales with its verified severity (pick nothing to report one, which earns nothing but a verified sizing)',
  12: 'a reframe that flips a real decision — the decision’s leader must move after you file',
  8: 'resolve a dispute between two members — both disputants must sign their acceptance, the reviewer sizes the severity, and the credit scales with it',
  6: 'build something with a co-author — their acceptance gates the settlement, and the credit splits evenly',
  13: 'end something cleanly — the learning is preserved forever and releases resources',
};

export function dimensionOptions(): Array<{ value: string; label: string; desc: string }> {
  const ds = useDaoStore();
  void ds.tick; // reactivity anchor: re-derive when the machine's vocabulary changes
  return [...DIMENSIONS.filter((d) => d.implemented && SCHEMAS.has(d.index) && d.pickable)]
    .map((d) => ({ value: String(d.index), label: `${d.code} ${d.name} — ${d.cls}`, desc: DIM_DESCS[d.index] ?? '' }));
}

// The claim tie steps' mirror read (slices #6a/#6e/#6h/#6j/#6m): the store's known
// members, the viewer, the machine-ACCEPTED contributions (id + submitter) —
// the C_19/C_5 picks screen by them (the tie must be a contribution whose
// status register is the machine's accepted, and each rule further screens
// ownership inside claimTieSteps) — the VIEWER'S EXECUTED proposals (ids;
// the C_9 adopt pick's options, the machine's executed state via the mirror),
// the VERIFIED-SIZED crises of ANY member (ids; the C_16 crisis pick's
// options, the severity register's nonzero reads via the dao accessor — the
// same machine truth the submit gate reads; slice #6j), and EVERY live
// proposal of ANY member (ids + titles + creators; the C_12 reframe pick's
// options — the tie is REQUIRED, slice #6m). All values are the raw ids
// (LOW-cosmetic: the pick prints the id or the mirrored title; the review
// line shows the mapped summary/title).
function claimTieWorld(ds: ReturnType<typeof useDaoStore>) {
  void ds.tick;
  const d = ds.dao;
  const me = ds.username;
  return {
    members: [...ds.members],
    username: me,
    acceptedContributions: d
      ? d.getContributions()
        .filter((e) => d.getContributionStatus(e.record.contributionId) === 'accepted')
        .map((e) => ({ id: e.record.contributionId, submitter: e.submitter }))
      : [],
    executedProposals: d ? d.myExecutedProposals() : [],
    sizedCrises: d
      ? d.getContributions()
        .filter((e) => e.record.dims['16'] !== undefined && d.getCrisisSeverity(e.record.contributionId) !== null)
        .map((e) => e.record.contributionId)
      : [],
    // EVERY live proposal of any member (ids + titles + creators; the C_12
    // reframe pick's options — the tie is REQUIRED, any decision may be
    // reframed). The creator's name rides the proposalCreators mirror (the
    // #6h pattern; the C_4 re-carry's accessor).
    proposals: d
      ? d.getProposals().map((p) => ({
          id: p.proposalId,
          title: p.title,
          creator: d.getProposalCreator(p.proposalId) ?? '',
        }))
      : [],
  };
}

// The new-contribution wizard: linear flow at /contribute/new. The step list
// is a function of the answers (slices #6a/#6e/#6h): the claim-family types
// gain their tie picks (C_19: recognized + own record; C_5: taught + the
// student's record — the options DYNAMIC per the taught answer; C_9: the
// OPTIONAL adopted-decision pick, count 0|1 per the viewer's executed
// proposals); C_1/C_2 walk the plain form. The submit success routes to the
// new lifecycle page — the page supplies onSubmitted (the store returns the
// id; routing is the page's business, never the factory's).
export function contributeNewFlow(onSubmitted: (contributionId: string) => void): FlowDefinition {
  const ds = useDaoStore();
  return {
    id: 'contribute-new',
    title: 'New contribution',
    steps: (a) => [
      {
        kind: 'choice', id: 'dim', title: 'What kind of contribution?',
        options: dimensionOptions(),
      },
      ...claimTieSteps(Number(a.dim), a, claimTieWorld(ds)),
      {
        kind: 'members', id: 'verifiers', title: 'Who verifies this?',
        // Screened at pick: non-self members the projection says may verify.
        // Reciprocity bars name their reason in the pick list's title attr —
        // EXCEPT the milestone carve (slice #6g): a multi-verify-step
        // schema's pair rule keys per-verify-STEP, so a pair whose history
        // is already consumed still offers (the machine accepts it; the
        // single-verify schemas keep the standing screen). Slice #6n's C_8
        // adds the NEUTRALITY screen: the named disputants never offer as
        // the resolution's reviewer (the machine's verify belt mirrors it).
        options: eligibleVerifierOptions(ds, milestoneClaimDim(a.dim))
          .filter((m) => Number(a.dim) !== 8 || (m !== (a.partyA ?? '') && m !== (a.partyB ?? ''))),
        count: () => schemaForDims({ [Number(a.dim ?? '2')]: 1 }).steps.find((s) => s.op === 'verify_contribution')!.requirement.count,
      },
      { kind: 'text', id: 'summary', title: 'Describe it', placeholder: 'What did you make or record?' },
      { kind: 'evidence', id: 'evidence', title: 'Evidence', pointerPlaceholder: 'URL, commit, record id…' },
      { kind: 'review' },
    ],
    reviewSummary: (a, files) => [
      `Type: ${a.dim}`,
      ...claimReviewLines(ds, a),
      `Summary: ${(a.summary ?? '').trim()}`,
      `Verifiers: ${(a.verifiers ?? '').split(',').filter(Boolean).join(', ')}`,
      files?.['evidence'] ? 'Evidence: stored file' : a.evidence ? `Pointer: ${a.evidence}` : 'No evidence yet',
    ],
    submit: async (a, files) => {
      const named = (a.verifiers ?? '').split(',').filter(Boolean);
      // The claim's ties ride (slices #6a/#6e/#6h/#6j/#6m) ONLY on a claim
      // type — the 5-arg call (byte-identical payload) for every other type.
      const dim = Number(a.dim);
      const ties = dim === 19
        ? { recognized: (a.recognized ?? '').trim(), recordId: (a.record ?? '').trim() }
        : dim === 5
          ? { taught: (a.taught ?? '').trim(), recordId: (a.record ?? '').trim() }
          : dim === 9
            // The OPTIONAL tie: an empty pick rides NOTHING (the no-tie
            // claim), so an absent answer stays absent in the payload.
            ? { proposalId: (a.adopt ?? '').trim() || undefined }
            : dim === 16
              // The OPTIONAL crisis tie (slice #6j): the same empty pick
              // rides NOTHING — that absence IS the detection shape (the
              // machine dispatches on the payload's `crisisId` presence).
              ? { crisisId: (a.crisis ?? '').trim() || undefined }
              : dim === 12
                // The REQUIRED reframe tie (slice #6m): the chosen decision's
                // raw id rides the payload as `proposalId` (the machine's
                // snapshot at submit pins it).
                ? { proposalId: (a.reframe ?? '').trim() || undefined }
                : dim === 8
                  // The TWO disputants (slice #6n): the resolution's party
                  // payload — both REQUIRED (the machine's gate mirrors the
                  // exact counts).
                  ? { partyA: (a.partyA ?? '').trim(), partyB: (a.partyB ?? '').trim() }
                  : dim === 6
                    // The co-builder (slice #6n): the joint build's tie.
                    ? { jointWith: (a.jointWith ?? '').trim() }
                    : dim === 13
                      // The preserved learning (slice #6p): the REQUIRED
                      // learning text — the shell's non-empty validation has
                      // already passed it; the machine re-gates at submit.
                      ? { learning: (a.learning ?? '').trim() }
                      : undefined;
      const id = await ds.submitContribution((a.summary ?? '').trim(), dim, files?.['evidence'] ?? null, (a.evidence ?? '').trim(), named, ties);
      if (!id) throw new Error('The contribution did not record — check the message below the page.');
      onSubmitted(id);
    },
  };
}

// The review's tie lines (slices #6a/#6e/#6h): the claim's partner by name
// (the recognized member / the taught member); the tied record mapped to its
// summary through the mirror (the raw id rides along so the review stays
// honest to the submitted payload; unmapped → the raw id); the adopted
// decision mapped to its TITLE through the proposal mirror (the raw id rides
// along the same way). A NO-TIE C_9 claim renders NO tie line — the pick's
// emptiness is the absence rendering itself.
function claimReviewLines(ds: ReturnType<typeof useDaoStore>, a: FlowAnswers): string[] {
  const dim = Number(a.dim);
  if (dim !== 19 && dim !== 5 && dim !== 9 && dim !== 16 && dim !== 12 && dim !== 8 && dim !== 6 && dim !== 13) return [];
  void ds.tick;
  const lines: string[] = [];
  if (a.recognized) lines.push(`Recognized: ${a.recognized}`);
  if (a.taught) lines.push(`Taught: ${a.taught}`);
  if (a.record) {
    const tied = (ds.dao?.getContributions() ?? []).find((e) => e.record.contributionId === a.record);
    lines.push(`Tied record: ${tied ? `"${tied.record.summary}" (${a.record})` : a.record}`);
  }
  if (a.adopt) {
    const adopted = (ds.dao?.getProposals() ?? []).find((p) => p.proposalId === a.adopt);
    lines.push(`Adopted decision: ${adopted ? `"${adopted.title}" (${a.adopt})` : a.adopt}`);
  }
  if (a.crisis) {
    // The crisis tie (slice #6j) mapped to its summary through the mirror —
    // the raw id rides along the same way (the LOW-cosmetic review standard).
    const crisis = (ds.dao?.getContributions() ?? []).find((e) => e.record.contributionId === a.crisis);
    lines.push(`Stabilized crisis: ${crisis ? `"${crisis.record.summary}" (${a.crisis})` : a.crisis}`);
  }
  if (a.reframe) {
    // The reframe tie (slice #6m) mapped to its TITLE through the proposal
    // mirror — the raw id rides along the same way.
    const reframe = (ds.dao?.getProposals() ?? []).find((p) => p.proposalId === a.reframe);
    lines.push(`Tied decision: ${reframe ? `"${reframe.title}" (${a.reframe})` : a.reframe}`);
  }
  if (dim === 8) {
    // The disputant pair (slice #6n): the resolution's parties by name.
    lines.push(`Disputants: ${a.partyA} & ${a.partyB}`);
  }
  if (dim === 6) {
    // The co-builder (slice #6n): the joint build's partner by name.
    lines.push(`Joint with: ${a.jointWith}`);
  }
  if (dim === 13) {
    // The preserved learning (slice #6p): the closure's own record line.
    lines.push(`Learning: ${a.learning}`);
  }
  return lines;
}

// The milestone carve (slice #6g): the picked claim dim's schema carries a
// SECOND verify step — the pair bars key per-verify-step there (the same
// data rule the verify handler applies to the payload's op).
function milestoneClaimDim(dimAnswer: string | undefined): boolean {
  const schema = schemaForDims({ [Number(dimAnswer ?? '2')]: 1 });
  return schema.steps.filter((s) => s.op === 'verify_contribution').length > 1;
}

// Screened eligible-verifier options — shared by the submit picker above and
// the reassign flow (ContributionPage). Non-self members only; the
// reciprocity projection bars both halves of the mutual loop (m already
// verified this submitter, or the submitter already verified m — the verify
// handler rejects either pair on arrival, so the picker never offers them).
// `skipPairBars` (the milestone carve): a multi-verify-step schema's gates
// key per-verify-STEP, so consumed pairs still offer — every single-verify
// call site keeps the standing screen (the reassign flow passes nothing).
export function eligibleVerifierOptions(ds: ReturnType<typeof useDaoStore>, skipPairBars = false): string[] {
  void ds.tick; // reactivity anchor: re-screen when the projection changes
  const d = ds.dao;
  const me = ds.username;
  if (!d || !me) return [];
  return ds.members
    .filter((m) => m && m !== me)
    .filter((m) => skipPairBars || !(d.node.setContains(RECIP_NAMES.verifiedBy(m), me) || d.node.setContains(RECIP_NAMES.verifiedBy(me), m)))
    .sort();
}
