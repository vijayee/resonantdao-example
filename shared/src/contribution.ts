// Contribution economy registry — mirrors docs/contribution-economy/README.md
// and docs/superpowers/specs/2026-09-16-contribution-economy-workflows-design.md.
// Phase 1 implements payment rules only for C_1 (building), C_2 (recording)
// and C_18 (verifying); the wired claim dims (C_19 recognition, C_5 teaching)
// pay through the claim handlers' tallies; every other dimension classifies
// actions into the 22-vector and pays nothing.

import { RES_CONFIG } from './policies';

export interface DimensionDef {
  index: number;
  code: string;
  name: string;
  cls: string; // ontology class from docs/contribution-economy/diagrams.json
  // submittable: a phase-1 RES payment rule, or a wired claim schema
  // (C_19 recognition, C_5 teaching).
  implemented: boolean;
  // pickable: submittable AS ITS OWN CLAIM — surfaces in the picker. Implemented
  // rules that only exist inside other claims' workflows (C_18's verifying)
  // stay unpickable — embedded rules surface through the flows they belong to.
  pickable: boolean;
}

export const DIMENSION_COUNT = 22 as const;

// pickable (slice #6b): implemented ∧ submittable-as-own-claim. C_18's
// verifying rule is live but embedded — it surfaces through the claims it
// verifies, never as its own picker type. Future claim dims enter by
// declaring themselves pickable here (no hardcoded picker lists anywhere).
// The claim schemas: C_1 (building's two-verifier v2), C_2 (recording),
// C_18 (verifying — embedded only), C_19 (recognition, slice #6a), C_5
// (teaching, slice #6e — the claim-gate map's first other-shape), C_15
// (exposure, slice #6f — the corroboration shape), C_7 (driving's
// milestone claim, slice #6g — the two-verify-step shape), C_9
// (discovery, slice #6h — the milestone shape with the OPTIONAL adoption
// tie), C_16 (crisis response, slice #6j — ONE dimension riding TWO
// shapes: the detection pays nothing and is SIZED at its verify, the
// response ties a verified-sized crisis and pays severity-scaled) and
// C_12 (Hanged Man, slice #6m — the single-verify reframe: the tied
// proposal's leader must FLIP the submit snapshot), C_8 and C_6 (slice
// #6n — the MULTI-PARTY pair: the single-verify walk plus the generic
// accept_claim gate — both parties sign before the settle opens). The
// remaining embedded dims: C_0/C_11/C_17/C_4 (slices #6d/#6i/#6k — moments
// the existing ops already machine-exist) and C_3 (slice #6l — the nurture
// share: the mentor's tally reads the mentee's credited tallies at their
// ACCEPTED settle; embedded like the rest, never a picker type) and C_10
// (slice #6o — the fair-cycle credit: the audit driver's tally, credited on
// the FAIR close only — an unfair one records the round debt and retries) and
// C_13 (slice #6p — the closure claim: the preserved-learning gate at submit,
// the standing tally at the verify and THE RELEASE — the resources the ending
// lets go ride the pool register). THE BOARD CLOSES with C_14 (slice #6p —
// the holding credit: the publish side pays every round's dims-13 entry when
// the released pool sits in the custodian band, and the stall gateway ticks
// when it does not — embedded like the other non-picker rules, never a
// picker type). Slice #6p's registry pin: ALL 22 dimensions implemented
// ([0..21] — the final dimension slice).
export const DIMENSIONS: DimensionDef[] = [
  { index: 0,  code: 'C_0',  name: 'Fool',       cls: 'Crossing',    implemented: true,  pickable: false },
  { index: 1,  code: 'C_1',  name: 'Magician',   cls: 'Building',    implemented: true,  pickable: true },
  { index: 2,  code: 'C_2',  name: 'Priestess',  cls: 'Recording',   implemented: true,  pickable: true },
  { index: 3,  code: 'C_3',  name: 'Empress',    cls: 'Nurturing',   implemented: true,  pickable: false },
  { index: 4,  code: 'C_4',  name: 'Emperor',    cls: 'Structuring', implemented: true,  pickable: false },
  { index: 5,  code: 'C_5',  name: 'Hierophant', cls: 'Teaching',    implemented: true,  pickable: true },
  { index: 6,  code: 'C_6',  name: 'Lovers',     cls: 'Joining',     implemented: true,  pickable: true },
  { index: 7,  code: 'C_7',  name: 'Chariot',    cls: 'Driving',     implemented: true,  pickable: true },
  { index: 8,  code: 'C_8',  name: 'Strength',   cls: 'Resolving',   implemented: true,  pickable: true },
  { index: 9,  code: 'C_9',  name: 'Hermit',     cls: 'Discovering', implemented: true,  pickable: true },
  { index: 10, code: 'C_10', name: 'Wheel',      cls: 'Cycling',     implemented: true,  pickable: false },
  { index: 11, code: 'C_11', name: 'Justice',    cls: 'Weighing',    implemented: true,  pickable: false },
  { index: 12, code: 'C_12', name: 'Hanged Man', cls: 'Re-seeing',   implemented: true,  pickable: true },
  { index: 13, code: 'C_13', name: 'Death',      cls: 'Ending',      implemented: true,  pickable: true },
  { index: 14, code: 'C_14', name: 'Temperance', cls: 'Balancing',   implemented: true,  pickable: false },
  { index: 15, code: 'C_15', name: 'Devil',      cls: 'Exposing',    implemented: true,  pickable: true },
  { index: 16, code: 'C_16', name: 'Tower',      cls: 'Responding',  implemented: true,  pickable: true },
  { index: 17, code: 'C_17', name: 'Star',       cls: 'Meaning',     implemented: true,  pickable: false },
  { index: 18, code: 'C_18', name: 'Moon',       cls: 'Verifying',   implemented: true,  pickable: false },
  { index: 19, code: 'C_19', name: 'Sun',        cls: 'Celebrating', implemented: true,  pickable: true },
  { index: 20, code: 'C_20', name: 'Judgement',  cls: 'Reckoning',   implemented: true,  pickable: false },
  { index: 21, code: 'C_21', name: 'World',      cls: 'Integrating', implemented: true,  pickable: false },
];

