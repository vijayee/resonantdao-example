import { ref, shallowRef, computed } from 'vue';
import { defineStore } from 'pinia';
import {
  ProposalPayload, ReassignVerifiersPayload, SetHealthBandPayload, VotePayload, StartElectionPayload, VerifyContributionPayload,
  ServerMessage,
} from '@shared/types';
import {
  CONTENT_LIMITS, schemaForDims, schemaForRecord, EvidenceRef, HarmVerdict, SCHEMA_VERSION, STATUS_APPEALED,
} from '@shared/contribution';
import type { ContributionFacts } from '@shared/wizard';
import { RECIP_NAMES, RES_CONFIG } from '@shared/policies';
import type { FeedEvent } from '@shared/feed';
import { BrowserDao, ContributionMirrorEntry, bytesToBase64, base64ToBytes } from '../dao';
import { ServerClient } from '../server-client';
import { useStatusStore } from './status';

export const serverClient = new ServerClient();

// Per-entry fact assembly for the contribution wizards (extracted from the
// retired contribution card's computed). Takes the dao as a param — it must
// not read store refs from module scope. `members` is the store's known
// member list (the browser wasm cannot enumerate an OR-set — getDefined-
// Verifiers filters it against the verifiers set).
export function contributionFacts(d: BrowserDao, entry: ContributionMirrorEntry, members: string[]): { schema: ReturnType<typeof schemaForDims>; facts: ContributionFacts } {
  const status = d.getContributionStatus(entry.record.contributionId);
  const schema = schemaForDims(entry.record.dims);
  const appealed = status === 'pending' && d.getContributionAppealed(entry.record.contributionId);
  const facts: ContributionFacts = {
    // STATUS_APPEALED renders through wizardModel like pending with the
    // appealed flag lit — the register's raw mapping would lose the appeal.
    status: appealed ? STATUS_APPEALED : status === 'unknown' ? -1 : status === 'accepted' ? 1 : status === 'rejected' ? 2 : 0,
    stepIndex: d.getContributionStepIndex(entry.record.contributionId),
    done: Object.fromEntries(schema.steps.map((s) => [
      s.stepId, d.getContributionStepDone(entry.record.contributionId, s.stepId),
    ])),
    submitter: entry.submitter,
    // The NAMED assignment — targeting state (empty = untargeted legacy).
    ...(d.getDefinedVerifiers(entry.record.contributionId, members).length > 0
      ? { verifiers: d.getDefinedVerifiers(entry.record.contributionId, members) }
      : {}),
    // The multi-party acceptance read (slice #6n, C_8/C_6): the machine's
    // required count + the known members whose signatures stand — absent on
    // every ungated claim.
    ...(d.getAcceptanceState(entry.record.contributionId, members).required > 0
      ? { acceptance: d.getAcceptanceState(entry.record.contributionId, members) }
      : {}),
  };
  return { schema, facts };
}

// Uniform sha-256 for both evidence paths: stored files and text pointers.
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Server-message wiring lives in the module so it survives across store
// instances in dev. teardown() detaches; ensureMessageWiring() (called from
// the setup body and bootstrap()) re-attaches when unbound.
let bound = false;
let unsubscribeDaoMessages: (() => void) | null = null;