export const CALIBRATION_VERSION = 'v1' as const;

// Phase-1 simplification of `Delta C_i(a) = Match_i × Outcome × Verification ×
// Calibration_i` with Calibration_i = 1 and Outcome/Verification ∈ {0,1}:
// an accepted contribution's dimension tally grows by its match weight.
export function dimensionDeltaFor(dimIndex: number, match: number): number {
  return match;
}

export function isValidDims(dims: unknown): dims is Record<string, number> {
  if (!dims || typeof dims !== 'object' || Array.isArray(dims)) return false;
  const entries = Object.entries(dims as Record<string, unknown>);
  if (entries.length === 0 || entries.length > DIMENSION_COUNT) return false;
  return entries.every(([key, value]) => {
    const index = Number(key);
    return (
      Number.isInteger(index) &&
      index >= 0 &&
      index < DIMENSION_COUNT &&
      String(index) === String(key) &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value > 0 &&
      value <= 1
    );
  });
}

export function paymentFor(dimIndex: number, match: number): number {
  if (dimIndex === 1) return RES_CONFIG.buildingBounty * match;
  if (dimIndex === 2) return RES_CONFIG.recordingBaseCredit * match;
  return 0; // C_18 pays the verifier per completed check, not the submitter
}

// --- Evidence references (content lives out-of-band; CRABS holds pointers) ---

export interface EvidenceRef {
  hash: string; // sha-256 hex of the content OR of the pointer text
  uri: string;  // 'content://{hash}' for stored objects, otherwise a pointer (URL, id, …)
  mediaType: string;
  size: number; // bytes (0 allowed for pure pointers)
}

export const CONTENT_LIMITS = {
  maxObjectBytes: 8 * 1024 * 1024,
  maxInlineEvidenceChars: 2000,
} as const;

const HASH_RE = /^[0-9a-f]{64}$/;

export function validateEvidenceRef(ref: unknown): ref is EvidenceRef {
  if (!ref || typeof ref !== 'object') return false;
  const r = ref as Partial<EvidenceRef>;
  return (
    typeof r.hash === 'string' && HASH_RE.test(r.hash) &&
    typeof r.uri === 'string' && r.uri !== '' && r.uri.length <= CONTENT_LIMITS.maxInlineEvidenceChars &&
    typeof r.mediaType === 'string' && r.mediaType !== '' && r.mediaType.length <= 64 &&
    typeof r.size === 'number' && Number.isInteger(r.size) && r.size >= 0
  );
}

// --- Step schemas (static code on every replica — handlers consult these) ---

export type StepActor = 'submitter' | 'verifier' | 'custodian' | 'member';
export type PayRule = 'per-dims' | 'per-check' | 'flat';
export type RequirementMode = 'single' | 'all-parties' | 'majority';

export interface StepDef {
  stepId: string;
  title: string;
  requirement: { mode: RequirementMode; count: number };
  actors: StepActor[];
  op: 'submit_contribution' | 'verify_contribution' | 'settle_contribution';
  pays?: Array<{ who: 'submitter' | 'actor'; rule: PayRule; amount?: number }>;
  antiGaming?: Array<'no-self' | 'written-reason' | 'both-parties'>;
}

export interface DimensionSchema {
  dimIndex: number;      // -1 = default schema for unwired dimensions
  schemaVersion: string;
  steps: StepDef[];
}

// Contribution status register values.
export const STATUS_PENDING = 0 as const;
export const STATUS_ACCEPTED = 1 as const;
export const STATUS_REJECTED = 2 as const;
export const STATUS_APPEALED = 3 as const; // set by appeal_verdict; verify accepts 3 like 0

export const SCHEMA_VERSION = 'v2' as const;

// Known schema versions (unknown → wizardModel renders read-only). The number
// is the version's publication order — v2 supersedes v1.
export const SCHEMA_VERSION_NUMBERS = new Map<string, number>([
  ['v1', 1],
  ['v2', 2],
]);
export function KNOWN_SCHEMA_VERSIONS(version: string): boolean {
  return SCHEMA_VERSION_NUMBERS.has(version);
}

const SUBMIT_STEP: StepDef = Object.freeze({
  stepId: 'submit',
  title: 'Submission',
  requirement: { mode: 'single', count: 1 },
  actors: ['submitter'],
  op: 'submit_contribution',
}) as StepDef;

const VERIFY_STEP: StepDef = Object.freeze({
  stepId: 'verify',
  title: 'Verification',
  requirement: { mode: 'single', count: 1 },
  actors: ['verifier'],
  op: 'verify_contribution',
  pays: [
    { who: 'actor', rule: 'per-check' },     // C_18 Moon: per completed check, either direction
    { who: 'submitter', rule: 'per-dims' },  // class-specific outcome bounties on acceptance
  ],
  antiGaming: ['no-self', 'written-reason'],
}) as StepDef;

const SETTLE_STEP: StepDef = Object.freeze({
  stepId: 'settle',
  title: 'Settlement',
  requirement: { mode: 'single', count: 1 },
  actors: ['submitter'],
  op: 'settle_contribution',
  antiGaming: ['written-reason'],
}) as StepDef;

// v2's heavier C_1 verification: two distinct verifiers, all-parties.
const C1_VERIFY_V2: StepDef = {
  ...VERIFY_STEP,
  requirement: { mode: 'all-parties', count: 2 },
};

// C_15's corroboration (slice #6f) rides the SAME shape as C_1's v2 verify:
// two distinct verifiers, all-parties — the corroboration IS the gate, so the
// step object is shared (one machine rule, one step).
const C15_VERIFY_V2 = C1_VERIFY_V2;