export const useDaoStore = defineStore('dao', () => {
  const status = useStatusStore();

  // The BrowserDao instance itself is never reactive (wasm-backed — deep proxies
  // would wrap raw registers); `tick` is the single invalidation lever: bump it
  // after every state-affecting change.
  const dao = shallowRef<BrowserDao | null>(null);
  const username = ref('');
  const submitting = ref(false);
  const tick = ref(0);
  const members = ref<string[]>([]);
  const votedProposals = ref<string[]>([]);

  function bump() {
    tick.value += 1;
  }

  const authed = computed(() => dao.value !== null);
  const custodians = computed(() => {
    void tick.value;
    return dao.value?.custodians ?? [];
  });
  const isCustodian = computed(() => authed.value && custodians.value.includes(username.value));

  let clock: ReturnType<typeof setInterval> | null = null;

  function pulse() {
    dao.value?.setTime(Date.now());
    tick.value += 1;
  }
  function startClock() {
    stopClock();
    pulse();
    clock = setInterval(pulse, 1000);
  }
  function stopClock() {
    if (clock) {
      clearInterval(clock);
      clock = null;
    }
  }

  async function safeExecuteRemote(bytes: Uint8Array) {
    if (!dao.value) return;
    try {
      await dao.value.executeRemote(bytes);
    } catch (err) {
      if (
        err instanceof Error &&
        (
          err.message.includes('duplicate_operation') ||
          err.message.includes('already_executed') ||
          err.message.includes('unauthorized') ||
          err.message.includes('key_stale')
        )
      ) {
        return;
      }
      throw err;
    }
  }

  // Boot-time ingest rides the replay path (BrowserDao.replayRemote →
  // node.replayOp, clamp policy): historic ops materialize instead of
  // aborting the whole replay with 'protocol_violation'. Skips (e.g.
  // 'unauthorized' entries the server-side hydrate also skips) never throw —
  // log them (throttled to the same shape as the wrapper's replayOps warns)
  // and keep converging.
  const REPLAY_LOG_WARN_LIMIT = 10;
  async function replayLog(target?: BrowserDao) {
    const logMsg = await serverClient.getLog(0);
    if (logMsg.kind !== 'log' || !dao.value) return;
    let skipCount = 0;
    for (const stored of logMsg.operations) {
      if (!dao.value) return;
      try {
        const skip = await dao.value.replayRemote(base64ToBytes(stored.bytes));
        if (skip) {
          skipCount++;
          if (skipCount <= REPLAY_LOG_WARN_LIMIT) {
            console.warn(`dao replay: skipped op at index ${stored.index}: ${skip.message}`);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        status.set(`State sync failed: ${message}`, 'error');
        return;
      }
    }
    if (skipCount > REPLAY_LOG_WARN_LIMIT) {
      console.warn(`dao replay: ...and ${skipCount - REPLAY_LOG_WARN_LIMIT} more skipped (total ${skipCount})`);
    }
  }

  // Owns the BrowserDao lifecycle: message wiring, demo clock, and the
  // devtools attach (dev only) all hang off bootstrap/teardown.
  async function bootstrap(target: BrowserDao, user: string) {
    // teardown() detaches the server listener; re-run the setup-store body is
    // not an option, so re-attach here. Idempotent — the guard no-ops when
    // already bound.
    ensureMessageWiring();
    // Push reactivity: any CRABS mutation (this dao's own executes included)
    // invalidates every tick-gated computed — updates become exact, not 1s.
    target.onChange = () => bump();
    dao.value = target;
    username.value = user;
    startClock();
    // Devtools panel (dev only): the inspector exposes plaintext CRDT state,
    // so attaching to a production build is forbidden — the prod wasm isn't
    // compiled with devtools support and the dev scripts are never shipped.
    if (import.meta.env.DEV && window.CRABSDevtools) {
      try {
        window.CRABSDevtools.attach(target.node, { nodeId: target.nodeId });
      } catch (err) {
        console.warn('CRABS devtools attach failed (non-fatal):', err);
      }
    }
  }

  function teardown() {
    stopClock();
    unsubscribeDaoMessages?.();
    unsubscribeDaoMessages = null;
    bound = false;
    dao.value?.destroy();
    dao.value = null;
    username.value = '';
    members.value = [];
    submitting.value = false;
    votedProposals.value = [];
  }

  async function handleServerMessage(msg: ServerMessage) {
    if (msg.kind === 'broadcast') {
      try {
        await safeExecuteRemote(base64ToBytes(msg.operation.bytes));
        bump();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        status.set(`Failed to apply update: ${message}`, 'error');
      }
    } else if (msg.kind === 'members') {
      members.value = msg.users.map((user) => user.username);
      for (const user of msg.users) {
        if (user.username !== username.value && dao.value) {
          dao.value.registerMember(user.username, user.publicKeyHex, user.keyVersion);
        }
      }
    } else if (msg.kind === 'op_rejected') {
      status.set(`Rejected: ${msg.reason}`, 'error');
    } else if (msg.kind === 'error') {
      status.set(`Error: ${msg.message}`, 'error');
    }
  }
  function ensureMessageWiring() {
    if (bound) return;
    bound = true;
    unsubscribeDaoMessages = serverClient.onMessage((msg) => void handleServerMessage(msg));
  }
  ensureMessageWiring();

  // ---- proposal ops (ported verbatim from ui.ts) ----

  async function createProposal(payload: ProposalPayload) {
    if (!dao.value || submitting.value) return;
    submitting.value = true;
    try {
      const bytes = await dao.value.createProposal(username.value, payload);
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Proposal created.', 'success');
      bump();
    } catch (err) {
      status.set(`Create proposal error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  async function vote(proposalId: string, choice: number) {
    if (!dao.value || submitting.value) return;
    const payload: VotePayload = { proposalId, choice };
    submitting.value = true;
    try {
      const bytes = await dao.value.vote(username.value, payload);
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      if (dao.value.getProposalType(proposalId) === 'direct') {
        if (!votedProposals.value.includes(proposalId)) votedProposals.value.push(proposalId);
      }
      status.set(`Voted.`, 'success');
      bump();
    } catch (err) {
      status.set(`Vote error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  async function execute(proposalId: string) {
    if (!dao.value || submitting.value) return;
    submitting.value = true;
    try {
      // The C_4 re-carry (slice #6k): the mirror is the creator's source —
      // every replayed create op recorded it — so a third-party execution
      // still credits the proposal's true creator (the create handler is the
      // one place the machine meets the creator's signature).
      const creator = dao.value.getProposalCreator(proposalId);
      const bytes = await dao.value.execute(username.value, creator ? { proposalId, creator } : { proposalId });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Execution submitted.', 'success');
      bump();
    } catch (err) {
      status.set(`Execute error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  // ---- election ops ----

  async function startElection(candidates: string[]) {
    if (!dao.value || submitting.value) return;
    const payload: StartElectionPayload = {
      electionId: crypto.randomUUID(),
      candidates,
      expiresAt: dao.value.getNodeTimeMs() + 60 * 1000,
    };
    submitting.value = true;
    try {
      const bytes = await dao.value.startElection(username.value, payload);
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Election started.', 'success');
      bump();
    } catch (err) {
      status.set(`Election error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  async function castBallot(electionId: string, picks: string[]) {
    if (!dao.value || submitting.value) return;
    submitting.value = true;
    try {
      const bytes = await dao.value.castBallot(username.value, { electionId, picks });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Ballot cast.', 'success');
      bump();
    } catch (err) {
      status.set(`Ballot error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  async function finalizeElection(electionId: string, candidates: string[]) {
    if (!dao.value || submitting.value) return;
    submitting.value = true;
    try {
      const bytes = await dao.value.finalizeElection(username.value, { electionId, candidates });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Election finalized.', 'success');
      bump();
    } catch (err) {
      status.set(`Finalize error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  async function castRunoffVote(electionId: string, candidate: string) {
    if (!dao.value || submitting.value) return;
    submitting.value = true;
    try {
      const bytes = await dao.value.castRunoffVote(username.value, { electionId, candidate });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set(`Runoff vote cast for ${candidate}.`, 'success');
      bump();
    } catch (err) {
      status.set(`Runoff error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  // ---- contribution ops ----

  // The 5th param defaults to [] so untargeted (legacy) call sites —
  // contribute-flows.ts until Task 8 wires the members picker, and the e2e —
  // keep compiling with byte-identical untargeted payloads.
  // The 6th param (slices #6a/#6e/#6h/#6j): the claim's ties — the wizard
  // passes them only for the claim dims (19 recognized / 5 taught / 9 the
  // OPTIONAL adopted proposal / 16 the OPTIONAL crisis tie); they ride the
  // submit payload, where the handler validates them and stamps the registers.
  async function submitContribution(
    summary: string,
    dim: number,
    evidenceFile: File | null,
    evidenceText: string,
    verifiers: string[] = [],
    ties?: { recognized?: string; taught?: string; recordId?: string; proposalId?: string; crisisId?: string; partyA?: string; partyB?: string; jointWith?: string; learning?: string }
  ): Promise<string | null> {
    if (!dao.value || submitting.value) return null;
    submitting.value = true;
    try {
      // Evidence priority: attached file → text pointer. Files go to the
      // content-addressed store; pointers are hashed directly.
      let evidenceRef: EvidenceRef;
      if (evidenceFile) {
        const bytes = new Uint8Array(await evidenceFile.arrayBuffer());
        if (bytes.length > CONTENT_LIMITS.maxObjectBytes) {
          status.set(`Evidence exceeds ${CONTENT_LIMITS.maxObjectBytes / (1024 * 1024)}MB — split it up.`, 'error');
          return null;
        }
        const mediaType = evidenceFile.type || 'application/octet-stream';
        const hash = await serverClient.putContent(bytes, mediaType);
        evidenceRef = { hash, uri: `content://${hash}`, mediaType, size: bytes.length };
      } else if (evidenceText) {
        const bytes = new TextEncoder().encode(evidenceText);
        evidenceRef = { hash: await sha256Hex(bytes), uri: evidenceText, mediaType: 'text/uri-list', size: bytes.length };
      } else {
        status.set('Attach evidence or give a pointer — pay follows proven outcomes.', 'error');
        return null;
      }

      const payload = {
        contributionId: crypto.randomUUID(),
        dims: { [dim]: 1 },
        summary,
        evidenceRef,
        schemaVersion: SCHEMA_VERSION,
        // Targeted verification (slice #4c): when names are picked, the
        // payload carries them (count-exact validation lives in the handler).
        ...(verifiers.length > 0 ? { verifiers } : {}),
        // Claim ties (slices #6a/#6e/#6h/#6j/#6m): the claim's partner member +
        // the tied record, C_9's OPTIONAL adopted proposal, C_16's
        // OPTIONAL crisis tie, or C_12's REQUIRED reframe target — only on a
        // claim dim, where the submit handler validates them. Per-shape
        // fields: recognized (C_19) / taught (C_5) with recordId the shared
        // tie; proposalId rides alone on C_9; crisisId rides alone on C_16 —
        // ABSENT on the empty pick (the optional pick's count-0 validly
        // submits the DETECTION, the same no-field rule the machine
        // dispatches on); C_12's reframe pick is a choice (always exactly
        // one — the required tie rides whenever it is answered).
        ...(dim === 19 && ties ? { recognized: ties.recognized, recordId: ties.recordId } : {}),
        ...(dim === 5 && ties ? { taught: ties.taught, recordId: ties.recordId } : {}),
        ...(dim === 9 && ties?.proposalId ? { proposalId: ties.proposalId } : {}),
        ...(dim === 16 && ties?.crisisId ? { crisisId: ties.crisisId } : {}),
        ...(dim === 12 && ties?.proposalId ? { proposalId: ties.proposalId } : {}),
        // The multi-party ties (slice #6n): C_8's two disputants and C_6's
        // co-builder ride their dims' payloads (both REQUIRED — the machine's
        // submit gates mirror the pickers' exact counts).
        ...(dim === 8 && ties ? { partyA: ties.partyA, partyB: ties.partyB } : {}),
        ...(dim === 6 && ties?.jointWith ? { jointWith: ties.jointWith } : {}),
        // The preserved learning (slice #6p, C_13): the closure's REQUIRED
        // learning text — the shell's non-empty text gate has already passed
        // it; the machine re-gates the trimmed field at submit (an empty
        // closure is -1, staged endings earn no credit).
        ...(dim === 13 && ties ? { learning: ties.learning } : {}),
      };
      const bytes = await dao.value.submitContribution(username.value, payload);
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Contribution submitted — awaiting verification.', 'success');
      bump();
      return payload.contributionId;
    } catch (err) {
      status.set(`Contribution error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return null;
    } finally {
      submitting.value = false;
    }
  }

  // Verify flow (ported): no-self verify, distinct-actor + reciprocity bars,
  // mandatory written reason. The decision UI lives in
  // flows/contribute-flows.ts (verifyFlow); this store op is the gate +
  // payload assembler. The gate + payload are keyed on the machine's CURRENT
  // step (slice #6g): a two-verify schema's second gate carries that step's
  // own stepId ('verify-2') and repeats the named verifier — the milestone
  // carve (the same data rule the verify handler applies) scopes the pair
  // bars to single-verify schemas, and the prior-attested distinctness to
  // all-parties steps (a single-count step never has a partial completion).
  async function verifyContribution(entry: ContributionMirrorEntry, input: { pass: boolean; harm: HarmVerdict; reason: string; severity?: number }): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value) return false;
    if (entry.submitter === username.value) return false;
    const schema = schemaForRecord(entry.record.schemaVersion ?? SCHEMA_VERSION, entry.record.dims);
    const current = schema.steps[d.getContributionStepIndex(entry.record.contributionId)];
    if (!current || current.op !== 'verify_contribution') {
      status.set('This contribution is not awaiting a verification now.', 'error');
      return false;
    }
    const milestoneClaim = schema.steps.filter((s) => s.op === 'verify_contribution').length > 1;
    const allParties = current.requirement.mode === 'all-parties';
    const prior = allParties && entry.verifiedBy ? [entry.verifiedBy] : [];
    if (allParties && prior.includes(username.value)) {
      status.set('You already verified this contribution.', 'error');
      return false;
    }
    const verifier = username.value;
    if (
      !milestoneClaim &&
      (d.node.setContains(RECIP_NAMES.verifiedBy(entry.submitter), verifier) ||
        d.node.setContains(RECIP_NAMES.verifiedBy(verifier), entry.submitter))
    ) {
      status.set('You already verified this submitter’s earlier work — reciprocity bars re-verification.', 'error');
      return false;
    }
    if (!input.reason.trim()) {
      status.set('A written reason is required for every verification.', 'error');
      return false;
    }
    // C_17 orientation (slice #6d): the submitter's guide's name rides the
    // verify payload — attached only when the accessor says the submitter is
    // oriented AND their first-proven register is unset (the handler
    // cross-checks the name against the declare-stamped registry; a forged
    // name is -1, and the once-register kills any later re-carry).
    const guide = d.getOrientationGuide(entry.submitter, members.value);
    const orientationRide = guide !== null && !d.isFirstProven(entry.submitter);
    const payload: VerifyContributionPayload = {
      contributionId: entry.record.contributionId,
      submitter: entry.submitter,
      dims: entry.record.dims,
      // The CURRENT verify step's id — 'verify' on the first gate, the
      // milestone schema's own 'verify-2' on the second (the handler matches
      // the payload's id against the resolved step; identical ids would
      // collapse the two gates).
      stepId: current.stepId,
      pass: input.pass,
      reason: input.reason.trim(),
      harm: input.harm,
      priorVerifiers: prior,
      ...(entry.verifiedBy ? { priorHarm: entry.harm ?? ('none' as HarmVerdict) } : {}),
      // Claim ties (slices #6a/#6e): re-carried from the claim's mirror so the
      // handler's gate can machine-check the tie (the machine cannot enumerate
      // the claim's tie OR-set). Per-dim fields ride their shape's re-carry:
      // recognized on C_19, taught on C_5, both alongside the shared recordId.
      ...(entry.record.dims['19'] !== undefined
        ? { recognized: entry.recognized, recordId: entry.recordIdTie }
        : {}),
      ...(entry.record.dims['5'] !== undefined
        ? { taught: entry.taught, recordId: entry.recordIdTie }
        : {}),
      // The adopted-decision re-carry (slice #6h, C_9): the claim's tie id
      // rides EVERY verify op of a C_9 record (M1 and M2 alike — the bonus
      // hook reads the re-carry at the final gate). The reframe re-carry
      // (slice #6m, C_12) rides the same key on every verify op of a C_12
      // record — the leader-delta gate reads it against the submit-stamped
      // reframedTie pin. Absent on the no-tie C_9 claims — the payload key
      // is dropped when the mirror never saw one.
      ...(entry.record.dims['9'] !== undefined || entry.record.dims['12'] !== undefined
        ? { proposalId: entry.proposalTie }
        : {}),
      // The crisis op (slice #6j, C_16): the mirror's `crisisId` draws the
      // two shapes exactly as the machine dispatches on the payload — a
      // RESPONSE re-carries the tied crisis (the crisisTie pin); a DETECTION
      // carries the REVIEWER'S severity instead (the machine's pass gate
      // requires it 1..5, and the stamp writes it RAW at the final pass).
      ...(entry.record.dims['16'] !== undefined && entry.crisisId
        ? { crisisId: entry.crisisId }
        : {}),
      ...(entry.record.dims['16'] !== undefined && !entry.crisisId && input.severity !== undefined
        ? { severity: input.severity }
        : {}),
      // The dispute resolution's sizing (slice #6n, C_8): the reviewer's
      // severity rides the C_16 pattern exactly — required on the pass path
      // (the machine's gate refuses a severity-less pass), stamped RAW at the
      // final completing verify.
      ...(entry.record.dims['8'] !== undefined && input.severity !== undefined
        ? { severity: input.severity }
        : {}),
      // The joint-build re-carry (slice #6n, C_6): the co-builder's name
      // rides the C_19/C_5 pattern (the machine cannot enumerate the joint
      // OR-set), pinned against the submit-stamped joint set — the mirror
      // never saw one → the payload key is dropped.
      ...(entry.record.dims['6'] !== undefined && entry.jointWith
        ? { jointWith: entry.jointWith }
        : {}),
      // The orientation re-carry (slice #6d): absent when the submitter is
      // un-oriented or already proven — the hook is absent with it.
      ...(orientationRide ? { orientedBy: guide } : {}),
    };
    submitting.value = true;
    try {
      const bytes = await d.verifyContribution(username.value, payload);
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set(`Verification recorded (+${RES_CONFIG.verificationCheckCredit} $RES).`, 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Verify error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  async function settleContribution(entry: ContributionMirrorEntry, input: { reason: string }): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value || entry.submitter !== username.value) return false;
    if (!input.reason.trim()) {
      status.set('A written reason is required to settle.', 'error');
      return false;
    }
    submitting.value = true;
    try {
      // The nurture-share re-carry (slice #6l, C_3): the mentee's declared
      // mentor rides the settle payload — the machine cannot enumerate the
      // per-mentor `mentoring:` OR-sets to FIND the name, so the accessor's
      // member-scan result re-carries and the handler machine-pins it (an
      // un-mentored submitter simply carries no field; the settle's standing
      // effects are independent of it either way).
      const mentor = d.getMentor(entry.submitter, members.value);
      const bytes = await d.settleContribution(username.value, {
        contributionId: entry.record.contributionId,
        submitter: entry.submitter,
        reason: input.reason.trim(),
        verifiers: entry.verifiers ?? [],
        // The record's schema re-carry (slice #6g, C_7): multi-step schemas
        // place the settle step at a different register index, so the
        // handler locates it from these fields.
        dims: entry.record.dims,
        schemaVersion: entry.record.schemaVersion ?? SCHEMA_VERSION,
        ...(mentor ? { mentor } : {}),
        // The joint-build re-carry (slice #6n, C_6): the co-builder's name
        // + the verified verdict's strongest harm (the same PoC trust class
        // as the verifiers list) — the machine pins the name against the
        // submit-stamped joint set and scales the even split by the harm.
        // Absent on every other claim: no re-carry, no C_6 branch.
        ...(entry.record.dims['6'] !== undefined
          ? { jointWith: entry.jointWith, harm: entry.harm ?? ('none' as HarmVerdict) }
          : {}),
      });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Contribution settled.', 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Settle error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  async function appealContribution(entry: ContributionMirrorEntry, input: { reason: string }): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value || entry.submitter !== username.value) return false;
    if (!input.reason.trim()) {
      status.set('A written reason is required to appeal.', 'error');
      return false;
    }
    submitting.value = true;
    try {
      const bytes = await d.appealVerdict(username.value, {
        contributionId: entry.record.contributionId,
        submitter: entry.submitter,
        reason: input.reason.trim(),
        // The record's schema re-carry (slice #6g, C_7): the rewind targets
        // the schema's first verify step and resets EVERY verify gate's
        // counter — a rejected second milestone must not pre-satisfy the
        // re-review.
        dims: entry.record.dims,
        schemaVersion: entry.record.schemaVersion ?? SCHEMA_VERSION,
      });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Appeal recorded — awaiting re-verification.', 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Appeal error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  // Targeted verification (slice #4c): the SUBMITTER adds replacement names
  // to the verifiers set while verification still has open slots. The names
  // are the NEW ones only — the handler grows, never rewrites, the set.
  async function reassignVerifiers(contributionId: string, verifiers: string[]): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value) return false;
    submitting.value = true;
    try {
      const payload: ReassignVerifiersPayload = { contributionId, verifiers };
      const bytes = await d.reassignVerifiers(username.value, payload);
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Additional verifiers named.', 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Reassign error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  // ---- orientation op (slice #6d, C_17) ----

  // The guide's declare from the /custodians Orientation panel: the boolean
  // contract like every op — the panel's flow throws on false so the draft
  // survives a failed submit. First-wins lives in the machine: a repeat
  // declare of an already-oriented member is a rejected op (surfaced as an
  // error status, the submitting state cleared).
  async function declareOrientation(orientee: string): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value || orientee === username.value) return false;
    submitting.value = true;
    try {
      const bytes = await d.declareOrientation(username.value, { orientee });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set(`Orientation declared — you are ${orientee}'s guide.`, 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Orientation error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  // ---- mentoring op (slice #6l, C_3) ----

  // The mentor's declare from the /custodians Mentoring panel: the boolean
  // contract like every op — the panel's flow throws on false so the draft
  // survives a failed submit. The pair once-guard lives in the machine: a
  // re-declare of an already-declared pair is a rejected op (surfaced as an
  // error status, the submitting state cleared).
  async function declareMentoring(mentee: string): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value || mentee === username.value) return false;
    submitting.value = true;
    try {
      const bytes = await d.declareMentoring(username.value, { mentee });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set(`Mentoring declared — you nurture ${mentee}'s growth.`, 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Mentoring error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  // ---- acceptance op (slice #6n, C_8/C_6) ----

  // The registered party's accept from the claim's lifecycle page: the
  // boolean contract like every op — the embedded flow throws on false so the
  // draft survives a failed submit. The gates (the party pin, the once-per-
  // signer bar, the not-terminal check) live in the machine: a non-party or a
  // repeat signature is a rejected op (surfaced as an error status, the
  // submitting state cleared). The filer's name re-carries for the feed row
  // (owner-pinned — a wrong name is a rejected op, not a wrong row).
  async function acceptClaim(claimId: string, claimSubmitter: string): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value) return false;
    submitting.value = true;
    try {
      const bytes = await d.acceptClaim(username.value, { claimId, submitter: claimSubmitter });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Acceptance recorded.', 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Accept error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  // ---- round-spine ops ----

  async function auditRound(input: { fair: boolean; note: string }): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value) return false;
    if (!input.note.trim()) {
      status.set('An audit note is required.', 'error');
      return false;
    }
    submitting.value = true;
    try {
      const bytes = await d.auditRound(username.value, {
        fair: input.fair,
        note: input.note.trim(),
        calibrationVersion: 'v1',
      });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set(input.fair ? 'Round audited as fair.' : 'Round closed with a debt record; next round begins.', input.fair ? 'success' : 'error');
      bump();
      return true;
    } catch (err) {
      status.set(`Audit error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  async function reckonRound(input: { note: string }): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value) return false;
    if (!input.note.trim()) {
      status.set('A reckoning note is required.', 'error');
      return false;
    }
    submitting.value = true;
    try {
      const bytes = await d.reckonRound(username.value, { note: input.note.trim() });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Round reckoned — ready to complete.', 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Reckon error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  async function completeRound(): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value) return false;
    submitting.value = true;
    try {
      const currentRound = d.getCurrentRound();
      const entries = d.getContributions()
        .filter((entry) => d.getContributionStatus(entry.record.contributionId) === 'accepted'
          && d.getContributionRound(entry.record.contributionId) === currentRound)
        .map((entry) => ({ contributionId: entry.record.contributionId, submitter: entry.submitter, dims: entry.record.dims, harm: entry.harm ?? ('none' as const), ...(entry.recognized ? { recipient: entry.recognized } : {}) }));
      if (entries.length === 0) {
        status.set('Nothing settled to aggregate in this round.', 'error');
        return false;
      }
      const bytes = await d.completeRound(username.value, { entries });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set(`Round published — ${entries.length} contribution(s) aggregated.`, 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Complete error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  // ---- the resource band op (slice #6p, C_14) ----

  // The custodian's band set from the /custodians Weights panel: the boolean
  // contract like every op. The custodian gate is client-side here
  // (isCustodian — the machine's policy line 'role:custodian' re-gates
  // server-side exactly like set_rct_alpha) and the integer validation lives
  // in the machine's handler (the panel screens the obvious bad bands first).
  async function setHealthBand(min: number, max: number): Promise<boolean> {
    const d = dao.value;
    if (!d || submitting.value || !isCustodian.value) return false;
    submitting.value = true;
    try {
      const payload: SetHealthBandPayload = { min, max };
      const bytes = await d.setHealthBand(username.value, payload);
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set(`Resource pool band set to [${min}, ${max}].`, 'success');
      bump();
      return true;
    } catch (err) {
      status.set(`Band error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
      return false;
    } finally {
      submitting.value = false;
    }
  }

  async function setRctAlpha(raw: Record<string, number>, version: string) {
    const d = dao.value;
    if (!d || submitting.value) return;
    submitting.value = true;
    try {
      const bytes = await d.setRctAlpha(username.value, { weights: raw, version: version.trim() });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('RCT weights updated.', 'success');
      bump();
    } catch (err) {
      status.set(`Weights error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  async function setCalibrationVersion() {
    const d = dao.value;
    if (!d || submitting.value) return;
    submitting.value = true;
    try {
      const bytes = await d.setCalibrationVersion(username.value, { version: 'v1' });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      status.set('Calibration version set to v1.', 'success');
      bump();
    } catch (err) {
      status.set(`Calibration error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  async function removeMember(target: string) {
    const d = dao.value;
    if (!d || submitting.value || target === username.value) return;
    submitting.value = true;
    try {
      const bytes = await d.removeMember(username.value, { username: target });
      await serverClient.submitOp(bytesToBase64(bytes));
      await safeExecuteRemote(bytes);
      members.value = members.value.filter((m) => m !== target);
      status.set(`${target} removed from the DAO.`, 'success');
      bump();
    } catch (err) {
      status.set(`Remove error: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.error(err);
    } finally {
      submitting.value = false;
    }
  }

  function evidenceSummary(evidenceRef: EvidenceRef): string {
    if (evidenceRef.uri.startsWith('content://')) return `stored evidence (${(evidenceRef.size / 1024).toFixed(1)} KB, ${evidenceRef.mediaType})`;
    return `pointer: ${evidenceRef.uri}`;
  }

  // ---- feed accessors ----

  // Tick-gated read over the dao's own mirror read (which already replays
  // pending ops) — no second accumulator lives in the store.
  function feedEvents(): FeedEvent[] {
    void tick.value;
    return dao.value?.getFeedEvents() ?? [];
  }

  return {
    dao, username, submitting, tick, members, authed, custodians, isCustodian,
    votedProposals,
    bootstrap, teardown, replayLog,
    createProposal, vote, execute,
    startElection, castBallot, finalizeElection, castRunoffVote,
    submitContribution, verifyContribution, settleContribution, appealContribution, reassignVerifiers,
    declareOrientation, declareMentoring, acceptClaim,
    auditRound, reckonRound, completeRound, setRctAlpha, setCalibrationVersion, setHealthBand,
    removeMember,
    evidenceSummary,
    feedEvents,
  };
});