// C_7's SECOND milestone gate (slice #6g): a plain single check riding the
// same op and rules as the first verify — only its stepId differs, because
// the verify handler matches the payload's stepId against the CURRENT step's
// (identical ids would collapse the two gates into one) and each step owns
// its own stepDone counter.
const C7_VERIFY_2: StepDef = {
  ...VERIFY_STEP,
  stepId: 'verify-2',
  title: 'Milestone 2',
};

// Legacy v1 schemas (single-verify everywhere) — kept so contributions
// submitted before v2 keep verifying under the rules they were submitted under.
const LEGACY_DEFAULT_SCHEMA: DimensionSchema = {
  dimIndex: -1,
  schemaVersion: 'v1',
  steps: [SUBMIT_STEP, VERIFY_STEP],
};
const LEGACY_SCHEMAS: Map<number, DimensionSchema> = new Map();
for (const dimIndex of [1, 2, 18]) {
  LEGACY_SCHEMAS.set(dimIndex, {
    dimIndex,
    schemaVersion: 'v1',
    steps: [SUBMIT_STEP, VERIFY_STEP, SETTLE_STEP],
  });
}

// Current (v2) schemas. Export names kept: SCHEMAS/DEFAULT_SCHEMA point at the
// v2 set, so importers are unchanged.
export const DEFAULT_SCHEMA: DimensionSchema = {
  dimIndex: -1,
  schemaVersion: SCHEMA_VERSION,
  steps: [SUBMIT_STEP, VERIFY_STEP],
};

export const SCHEMAS: Map<number, DimensionSchema> = new Map();
// Slice #6p: C_13 Death rides the standard single-verify walk (submit →
// verify → settle); C_14 Temperance wires NO schema — its credit lives in
// the complete_round handler (embedded, never a picker type).
for (const dimIndex of [1, 2, 5, 6, 7, 8, 9, 12, 13, 15, 16, 18, 19]) {
  SCHEMAS.set(dimIndex, {
    dimIndex,
    schemaVersion: SCHEMA_VERSION,
    steps: [
      SUBMIT_STEP,
      dimIndex === 1 ? C1_VERIFY_V2 : dimIndex === 15 ? C15_VERIFY_V2 : VERIFY_STEP,
      // The second milestone gate (slices #6g/#6h): the two-gate walk —
      // milestone N completes only when milestone N−1 has, by the step
      // register's own ordering (machine-guaranteed already). C_9 rides the
      // SAME shape (the discovery claim's machinery is C_7's verbatim).
      // C_12 (slice #6m) rides the plain single-verify walk — the reframe is
      // ONE decisive act: the snapshot's leader must flip by the claim's
      // single completing gate. C_8/C_6 (slice #6n) ride it too — the
      // resolution and the joint build are one sizing/one check each; their
      // extra machinery is the ACCEPTANCES, not the lifecycle.
      ...(dimIndex === 7 || dimIndex === 9 ? [C7_VERIFY_2] : []),
      SETTLE_STEP,
    ],
  });
}

export function schemaForDims(dims: Record<string, number>): DimensionSchema {
  const wired = Object.keys(dims)
    .map(Number)
    .filter((i) => SCHEMAS.has(i))
    .sort((a, b) => a - b);
  return wired.length > 0 ? SCHEMAS.get(wired[0])! : DEFAULT_SCHEMA;
}

// Resolve the schema a RECORD was submitted under: version + dims. Unknown
// versions throw — callers validate with KNOWN_SCHEMA_VERSIONS first; the
// wizard's read-only gate uses the version-known check, not the throw.
export function schemaForRecord(schemaVersion: string, dims: Record<string, number>): DimensionSchema {
  if (!KNOWN_SCHEMA_VERSIONS(schemaVersion)) {
    throw new Error(`unknown schema version: ${schemaVersion}`);
  }
  const map = schemaVersion === 'v1' ? LEGACY_SCHEMAS : SCHEMAS;
  const fallback = schemaVersion === 'v1' ? LEGACY_DEFAULT_SCHEMA : DEFAULT_SCHEMA;
  const wired = Object.keys(dims)
    .map(Number)
    .filter((i) => map.has(i))
    .sort((a, b) => a - b);
  return wired.length > 0 ? map.get(wired[0])! : fallback;
}

// Payment helper: who receives what when a verify step completes.
// - 'per-check' pays the actor on EVERY completion of the check (C_18: pays either direction; callers apply it per completion).
// - 'per-dims'/'flat' amounts are emitted once and applied by the caller at the
//   step's final requirement completion.
export function stepPaymentsFor(
  step: StepDef,
  dims: Record<string, number>,
  parties: { actor: string; submitter: string }
): Map<string, number> {
  const out = new Map<string, number>();
  for (const pay of step.pays ?? []) {
    const target = pay.who === 'actor' ? parties.actor : parties.submitter;
    let amount = 0;
    if (pay.rule === 'per-check') {
      amount = pay.amount ?? RES_CONFIG.verificationCheckCredit;
    } else if (pay.rule === 'per-dims') {
      for (const [dimKey, match] of Object.entries(dims)) {
        amount += paymentFor(Number(dimKey), match);
      }
    } else {
      amount = pay.amount ?? 0;
    }
    out.set(target, (out.get(target) ?? 0) + amount);
  }
  return out;
}

// Harm verdicts ride in the verify payload (page: "verified harm reduces/voids
// the outcome beforehand"). 'reduced' halves the outcome; 'voided' zeroes it —
// status still accepted (the work was real), zero payment/zero tally.
export type HarmVerdict = 'none' | 'reduced' | 'voided';

export const HARM_REDUCE_FACTOR = 0.5 as const;

export function isValidHarm(harm: unknown): harm is HarmVerdict | undefined {
  return harm === undefined || harm === 'none' || harm === 'reduced' || harm === 'voided';
}

// The crisis SEVERITY (slice #6j, C_16): the reviewer's 1..5 sizing of a
// verified crisis — the verify payload's integer, stamped RAW (the register's
// own unit, never per-mille-scaled: the reads read it raw). Absent is legal
// (the response shape carries no severity); PRESENT values must be integers
// in range — invalid ones are rejected outright, never defaulted silently
// (the harm-verdict pattern).
export function isValidSeverity(severity: unknown): severity is number {
  return typeof severity === 'number' && Number.isInteger(severity) && severity >= 1 && severity <= 5;
}

// The response credit's sizing scale is severity × 0.5 (severity 1 → ×0.5 …
// 5 → ×2.5; severity 3 → ×1.5 per the plan's T-B contract) — it lives with
// the creditScale hook in handlers.ts, which reads the register RAW.

// --- Per-mille register encoding ---
// Real CRABS registers are integer-only (BigInt backing: setRegister(0.5)
// throws RangeError); mocks accept floats. Fractional-bearing registers store
// Math.round(value * 1000) and every reader divides by 1000, so the logical
// values stay JS-float deterministic on every replica. Accumulations in
// handlers must stay in register units (add the rounded delta ONCE) — never
// read-scale-adjust-write cycles, which would accumulate rounding drift.
export const REG_SCALE = 1000 as const;

export function toRegisterUnits(value: number): number {
  return Math.round(value * REG_SCALE);
}

export function fromRegisterUnits(units: number): number {
  return units / REG_SCALE;
}

export function harmFactorFor(harm: HarmVerdict | undefined): number {
  if (!isValidHarm(harm)) throw new Error(`invalid harm verdict: ${harm as string}`);
  if (harm === 'reduced') return HARM_REDUCE_FACTOR;
  if (harm === 'voided') return 0;
  return 1; // 'none' or undefined (absent = none)
}

// Conservative two-verifier rule: a harm verdict survives only as the
// strongest of the step's verdicts (voided > reduced > none).
export function strongestHarm(a: HarmVerdict | undefined, b: HarmVerdict | undefined): HarmVerdict {
  if (!isValidHarm(a) || !isValidHarm(b)) throw new Error('invalid harm verdict');
  const rank = { voided: 2, reduced: 1, none: 0 } as const;
  const first = a ?? 'none';
  const second = b ?? 'none';
  return rank[first] >= rank[second] ? first : second;
}
