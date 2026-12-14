const { chromium } = require('playwright');

const PASSWORD = 'TestPassword123!';
// The dev server's port is the default; a parallel audit run points elsewhere
// (PORT env on the server side) without touching the file.
const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:9000/';

// SPA navigation between feature routes — never page.goto: a reload would
// drop the in-memory wallet state the flows rely on. Auth redirects every
// route back to the feed when unauthenticated, so this only ever runs on a
// logged-in page.
const nav = (page, href) => page.click(`header nav a[href="${href}"]`);
// Run against a freshly started dev server (`npm run dev:server` with an
// empty database — e.g. WAVEDB_PATH=/tmp/dao-p3-e2e): members replay the full
// op log at registration, and an earlier session's ops can leave a new
// replica unauthenticated against old signers, leaving their pages without
// prior-state content. The phase-2 round extension below (audit → reckon →
// publish, then a salient quadratic proposal on the published round) also
// REQUIRES the fresh DB: the spine publishes round 1's accepted contributions
// and re-running on a used database would find no open round to close.
//
// The custodian-election section below is ALSO the regression assert for the
// client-wasm wire-drift fix (issue #37): election finalize makes the server
// broadcast a server-signed sync_roles op, which a drifted vendored binary
// cannot deserialize ('Failed to apply update: Operation.deserialize failed')
// so every later client-signed op dies key_stale on the server. With the
// re-synced wasm the grant must APPLY (custodians list renders) and alice's
// post-election ops must be accepted — asserted below, plus a second election
// cycle to prove the key-version catch-up repeats.

async function runUser(username, headless = true) {
  const browser = await chromium.launch({ headless });
  const page = await browser.newPage();
  page.on('console', (msg) => console.log(`[${username}]`, msg.text()));
  page.on('pageerror', (err) => console.log(`[${username} pageerror]`, err.message));

  await page.goto(BASE_URL);
  await page.waitForSelector('#register-username', { timeout: 30000 });

  await page.fill('#register-username', username);
  await page.fill('#register-password', PASSWORD);
  await page.fill('#register-password-confirm', PASSWORD);
  await page.click('#register-form button[type="submit"]');
  await page.waitForSelector('#dashboard:not(.hidden)', { timeout: 30000 });

  // The feed is the landing page now — route to the proposal page up front.
  await nav(page, '/proposals');

  return { browser, page, name: username };
}

async function createProposal(page, title, type, options = '', salientDims = []) {
  await page.selectOption('#proposal-type', type);
  await page.fill('#proposal-title', title);
  await page.fill('#proposal-description', `${type} proposal test`);
  if (options) {
    await page.fill('#proposal-options', options);
  }
  for (const dim of salientDims) {
    await page.check(`.salient-dim[value="${dim}"]`);
  }
  await page.click('#proposal-form button[type="submit"]');
  const card = page.locator(`.proposal-card:has(.proposal-card__title:text-is("${title}"))`).first();
  await card.waitFor({ state: 'visible' });
  return card.locator('.proposal-card__id').first().textContent();
}

async function getOptionTallies(page, proposalId) {
  const card = page.locator(`.proposal-card:has(.proposal-card__id:text-is("${proposalId}"))`).first();
  return card.locator('.vote-stat__value').allTextContents();
}

async function voteOption(page, proposalId, optionLabel) {
  const card = page.locator(`.proposal-card:has(.proposal-card__id:text-is("${proposalId}"))`).first();
  const btn = card.locator(`.vote-option:has-text("${optionLabel}")`).first();
  await btn.waitFor({ state: 'visible' });
  await btn.click({ force: true });
  await page.waitForTimeout(1500);
}

// Drive an in-place wizard flow to completion. `choiceValue` selects the
// flow's FIRST-STEP radio (verify decision / audit fairness); `textValue`
// fills the first text step encountered; `tickMember` ticks the members
// step's checkbox (the reassign flow's pick — members + review, no text);
// `severity` (slice #6j) ticks the C_16 verify turn's SECOND choice step —
// the sizing radios (`.wizard-option--severity[value=…]`, their class keyed
// on the step id, so the drive is EXACT and never touches the decision
// radios). Retries through the flow's own draft-resume path: a failed submit
// keeps the draft (and the open flow), so a later attempt resumes at the
// restored step with everything filled.
async function completeFlow(page, flowId, { choiceValue = null, textValue = '', tickMember = null, severity = null } = {}) {
  // Return value intentionally ignored by callers: the UI effect (settle
  // button, pill flip, next spine button) is the assertion.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const flow = page.locator(`.wizard-flow[data-flow-id="${flowId}"]`);
      if (!(await flow.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return false;
      // Drive only from the CURRENT step: a flow resumed past the choice step
      // renders no radios at all — ':checked' alone can't tell "not checked"
      // from "already committed", so require the control to exist.
      const choiceControl = choiceValue !== null ? flow.locator(`.wizard-option[value="${choiceValue}"]`) : null;
      const atChoiceStep = choiceControl && (await choiceControl.count()) > 0;
      const memberControl = tickMember !== null ? flow.locator(`.wizard-member[value="${tickMember}"]`) : null;
      const atMembersStep = !atChoiceStep && memberControl && (await memberControl.count()) > 0;
      const textareas = flow.locator('textarea');
      if (atChoiceStep) {
        await choiceControl.check();
        await flow.locator('.wizard-next').click();
      }
      // The C_16 sizing step (slice #6j): rides DIRECTLY after the decision
      // choice on a crisis-detection's verify turn — a second choice step. It
      // stands OUTSIDE the decision branch so a draft resume that lands the
      // turn PAST the decision (committed, severity not) still ticks it; a
      // flow whose verify turn carries no sizing step (every other claim)
      // renders none, and the caller never passes a severity there.
      if (severity !== null) {
        const sevControl = flow.locator(`.wizard-option--severity[value="${severity}"]`);
        await sevControl.waitFor({ state: 'visible', timeout: 3000 });
        await sevControl.check();
        await flow.locator('.wizard-next').click();
      }
      if (atChoiceStep) {
        await flow.locator('textarea').waitFor({ state: 'visible', timeout: 3000 });
      }
      if (atMembersStep) {
        // The members step is a review-submit flow's last turn here (the
        // reassign flow has no text step): tick, Next, and wait for the
        // submit control the review step mounts.
        await memberControl.check();
        await flow.locator('.wizard-next').click();
        await flow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 3000 });
      }
      if ((await textareas.count()) > 0) {
        // Fill only when empty: the on-step answer is uncommitted by
        // construction (a commit moves the flow past the step), so a filled
        // textarea here means a prior attempt's NEXT click was swallowed mid-
        // drive (or a backward draft resume) — clicking Next again is the
        // recovery, not a double-advance.
        if (!(await textareas.first().inputValue())) {
          await textareas.first().fill(textValue);
        }
        await flow.locator('.wizard-next').click();
        await flow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 3000 });
      }
      if (await flow.locator('.wizard-submit').count()) {
        if (!(await flow.locator('.wizard-submit').isDisabled())) {
          await flow.locator('.wizard-submit').click();
          return true;
        }
        await page.waitForTimeout(1000); // submitting — retry window
        continue;
      }
      await page.waitForTimeout(1000); // mid-drive race — the outer loop re-enters
    } catch (err) {
      // A transient race inside one attempt must not escape into the caller's
      // UI-effect retry loop.
      await page.waitForTimeout(1000);
    }
  }
  return false;
}

// Drive /contribute/new's wizard (dim choice → verifier pick → summary →
// evidence pointer → review submit); the submit's route push lands on the new
// lifecycle page — waitForURL proves the round-trip succeeded, and the id is
// parsed from the URL the push landed on. The submitter is left ON the
// lifecycle page (the helper's caller keeps acting from it).
//
// `verifierNames` is the TARGETED verification assignment (slice #4c): the
// wizard's members step sits between the dim choice and the summary and its
// pick must be EXACTLY the dim schema's verify requirement count (dim '1' →
// 2, dim '2' → 1, dim '15' → 2 — the corroboration quorum the exposure
// claim's all-parties count-2 schema carries). The pick list offers every
// reciprocity-clear non-self member — in this e2e's fresh DB the reciprocity
// sets are still empty at each submission's pick time, so the named members
// are always offered.
async function submitContribution(submitter, dimValue, summary, verifierNames) {
  const needTicked = Number(dimValue) === 1 || Number(dimValue) === 15 ? 2 : 1;
  if (!Array.isArray(verifierNames) || verifierNames.length !== needTicked) {
    throw new Error(`submitContribution: dim ${dimValue} requires exactly ${needTicked} named verifier(s), got ${JSON.stringify(verifierNames)}`);
  }
  await nav(submitter.page, '/contribute');
  await submitter.page.click('#new-contribution-btn');
  const flow = submitter.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await flow.waitFor({ state: 'visible', timeout: 10000 });
  await flow.locator(`.wizard-option[value="${dimValue}"]`).check();
  await flow.locator('.wizard-next').click();
  // The members pick: waiting on the first checkbox proves the step rendered
  // (options are the store's screened eligible members), then tick exactly
  // the named set — the count-exact validation gates Next otherwise.
  await flow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await flow.locator(`.wizard-member[value="${verifierNames[0]}"]`).check();
  if (needTicked === 2) await flow.locator(`.wizard-member[value="${verifierNames[1]}"]`).check();
  await flow.locator('.wizard-next').click();
  await flow.locator('textarea').fill(summary);
  await flow.locator('.wizard-next').click();
  await flow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/e2e');
  await flow.locator('.wizard-next').click();
  await flow.locator('.wizard-submit').click();
  await submitter.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  const id = submitter.page.url().split('/contribute/')[1];
  console.log('Submitted contribution via wizard flow:', summary, id);
  return id;
}

// Open a contribution's lifecycle page from the feed: click the row whose
// title span carries the summary. SPA clicks only — page.goto is forbidden
// (a reload drops the wallet state). The participants-only list renders the
// row for every actor with an actionable role or a completed act.
async function openContribution(user, rowTitle) {
  await nav(user.page, '/contribute');
  const row = user.page.locator(`.contribution-row:has-text("${rowTitle}")`).first();
  await row.waitFor({ state: 'visible', timeout: 30000 });
  await row.click();
}

// Drive a flow on a contribution's lifecycle page: open it from the feed's
// row link, then drive the current turn's form (verify) via completeFlow.
// The UI effect (the next turn's flow mounting, a pill flip) is the caller's
// assertion.
async function runContributionFlow(user, rowTitle, flowId, { choiceValue = null, textValue = '', severity = null } = {}) {
  await openContribution(user, rowTitle);
  await completeFlow(user.page, flowId, { choiceValue, textValue, severity });
}

// One full wizard cycle (single-verifier schema): submit (TARGETED: the
// submitter names the cycle's sole verifier at the members step), verify,
// settle. Every turn plays on the contribution's lifecycle page
// (/contribute/:id): the submitter lands there on submit (waitForURL in
// submitContribution); the named verifier opens it via their feed row.
async function runWizardCycle(submitter, verifier, dimValue, summary, verifyReason, settleNote) {
  await submitContribution(submitter, dimValue, summary, [verifier.name]);

  const settleFlow = submitter.page.locator('.wizard-flow[data-flow-id="settle"]');

  // Retry until the settle step becomes actionable: each attempt re-opens the
  // page from the verifier's row and drives the verify wizard (harm choice →
  // written reason → review submit). The settle flow only mounts on the
  // submitter's page once the verifier's op has been applied (requirement +
  // step register), so its appearance proves the verify round-trip succeeded
  // — the retired card's settle-button visibility was the equivalent.
  let settleReady = false;
  for (let attempt = 0; !settleReady && attempt < 15; attempt++) {
    await runContributionFlow(verifier, summary, 'verify', { choiceValue: 'yes', textValue: verifyReason });
    settleReady = await settleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!settleReady) {
    const statusBar = await verifier.page.locator('#status').textContent();
    throw new Error(`Settle step never became actionable. Status bar: ${statusBar || '(empty)'}`);
  }

  // The submitter is still on the lifecycle page: drive the settle wizard
  // (note → review submit) and retry until the pill flips to 'accepted' —
  // the pill lives in the lifecycle wizard's head on this page now.
  let settled = false;
  for (let attempt = 0; !settled && attempt < 15; attempt++) {
    await completeFlow(submitter.page, 'settle', { textValue: settleNote });
    settled = await submitter.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!settled) {
    const statusBar = await submitter.page.locator('#status').textContent();
    throw new Error(`Status pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted');
}

// Phase-3 two-verifier cycle (schema v2: C_1's verify is all-parties, count
// 2): submit (TARGETED: the submitter names BOTH cycle verifiers at the
// members step), verify from v1 (whose page then shows the (1/2) progress
// chip), verify from v2, settle. The settle flow only mounts on the
// submitter's page once BOTH verifications have applied.
//
// v1's verify wizard is driven with a harm verdict (`harmChoice`, the FIRST
// decision radio's value — 'yes' by default): 'yes-harm' records a 'reduced'
// verdict on the FIRST check, and the completing check automatically carries
// that verdict forward as the payload's priorHarm (the UI reads it out of
// its mirror), so strongest-wins keeps 'reduced' effective at settle —
// asserted via the lifecycle page's harm receipt.
//
// `observer` (optional): a member the submitter did NOT name. While the
// verify phase is current the cycle proves the protocol's other half on
// their page (the targeting driver's denial assert below): neither the
// contribution row nor an attention-band item for this summary.
async function runTwoVerifierCycle(submitter, v1, v2, dimValue, summary, verifyReason, settleNote, harmChoice = 'yes', observer = null) {
  const contributionId = await submitContribution(submitter, dimValue, summary, [v1.name, v2.name]);

  let halfDone = false;
  for (let attempt = 0; !halfDone && attempt < 15; attempt++) {
    await runContributionFlow(v1, summary, 'verify', { choiceValue: harmChoice, textValue: verifyReason });
    halfDone = await v1.page
      .locator('.lc-phase__progress:text-is("1/2")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!halfDone) {
    const statusBar = await v1.page.locator('#status').textContent();
    throw new Error(`Verify quorum never showed (1/2). Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('VERIFY PROGRESS: (1/2) after the first verifier');

  // THE PROTOCOL ASSERT (targeted verification, UI leg): mid-verify (the
  // contribution pending, the verify step current — the only window where
  // targeting actually gates the surfaces), the UNNAMED member sees neither
  // the row to open (the participants-only list) nor an attention-band item.
  // The machine would reject his op anyway (jest-tested N: an unnamed member
  // verifies → -1). Sampled with retries: an out-of-breath replica lags the
  // targeting register for a beat — the denial must HOLD once applied, a
  // momentary lag is not a violation.
  if (observer) {
    let denied = false;
    let lastRows = -1;
    let lastItems = -1;
    for (let attempt = 0; !denied && attempt < 15; attempt++) {
      try {
        await nav(observer.page, '/contribute');
        lastRows = await observer.page.locator(`.contribution-row:has-text("${summary}")`).count();
        await nav(observer.page, '/');
        lastItems = await observer.page.locator(`#needs-attention .attention__card:has-text("${summary}")`).count();
        denied = lastRows === 0 && lastItems === 0;
      } catch (err) {
        // The demo clock can detach a locator mid-sample — retry below.
      }
      if (!denied) await observer.page.waitForTimeout(1000);
    }
    if (!denied) {
      throw new Error(`The unnamed member still sees a contribution he was not named on: rows=${lastRows}, attention items=${lastItems}`);
    }
    console.log('TARGETED PROTOCOL: the unnamed member is denied both the row and the band item');
  }

  // The second check's pre-drive proof: v2's lifecycle page renders the
  // verify flow (its head reads 'Verify — "<summary>"') with the (1/2)
  // progress chip still up BEFORE v2 acts — the mirror's copy proving the
  // first check replicated to this page (the retired card's 'Verify (2nd)'
  // button label was the equivalent).
  const secondFlow = v2.page.locator('.wizard-flow[data-flow-id="verify"]');
  let secondReady = false;
  for (let attempt = 0; !secondReady && attempt < 15; attempt++) {
    await openContribution(v2, summary);
    secondReady = await secondFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false)
      && (await v2.page.locator('.lc-phase__progress:text-is("1/2")').count()) > 0;
  }
  if (!secondReady) {
    const statusBar = await v2.page.locator('#status').textContent();
    throw new Error(`The second verifier's verify flow (with the 1/2 chip) never rendered. Status bar: ${statusBar || '(empty)'}`);
  }
  const flowTitle = ((await secondFlow.locator('.wizard-flow__head .eyebrow').textContent()) ?? '').trim();
  if (!flowTitle.includes(`Verify — "${summary}"`)) {
    throw new Error(`Expected the verify flow head to read 'Verify — "${summary}"', got '${flowTitle}'`);
  }

  const settleFlow = submitter.page.locator('.wizard-flow[data-flow-id="settle"]');
  let settleReady = false;
  for (let attempt = 0; !settleReady && attempt < 15; attempt++) {
    // the completing check rides 'yes' — it carries the prior verdict
    // (priorHarm from the mirror), so no fresh harm choice is made
    await runContributionFlow(v2, summary, 'verify', { choiceValue: 'yes', textValue: verifyReason });
    settleReady = await settleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!settleReady) {
    const statusBar = await v2.page.locator('#status').textContent();
    throw new Error(`Settle step never became actionable after the second verify. Status bar: ${statusBar || '(empty)'}`);
  }

  let settled = false;
  for (let attempt = 0; !settled && attempt < 15; attempt++) {
    await completeFlow(submitter.page, 'settle', { textValue: settleNote });
    settled = await submitter.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!settled) {
    const statusBar = await submitter.page.locator('#status').textContent();
    throw new Error(`Status pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (two verifiers)');

  // A harm verdict rides the replicate verify ops, so the submitter's settled
  // lifecycle page must render the adjusted receipt once it is accepted
  // ('reduced' → 'accepted — bounty 12 → 6 (harm reduced)' for a C_1 dims
  // '1': 1).
  if (harmChoice !== 'yes') {
    const receipt = submitter.page.locator('.lc-harm');
    await receipt.waitFor({ state: 'visible', timeout: 10000 });
    const receiptText = (await receipt.textContent()).trim();
    console.log('HARM RECEIPT:', receiptText);
    if (!receiptText.includes('(harm reduced)')) {
      throw new Error(`Expected the settled contribution page's harm receipt, got '${receiptText}'`);
    }
  }

  // The settled id is the caller's handle on the accepted claim (the
  // recognition arc ties to the submitter's own accepted record).
  return contributionId;
}

// Phase-3 appeal flow under TARGETED verification (slice #4c): submit (the
// submitter names the verifying-rejecter at the members step) → the
// submitter's reassign section grows the named set by the remaining slot →
// a REJECTING verification (the verify wizard's decision radio answered 'no')
// → the submitter appeals (lifecycle pill 'appealed') → the re-assigned
// verifier re-verifies accepted → settle. The appealed pill must be visible
// between the appeal and the settle. Every pill assert reads the lifecycle
// wizard's head ON the contribution page — and the asserting user stays on
// that page (submitter throughout; rejecter and re-verifier arrive via their
// feed rows).
//
// Why the reassign rides BEFORE the reject: the appeal rewinds the verify
// quorum (the done counter resets) and the pre-appeal rejecter is then
// reciprocity-barred (per-pair once — jest P pinned it), so the extra
// verifier is named BEFORE the reject — a machine-legal growth window (jest
// G: exactly-remaining) that leaves the rewound re-review riding the named
// set that survived the appeal (jest P). Reassign also stays legal THROUGH
// the appeal window (ae2aa6c: the UI gate is machine parity) — the pre-reject
// naming just keeps this arc observable from one page turn.
async function runAppealFlow(submitter, rejecter, reVerifier, reassignName, dimValue, summary, rejectReason, appealReason, reVerifyReason, settleNote) {
  await submitContribution(submitter, dimValue, summary, [rejecter.name]);

  // The reassign section is mounted on the submitter's own lifecycle page
  // (she is still on it post-submit): members step (count = the remaining
  // slot) → review submit. Its landed proof: the added verifier's attention
  // band lights the pending verify item on HIS page (the reassign's
  // push-bump refreshed his projection — and proves his set membership
  // before the reject consumed a slot).
  let reassigned = false;
  for (let attempt = 0; !reassigned && attempt < 15; attempt++) {
    reassigned = await completeFlow(submitter.page, 'reassign', { tickMember: reassignName });
    if (!reassigned) await submitter.page.waitForTimeout(1000);
  }
  if (!reassigned) {
    const statusBar = await submitter.page.locator('#status').textContent();
    throw new Error(`The reassign flow never recorded the added verifier. Status bar: ${statusBar || '(empty)'}`);
  }
  let bandLit = false;
  for (let attempt = 0; !bandLit && attempt < 15; attempt++) {
    try {
      await nav(reVerifier.page, '/');
      bandLit = (await reVerifier.page.locator(`#needs-attention .attention__card:has-text("${summary}")`).count()) > 0;
    } catch (err) {
      // The demo clock can detach a locator mid-sample — retry below.
    }
    if (!bandLit) await reVerifier.page.waitForTimeout(1000);
  }
  if (!bandLit) {
    throw new Error(`The re-assigned verifier's attention band never lit for "${summary}".`);
  }
  console.log('REASSIGN: the named set grew — the added verifier sees the verify band item');

  let rejected = false;
  for (let attempt = 0; !rejected && attempt < 15; attempt++) {
    // the decision radio's 'no' records the rejection with the written reason
    await runContributionFlow(rejecter, summary, 'verify', { choiceValue: 'no', textValue: rejectReason });
    rejected = await submitter.page
      .locator('.lc-pill--rejected')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!rejected) {
    const statusBar = await rejecter.page.locator('#status').textContent();
    throw new Error(`Verification never recorded as rejected. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: rejected');

  // The appeal form is embedded on the submitter's own lifecycle page once
  // the verdict is rejected.
  let appealed = false;
  for (let attempt = 0; !appealed && attempt < 15; attempt++) {
    await completeFlow(submitter.page, 'appeal', { textValue: appealReason });
    appealed = await submitter.page
      .locator('.lc-pill--appealed')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!appealed) {
    const statusBar = await submitter.page.locator('#status').textContent();
    throw new Error(`Appealed pill never appeared. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('APPEALED PILL: visible before settle');

  // (The retired card carried the re-verifier's accuracy stat on the check
  // button's title attribute — 'Your checks: X (Y upheld)'; the lifecycle
  // page renders no such surface, so the re-verification driving through and
  // the settle flow mounting below are the surviving proof.)

  const settleFlow = submitter.page.locator('.wizard-flow[data-flow-id="settle"]');
  let settleReady = false;
  for (let attempt = 0; !settleReady && attempt < 15; attempt++) {
    await runContributionFlow(reVerifier, summary, 'verify', { choiceValue: 'yes', textValue: reVerifyReason });
    settleReady = await settleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!settleReady) {
    const statusBar = await reVerifier.page.locator('#status').textContent();
    throw new Error(`Settle step never became actionable after the re-verification. Status bar: ${statusBar || '(empty)'}`);
  }

  let settled = false;
  for (let attempt = 0; !settled && attempt < 15; attempt++) {
    await completeFlow(submitter.page, 'settle', { textValue: settleNote });
    settled = await submitter.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!settled) {
    const statusBar = await submitter.page.locator('#status').textContent();
    throw new Error(`Status pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted after appeal');
}

// The /round page hosts ONE always-present settlement wizard; the round's
// stage selects the flow (audit at Open, reckon at Audited, publish at
// Reckoned). Drive the current stage's flow, then wait for the stage chip to
// flip to the expected stage name. After publish the round ADVANCES (next
// round, stage Open again) — hence afterStage for publish is 'Open'.
async function runRoundSpineStep(actor, flowId, note, choiceValue = null, afterStage) {
  await nav(actor.page, '/round');
  let driven = false;
  for (let attempt = 0; !driven && attempt < 15; attempt++) {
    if (await actor.page.locator(`.wizard-flow[data-flow-id="${flowId}"]`).count()) {
      await completeFlow(actor.page, flowId, { choiceValue, textValue: note ?? '' });
      driven = await actor.page
        .locator(`.round-step--current:text-is("${afterStage}")`)
        .waitFor({ state: 'visible', timeout: 3000 })
        .then(() => true, () => false);
    } else {
      // A slow apply unmounts this flow after the 3s chip window above — the
      // already-flipped chip must count as driven here, or we'd throw
      // "stuck" on a step that actually landed.
      driven = await actor.page
        .locator(`.round-step--current:text-is("${afterStage}")`)
        .waitFor({ state: 'visible', timeout: 1000 })
        .then(() => true, () => false);
    }
  }
  if (!driven) {
    const statusBar = await actor.page.locator('#status').textContent();
    throw new Error(`Round spine stuck at ${flowId}; stage chip never reached "${afterStage}". Status bar: ${statusBar || '(empty)'}`);
  }
  console.log(`ROUND STAGE: ${afterStage.toLowerCase()}`);
}

// Drive /contribute/new's wizard for a C_13 CLOSURE claim (slice #6p): dim
// choice → the REQUIRED learning text step (the preserved-learning gate —
// its textarea is `.wizard-field--learning`, element-scoped so the summary's
// textarea never collides) → verifier pick → summary → evidence → review.
// `learning` must be the non-empty text (an empty drive never passes Next —
// the negative leg drives that directly against the step instead).
async function submitClosureClaim(submitter, verifierName, summary, learning) {
  await nav(submitter.page, '/contribute');
  await submitter.page.click('#new-contribution-btn');
  const flow = submitter.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await flow.waitFor({ state: 'visible', timeout: 10000 });
  await flow.locator('.wizard-option[value="13"]').check();
  await flow.locator('.wizard-next').click();
  const learningField = flow.locator('.wizard-field--learning');
  await learningField.waitFor({ state: 'visible', timeout: 10000 });
  await learningField.fill(learning);
  await flow.locator('.wizard-next').click();
  await flow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await flow.locator(`.wizard-member--verifiers[value="${verifierName}"]`).check();
  await flow.locator('.wizard-next').click();
  await flow.locator('.wizard-field--summary').fill(summary);
  await flow.locator('.wizard-next').click();
  await flow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/closure');
  await flow.locator('.wizard-next').click();
  await flow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const review = (await flow.locator('#wizard-review').textContent()) ?? '';
  if (!review.includes(`Learning: ${learning}`)) {
    throw new Error(`Closure review missing the learning line: ${review}`);
  }
  await flow.locator('.wizard-submit').click();
  await submitter.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  const id = submitter.page.url().split('/contribute/')[1];
  console.log('Submitted closure claim:', summary, id);
  return id;
}

// The verify → settle half of a closure cycle (the submission already left
// the submitter on the lifecycle page). The verify turn carries NO sizing
// step and NO tie picks (the closure is a plain single-verify walk), and the
// settle round-trip proves the verify landed (the established mechanic).
async function closeSubmissionCycle(submitter, verifier, summary, verifyReason, settleNote) {
  const settleFlow = submitter.page.locator('.wizard-flow[data-flow-id="settle"]');
  let checked = false;
  for (let attempt = 0; !checked && attempt < 15; attempt++) {
    await runContributionFlow(verifier, summary, 'verify', { choiceValue: 'yes', textValue: verifyReason });
    checked = await settleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!checked) await verifier.page.waitForTimeout(1000);
  }
  if (!checked) {
    const statusBar = await verifier.page.locator('#status').textContent();
    throw new Error(`The closure's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  let settled = false;
  for (let attempt = 0; !settled && attempt < 15; attempt++) {
    await completeFlow(submitter.page, 'settle', { textValue: settleNote });
    settled = await submitter.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!settled) await submitter.page.waitForTimeout(1000);
  }
  if (!settled) {
    const statusBar = await submitter.page.locator('#status').textContent();
    throw new Error(`The closure's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (closure)');
}

// The resource pool line on /account (the global pool + the custodian band +
// the stall tick when > 0) — read EXACT after a settle/verify round-trip.
async function poolLine(user) {
  await nav(user.page, '/account');
  await user.page.locator('#account-pool').waitFor({ state: 'visible', timeout: 10000 });
  for (let attempt = 0; ; attempt++) {
    const text = ((await user.page.locator('#account-pool').textContent()) ?? '').trim();
    if (attempt >= 15 || /pool \(band/.test(text)) return text;
    await user.page.waitForTimeout(1000);
  }
}

(async () => {
  let alice = null;
  let bob = null;
  let carol = null;
  let dave = null;
  let eve = null;
  let frank = null;
  let gina = null;
  let harry = null;
  let iris = null;
  let june = null;
  let karl = null;
  let lena = null;
  let milo = null;
  let nora = null;
  let omar = null;
  let quinn = null;
  let rose = null;
  let sam = null;
  let ted = null;
  try {
  const aliceName = 'alice_e2e_' + Math.floor(Math.random() * 10000);
  const bobName = 'bob_e2e_' + Math.floor(Math.random() * 10000);
  const carolName = 'carol_e2e_' + Math.floor(Math.random() * 10000);
  const daveName = 'dave_e2e_' + Math.floor(Math.random() * 10000);
  alice = await runUser(aliceName);
  const directId = await createProposal(alice.page, 'Multi-choice direct', 'direct', 'Alpha, Beta, Gamma');
  console.log('Created multi-choice direct proposal', directId);

  await voteOption(alice.page, directId, 'Beta');

  bob = await runUser(bobName);
  await voteOption(bob.page, directId, 'Alpha');

  const directTallies = await getOptionTallies(alice.page, directId);
  console.log('DIRECT TALLIES:', directTallies);
  if (JSON.stringify(directTallies) !== JSON.stringify(['1', '1', '0'])) {
    throw new Error(`Expected ['1','1','0'] on direct proposal, got ${JSON.stringify(directTallies)}`);
  }

  // Third and fourth live pages for the phase-3 contribution flows: schema
  // v2's C_1 verify step needs TWO distinct verifiers, and the reciprocity
  // guard is strictly one check per MEMBER PAIR (per-pair verify-once plus
  // the mutual loop bar) — the flows need 5 checks but three members carry
  // only 3 pairs, so dave (page 4) is structurally required (see the flows).
  // dave is ALSO the protocol's negative actor: with the flows all naming
  // their verifiers at submit (targeted verification, slice #4c), dave is
  // the UNNAMED member of cycle 1 and the deny-assert below reads his page.
  carol = await runUser(carolName);
  console.log('Third page registered:', carolName);
  dave = await runUser(daveName);
  console.log('Fourth page registered:', daveName);

  // --- Contribution wizard flow (submit -> verify -> settle) ---
  // Runs before quadratic voting: the settled contributions fund the round's
  // $RES bounties and — since phase 2 — the C-dimension tallies that set the
  // salient quadratic vote balance ($RES itself no longer gates votes).

  // Cycle 1 (phase-3 two-verifier C_1, HARM path): alice submits a Building
  // claim naming BOTH verifiers at the wizard's members step (bob + carol —
  // the C_1 verify requirement's exact count 2, a targeted payload); dave,
  // unnamed, is the denial observer mid-verify (asserted in the flow). bob
  // checks it (quorum 1/2) answering 'yes-harm' — the reduced verdict; carol's
  // second check completes the all-parties quorum (2/2) and carries the prior
  // verdict forward automatically (priorHarm from the mirror); alice settles,
  // attesting both verifiers. The verified harm halves the outcome BEFORE
  // payment: alice's bounty is 6 $RES (12 × 0.5, surfaced by the lifecycle
  // page's harm receipt asserted in the flow), while each verifier still
  // earns a check credit (2 $RES); alice's C_1 tally is the halved delta 0.5
  // (it feeds the salient proposal below and the published RCT).
  // The lifecycle pages host every turn — each cycle helper navigates its own
  // actors from the feed (the row link), so no pre-nav runs here.
  const cycle1Summary = 'Wizard-built e2e demo ' + Math.floor(Math.random() * 10000);
  const cycle1Id = await runTwoVerifierCycle(alice, bob, carol, '1', cycle1Summary, 'built and matches the claim', 'accepting the two-verifier outcome', 'yes-harm', dave);

  // --- Account page (both a settle and a verify are knowable) ---
  // alice settled her C_1 claim, so her ledger carries the settle line keyed
  // off the SETTLE event ('settled — bounty <n> — "<summary>"...' newest-
  // first, the harm-reduced bounty); bob checked it, so his carries the
  // verify line ('verification check — "<summary>"'). Amounts jest's job —
  // here the e2e pins presence.
  console.log('The account page: balances + earned ledger');
  await nav(alice.page, '/account');
  await alice.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const resShown = await alice.page.locator('#account-res').textContent();
  console.log('ACCOUNT RES:', (resShown ?? '').trim());
  if (!/\d/.test(resShown ?? '')) throw new Error(`alice's $RES balance never rendered a number (got '${(resShown ?? '').trim()}')`);
  const ledgerText = await alice.page.locator('#ledger').textContent();
  if (!ledgerText.includes('settled — bounty')) throw new Error('ledger missing the settled bounty line');
  if (!ledgerText.includes(cycle1Summary)) throw new Error('ledger missing the settled contribution line');
  await nav(bob.page, '/account');
  await bob.page.locator('#ledger').waitFor({ state: 'visible', timeout: 10000 });
  const bobLedger = await bob.page.locator('#ledger').textContent();
  if (!bobLedger.includes(`verification check — "${cycle1Summary}"`)) throw new Error('bob missing the verification check line');

  // Cycle 2: bob submits a Recording claim naming dave at the members step
  // (the C_2 verify requirement's exact count 1); bob's only eligible peer IS
  // dave — alice is barred for him (bob's pair with alice was consumed when
  // bob checked her C_1, so the reciprocity screen never offers her); dave
  // verifies; bob settles. Pays bob the C_2 base credit (3 $RES) and dave a
  // check credit (2 $RES); bob's settle gives him a C_2 tally of 1.
  await runWizardCycle(bob, dave, '2', 'Wizard-recorded e2e demo ' + Math.floor(Math.random() * 10000), 'the record is attributed and findable', 'accepting the verified outcome');

  // --- Phase-3 appeal flow (targeted): reassign -> reject -> appeal ->
  // re-verify -> settle ---
  // Pair ledger so far (one check per pair, mutual bar kills both
  // directions): a-b, a-c (cycle 1), b-d (cycle 2). The appealed submission
  // belongs to carol (page 3), naming bob at the members step (the C_2
  // verify requirement's exact count 1 — bob is the verifier that will
  // reject, pair b-c). The named set grows BEFORE the reject here (reassign
  // also remains machine-legal through the appeal window — ae2aa6c — but
  // pre-reject naming keeps this arc observable on her page), because the
  // rewound quorum would otherwise be stuck: the rejecter is reciprocity-
  // barred post-appeal. Carol names dave through her lifecycle page's
  // reassign flow (the set grows by exactly the remaining slot, jest G),
  // proven by dave's attention band lighting the pending verify item. bob's
  // check then REJECTS it (the decision radio answered 'no' — pair b-c),
  // carol appeals from her page via the appeal wizard, dave's re-verification
  // overturns it (pair c-d — fresh, dave named via the reassign; the named
  // set survives the appeal, jest P), carol settles.
  // (The retired card showed dave's live accuracy stat on the re-verify
  // button's title — one check, upheld once by cycle 2's settlement-attested
  // verifier list; the lifecycle page dropped that surface.)
  await runAppealFlow(carol, bob, dave, daveName, '2', 'Appealed e2e demo ' + Math.floor(Math.random() * 10000), 'the record does not match the claim', 'the evidence was misread — the record stands', 'the appealed re-review finds the record accurate', 'accepting the re-verified outcome');

  // --- Round spine close (phase 2) ---
  // alice (any member — spine policies are 'role:member OR role:custodian')
  // audits the round fair against the registered v1 calibration, reckons,
  // then completes: complete_round aggregates the THREE accepted
  // contributions, mirroring each entry's harm onto the totals —
  // alice's harm-reduced C_1 contributes 0.5 (0.5 factor), bob's C_2 1 and
  // carol's appealed-and-re-verified C_2 1 (alpha defaults to 1) — so alice
  // publishes 0.5 cumulative RCT and advances to Round 2.
  console.log('Closing round 1 through the spine (audit → reckon → publish)');
  // Each spine step navigates to /round itself; the round's stage selects the
  // always-present wizard's flow and the stage chip flip is the assertion.
  // The $RES seat capture (slice #6i): alice's balance before the spine — the
  // C_11 fairness-audit credit (and the C_10/C_20/C_21 beside it) is tally-only, so
  // the balance must stand EXACTLY here after the spine runs (the J-E invariant's
  // browser seat).
  await nav(alice.page, '/account');
  await alice.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const aliceResBeforeSpine = Number(((await alice.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (Number.isNaN(aliceResBeforeSpine)) {
    throw new Error(`alice's pre-spine $RES balance never rendered a parsable number`);
  }
  await runRoundSpineStep(alice, 'audit', 'phase-4a e2e audit note: fair against v1', 'fair', 'Audited');
  await runRoundSpineStep(alice, 'reckon', 'phase-4a e2e reckon note: records settled', null, 'Reckoned');
  // Publish submits the round's settlement directly (no entry button) and
  // ADVANCES the round — the next round opens at stage Open again; success is
  // proven by the chip flipping back to Open (the Round 2 panel label and the
  // post-publish aggregation asserts below keep their own waits).
  await runRoundSpineStep(alice, 'publish', null, null, 'Open');

  // --- The spine's tally credits (slice #6c) + the fairness-audit credit (slice #6i) + the fair-cycle credit (slice #6o) ---
  // alice drove the spine (audit → reckon → publish), so the C_20/C_21/C_11/C_10
  // credits land on HER tallies: match 1 × the unset-alpha default (1) each —
  // EXACT chip text, element-scoped. (The container textContent would run
  // across span boundaries — the artifact the C_19 pin's note records — and
  // presence alone would miss a units-scale regression, so compare the chips.)
  // C_11 is the AUDIT step's credit: it fires at the audit op itself, one
  // handler over from the C_20 block's shape (no harm term on spine ops).
  // C_10 rides the FAIR close of the same audit: the wheel turns only on a
  // fair cycle, credited beside the unconditional C_11 (slice #6o).
  console.log('The spine pays its tallies: alice C_11 + C_10 + C_20 + C_21');
  await nav(alice.page, '/account');
  const c11Chip = alice.page.locator('#dim-tallies .tally:has-text("C_11")');
  const c10Chip = alice.page.locator('#dim-tallies .tally:has-text("C_10")');
  const c20Chip = alice.page.locator('#dim-tallies .tally:has-text("C_20")');
  const c21Chip = alice.page.locator('#dim-tallies .tally:has-text("C_21")');
  let spineTalliesSeen = false;
  for (let attempt = 0; !spineTalliesSeen && attempt < 15; attempt++) {
    spineTalliesSeen = (await c20Chip.count()) > 0 && (await c21Chip.count()) > 0 && (await c11Chip.count()) > 0 && (await c10Chip.count()) > 0;
    if (!spineTalliesSeen) await alice.page.waitForTimeout(1000);
  }
  if (!spineTalliesSeen) throw new Error(`alice's C_11/C_10/C_20/C_21 tally chips missing from #dim-tallies after the spine`);
  const c11Tally = (await c11Chip.textContent()).trim();
  const c10Tally = (await c10Chip.textContent()).trim();
  const c20Tally = (await c20Chip.textContent()).trim();
  const c21Tally = (await c21Chip.textContent()).trim();
  console.log('SPINE TALLIES:', c11Tally, '|', c10Tally, '|', c20Tally, '|', c21Tally);
  if (c11Tally !== 'C_11 Weighing — 1') {
    throw new Error(`alice's C_11 tally should read 'C_11 Weighing — 1' (the audit credit: match 1 x the unset alpha default 1), got '${c11Tally}'`);
  }
  if (c10Tally !== 'C_10 Cycling — 1') {
    throw new Error(`alice's C_10 tally should read 'C_10 Cycling — 1' (the fair-cycle credit: the fair audit's close, match 1 x the unset alpha default 1), got '${c10Tally}'`);
  }
  if (c20Tally !== 'C_20 Reckoning — 1') {
    throw new Error(`alice's C_20 tally should read 'C_20 Reckoning — 1' (match 1 x the unset alpha default 1), got '${c20Tally}'`);
  }
  if (c21Tally !== 'C_21 Integrating — 1') {
    throw new Error(`alice's C_21 tally should read 'C_21 Integrating — 1' (match 1 x the unset alpha default 1), got '${c21Tally}'`);
  }
  // $RES INVARIANT (C_11 + C_10): the balance stands exactly where the
  // pre-spine capture left it — the embedded credits write tallies, never money.
  const aliceResAfterSpine = Number(((await alice.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (aliceResAfterSpine !== aliceResBeforeSpine) {
    throw new Error(`alice's balance moved across the spine (before ${aliceResBeforeSpine}, after ${aliceResAfterSpine}) — the embedded credits must be tally-only`);
  }
  console.log('SPINE RES INVARIANT: the C_11/C_10/C_20/C_21 credits moved no $RES');

  // --- Quadratic voting (base-only funding since phase 2) ---
  // Without salient dims a quadratic proposal grants the base balance (3), so
  // alice's first vote (cumulative cost 1) counts and her second (cumulative
  // 1+4=5 > 3) is rejected by the server — surfaced as 'Vote error' in the
  // status bar.
  // Back on the proposals page for the quadratic voting block.
  await nav(alice.page, '/proposals');
  const qId = await createProposal(alice.page, 'Multi-choice quadratic', 'quadratic', 'Red, Green, Blue');
  console.log('Created multi-choice quadratic proposal', qId);

  // Retry-until-counted: the demo clock can swallow clicks.
  let firstLanded = false;
  for (let attempt = 0; !firstLanded && attempt < 15; attempt++) {
    await voteOption(alice.page, qId, 'Red');
    const tallies = await getOptionTallies(alice.page, qId);
    firstLanded = tallies[0] === '1';
  }
  let baseVoteRejected = false;
  for (let attempt = 0; !baseVoteRejected && attempt < 15; attempt++) {
    await voteOption(alice.page, qId, 'Red');
    baseVoteRejected = (await alice.page.locator('#status').textContent()).includes('Vote error');
  }
  const qTallies = await getOptionTallies(alice.page, qId);
  console.log('QUADRATIC TALLIES:', qTallies);
  if (!firstLanded) {
    throw new Error(`First base-only quadratic vote never landed; tallies ${JSON.stringify(qTallies)}`);
  }
  if (!baseVoteRejected) {
    throw new Error(`Second base-only quadratic vote (cumulative 1+4=5 > base 3) was not rejected. Tallies: ${JSON.stringify(qTallies)}`);
  }
  if (JSON.stringify(qTallies) !== JSON.stringify(['1', '0', '0'])) {
    throw new Error(`Expected ['1','0','0'] on base-only quadratic proposal, got ${JSON.stringify(qTallies)}`);
  }

  // --- C_19 recognition claim (slice #6a) ---
  // Round 2 is open (the spine closed round 1), so a settled recognition claim
  // here cannot touch the round-1 aggregation asserts already made. The
  // contribute-new flow's steps are a function of the answers: a C_19 claim
  // gains the two tie picks between the dim choice and the verifier pick.
  // alice recognizes bob's work: the recognized pick is bob (members minus
  // self, count 1), the record tie pick is one of ALICE'S OWN ACCEPTED
  // contributions (the landed record picker screens the tie to the viewer's
  // accepted records — cycle 1's settled C_1, its id carried through from the
  // cycle helper), and the reviewer is dave (the only reciprocity-clear
  // non-self member left for alice: bob's and carol's pairs were consumed by
  // cycle 1's checks, so the screened pick list offers dave alone).
  console.log('Recognition: alice recognizes bob’s work, tied to her settled record');
  const claimSummary = 'Recognition e2e demo ' + Math.floor(Math.random() * 10000);
  await nav(alice.page, '/contribute');
  await alice.page.click('#new-contribution-btn');
  const claimFlow = alice.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await claimFlow.waitFor({ state: 'visible', timeout: 10000 });
  // The DERIVED picker carries C_19 (implemented ∧ schema-wired).
  await claimFlow.locator('.wizard-option[value="19"]').check();
  await claimFlow.locator('.wizard-next').click();
  // The recognized pick (count 1): bob — the sorted non-self members.
  await claimFlow.locator('.wizard-member--recognized').first().waitFor({ state: 'visible', timeout: 10000 });
  await claimFlow.locator(`.wizard-member--recognized[value="${bob.name}"]`).check();
  await claimFlow.locator('.wizard-next').click();
  // The record tie pick (count 1): the options are the viewer's OWN accepted
  // contribution ids (raw uuids — the pick prints the raw id, the review maps
  // the summary); the single settled cycle-1 C_1's id.
  await claimFlow.locator('.wizard-member--record').first().waitFor({ state: 'visible', timeout: 10000 });
  await claimFlow.locator(`.wizard-member--record[value="${cycle1Id}"]`).check();
  await claimFlow.locator('.wizard-next').click();
  await claimFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await claimFlow.locator(`.wizard-member--verifiers[value="${dave.name}"]`).check();
  await claimFlow.locator('.wizard-next').click();
  await claimFlow.locator('textarea').fill(claimSummary);
  await claimFlow.locator('.wizard-next').click();
  await claimFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/recognition');
  await claimFlow.locator('.wizard-next').click();
  // The review state carries the claim's shape: the recognized member (the
  // review line) and the tie mapped to its summary from the mirror.
  await claimFlow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const claimReview = (await claimFlow.locator('#wizard-review').textContent()) ?? '';
  if (!claimReview.includes(`Recognized: ${bob.name}`)) throw new Error(`Claim review missing the recognized line: ${claimReview}`);
  if (!claimReview.includes(`Tied record: "${cycle1Summary}"`)) throw new Error(`Claim review missing the tied-record line: ${claimReview}`);
  await claimFlow.locator('.wizard-submit').click();
  await alice.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  console.log('Submitted recognition claim:', alice.page.url().split('/contribute/')[1]);

  // dave's named check: the machine's dim gate walks the verify payload's
  // re-carried tie (a pass on a claim whose tie is not an ACCEPTED record
  // returns -1 — the landed record picker never offers a bogus tie, so the
  // gate's negative legs stay jest's G-A/G-B) and, on the pass, credits the
  // RECOGNIZED member's C_19 tally. The settle flow mounting on alice's page
  // is the round-trip's proof (the established cycle mechanic).
  const claimSettleFlow = alice.page.locator('.wizard-flow[data-flow-id="settle"]');
  let claimChecked = false;
  for (let attempt = 0; !claimChecked && attempt < 15; attempt++) {
    await runContributionFlow(dave, claimSummary, 'verify', { choiceValue: 'yes', textValue: 'the recognized record is accepted' });
    claimChecked = await claimSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!claimChecked) {
    const statusBar = await dave.page.locator('#status').textContent();
    throw new Error(`The recognition claim's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }

  // The claim settles like every schema (alice stays on the lifecycle page).
  let claimSettled = false;
  for (let attempt = 0; !claimSettled && attempt < 15; attempt++) {
    await completeFlow(alice.page, 'settle', { textValue: 'accepting the recognition' });
    claimSettled = await alice.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!claimSettled) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The recognition claim's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (recognition claim)');

  // The tally increment is BOB's (the recognized member — alice earns nothing
  // on C_19): his /account page's dimension tallies show the C_19 chip. The
  // pin reads the CHIP'S OWN element — a container-level textContent would run
  // across adjacent span boundaries ('1' + '20 dimensions untouched' prints as
  // '120', the artifact a container regex once showed), and presence alone
  // would miss a units-scale regression (a raw per-mille read instead of the
  // /1000 display). True value: match 1 × alpha 1 (the unset alpha default).
  await nav(bob.page, '/account');
  const tallyChip = bob.page.locator('#dim-tallies .tally:has-text("C_19")');
  let tallySeen = false;
  for (let attempt = 0; !tallySeen && attempt < 15; attempt++) {
    tallySeen = (await tallyChip.count()) > 0;
    if (!tallySeen) await bob.page.waitForTimeout(1000);
  }
  if (!tallySeen) throw new Error(`bob's C_19 tally missing from #dim-tallies`);
  const claimTally = (await tallyChip.textContent()).trim();
  console.log('RECOGNITION TALLY:', claimTally);
  if (claimTally !== 'C_19 Celebrating — 1') {
    throw new Error(`bob's C_19 tally should read 'C_19 Celebrating — 1' (match 1 x the unset alpha default 1), got '${claimTally}'`);
  }

  // --- Orientation arc (slice #6d, C_17) + the first-crossing credits (slice #6i, C_0) ---
  // The shared first-proven register (the C_0 slice's ONE stamp at the verify
  // handler's tally block) changed the arc's premise: the register stamps on a
  // member's FIRST completed verify step — every submitter's first proven
  // work, its C_0 credit beside the C_17 hook — so the oriented star must
  // arrive with NO prior proven work. bob's own first proven work predates
  // this arc (his Recording cycle above), so the C_17 credit window moves to a
  // FRESH star. The arc registers five members: eve and frank (bob's
  // teaching-fixture verifiers AND the star's first claim's corroborators),
  // iris (the star — a fresh member whose FIRST contribution gets verified in
  // this arc), and gina + harry (her second claim's corroborators, then the
  // exposure section's corroborating pool below — their pairs with ALICE stay
  // unconsumed). bob's claims A/B ride alongside as the teaching arc's
  // fixtures (claim A settles for the tie pick's accepted screen; claim B
  // stays unsettled for its negative); the machine's shared register holds, so
  // bob's own claims rightly ride no guide and pay no C_17.
  console.log('Orientation: alice declares iris’s guide; the credits ride her first proven work');
  const eveName = 'eve_e2e_' + Math.floor(Math.random() * 10000);
  const frankName = 'frank_e2e_' + Math.floor(Math.random() * 10000);
  const irisName = 'iris_e2e_' + Math.floor(Math.random() * 10000);
  eve = await runUser(eveName);
  console.log('Fifth page registered:', eveName);
  frank = await runUser(frankName);
  console.log('Sixth page registered:', frankName);
  iris = await runUser(irisName);
  console.log('Seventh page registered:', irisName);
  const ginaName = 'gina_e2e_' + Math.floor(Math.random() * 10000);
  const harryName = 'harry_e2e_' + Math.floor(Math.random() * 10000);
  gina = await runUser(ginaName);
  console.log('Eighth page registered:', ginaName);
  harry = await runUser(harryName);
  console.log('Ninth page registered:', harryName);

  // bob's fixture claims (the teaching arc's screens), each named to a fresh
  // verifier and verified PLAINLY: eve's check on claim A, then her settle
  // round-trip proves the verify landed; frank's check on claim B leaves it
  // unsettled (the tied-record screen's negative leg). The machine's C_0
  // stamp is bob's OWN first completed verify step (his Recording cycle) —
  // these claims carry no guide and pay no C_17, exactly as the shared
  // register rules.
  const claimASummary = 'Oriented e2e demo A ' + Math.floor(Math.random() * 10000);
  const claimAId = await submitContribution(bob, '2', claimASummary, [eveName]);
  const settleFlowA = bob.page.locator('.wizard-flow[data-flow-id="settle"]');
  const claimBSummary = 'Oriented e2e demo B ' + Math.floor(Math.random() * 10000);
  const claimBId = await submitContribution(bob, '2', claimBSummary, [frankName]);
  // bob parks on claim A's lifecycle page (the parking mechanic every
  // runWizardCycle rides): the settle flow mounts only on the claim being
  // VIEWED, so the verify round-trip's proof below needs bob standing on
  // claim A — not claim B, where submitContribution just left him.
  await openContribution(bob, claimASummary);

  let fixtureAVerified = false;
  for (let attempt = 0; !fixtureAVerified && attempt < 15; attempt++) {
    await runContributionFlow(eve, claimASummary, 'verify', { choiceValue: 'yes', textValue: 'the fixture record checks out' });
    fixtureAVerified = await settleFlowA
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!fixtureAVerified) await eve.page.waitForTimeout(1000);
  }
  if (!fixtureAVerified) {
    const statusBar = await eve.page.locator('#status').textContent();
    throw new Error(`bob's fixture claim A never verified. Status bar: ${statusBar || '(empty)'}`);
  }
  let fixtureASettled = false;
  for (let attempt = 0; !fixtureASettled && attempt < 15; attempt++) {
    await openContribution(bob, claimASummary);
    await completeFlow(bob.page, 'settle', { textValue: 'accepting the fixture record' });
    fixtureASettled = await bob.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!fixtureASettled) await bob.page.waitForTimeout(1000);
  }
  if (!fixtureASettled) {
    const statusBar = await bob.page.locator('#status').textContent();
    throw new Error(`bob's fixture claim A never settled. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('TEACHING FIXTURES: bob’s claim A accepted, claim B pending');
  await openContribution(bob, claimBSummary);
  let fixtureBVerified = false;
  for (let attempt = 0; !fixtureBVerified && attempt < 15; attempt++) {
    await runContributionFlow(frank, claimBSummary, 'verify', { choiceValue: 'yes', textValue: 'the fixture record checks out too' });
    fixtureBVerified = (await bob.page.locator('.wizard-flow[data-flow-id="settle"]').count()) > 0;
    if (!fixtureBVerified) await frank.page.waitForTimeout(1000);
  }
  if (!fixtureBVerified) {
    const statusBar = await frank.page.locator('#status').textContent();
    throw new Error(`bob's fixture claim B never verified. Status bar: ${statusBar || '(empty)'}`);
  }

  // The star's two corroboration claims (C_15 — the classification dim pays
  // no bounty, so iris's $RES stands EXACTLY at zero through the whole arc:
  // the crispest $RES seat for the C_0 invariant pin), BOTH submitted before
  // the declare so the credits' window is provably post-orientation.
  // submitContribution leaves iris ON each claim's lifecycle page — capture
  // each page's settle-flow locator there (the settling turn's mount is the
  // verify round-trip's proof, the established mechanic).
  const creditISummary = 'Crossing e2e demo I ' + Math.floor(Math.random() * 10000);
  await submitContribution(iris, '15', creditISummary, [eveName, frankName]);
  const settleFlowI = iris.page.locator('.wizard-flow[data-flow-id="settle"]');
  const creditIISummary = 'Crossing e2e demo II ' + Math.floor(Math.random() * 10000);
  await submitContribution(iris, '15', creditIISummary, [ginaName, harryName]);
  const settleFlowII = iris.page.locator('.wizard-flow[data-flow-id="settle"]');

  // The star's $RES seat: zero, parsed once here — the credit events below
  // must leave it standing.
  await nav(iris.page, '/account');
  await iris.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const irisRes = Number(((await iris.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (irisRes !== 0) {
    throw new Error(`iris's corroboration claims should have moved no $RES before any credit event (got '${irisRes}')`);
  }

  // The declare: alice's /custodians Orientation panel drives its mini flow
  // (members pick count 1 — the candidates are the members minus self minus
  // the already-oriented, so iris is offered) → review → submit.
  await nav(alice.page, '/custodians');
  const orientationFlow = alice.page.locator('.wizard-flow[data-flow-id="orientation"]');
  await orientationFlow.waitFor({ state: 'visible', timeout: 10000 });
  // The candidates are checkboxes (inputs carry no text): screen by the
  // checkbox VALUES — iris offered, and the once-register screens everyone
  // already oriented.
  const irisCandidate = orientationFlow.locator(`.wizard-member[value="${irisName}"]`);
  let irisOffered = false;
  for (let attempt = 0; !irisOffered && attempt < 10; attempt++) {
    irisOffered = (await irisCandidate.count()) > 0;
    if (!irisOffered) await alice.page.waitForTimeout(1000);
  }
  if (!irisOffered) {
    throw new Error(`The orientation panel never offered iris`);
  }
  const offeredLabels = await orientationFlow.locator('.wizard-choice .wizard-member + span').allTextContents();
  console.log('ORIENTATION CANDIDATES:', offeredLabels.length, 'offered —', offeredLabels.join(', '));
  let oriented = false;
  for (let attempt = 0; !oriented && attempt < 10; attempt++) {
    oriented = await completeFlow(alice.page, 'orientation', { tickMember: irisName });
    if (!oriented) await alice.page.waitForTimeout(1000);
  }
  if (!oriented) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The orientation never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('ORIENTATION DECLARED:', aliceName, '→', irisName);

  // The onboarding trail's feed row: 'X runs orientation for Y'.
  let feedRowSeen = false;
  for (let attempt = 0; !feedRowSeen && attempt < 15; attempt++) {
    await nav(alice.page, '/');
    feedRowSeen = (await alice.page.locator(`.event-row:has-text("runs orientation for ${irisName}")`).count()) > 0;
    if (!feedRowSeen) await alice.page.waitForTimeout(1000);
  }
  if (!feedRowSeen) throw new Error(`The feed never showed alice's orientation row for iris`);
  console.log('FEED ROW: runs orientation for', irisName);

  // ATTENDANCE-ONLY: the declare alone moves no tallies — alice's C_17 chip
  // AND the star's C_0 chip must be absent (element-scoped) BEFORE any of the
  // star's work verifies.
  await nav(alice.page, '/account');
  const c17ChipAbsent = alice.page.locator('#dim-tallies .tally:has-text("C_17")');
  if ((await c17ChipAbsent.count()) !== 0) {
    throw new Error(`alice's C_17 chip appeared before iris's first verify: '${await c17ChipAbsent.first().textContent()}'`);
  }
  await nav(iris.page, '/account');
  const c0ChipAbsent = iris.page.locator('#dim-tallies .tally:has-text("C_0")');
  if ((await c0ChipAbsent.count()) !== 0) {
    throw new Error(`iris's C_0 chip appeared before her first verify: '${await c0ChipAbsent.first().textContent()}'`);
  }
  console.log('ATTENDANCE-ONLY: no C_17 chip (guide) and no C_0 chip (star) after the declare alone');

  // The star's FIRST proven work: eve's corroborating check parks the
  // corroboration at (1/2), frank's completing check is the credit event —
  // the payload rides the guide's name (the verifier's mirror: iris oriented,
  // first-proven unset) — and the machine credits BOTH consumers of the
  // shared block: the guide's C_17 tally ('C_17 Meaning — 1') and the STAR's
  // C_0 ('C_0 Crossing — 1', the entry credit for her first work a third
  // party validated). The pins read the chips' OWN elements, EXACT text
  // (the established standard).
  const c17Chip = alice.page.locator('#dim-tallies .tally:has-text("C_17")');
  const c0Chip = iris.page.locator('#dim-tallies .tally:has-text("C_0")');
  await openContribution(iris, creditISummary);
  let quorumHalf = false;
  for (let attempt = 0; !quorumHalf && attempt < 15; attempt++) {
    await runContributionFlow(eve, creditISummary, 'verify', { choiceValue: 'yes', textValue: 'the star’s first crossing checks out' });
    quorumHalf = await eve.page
      .locator('.lc-phase__progress:text-is("1/2")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!quorumHalf) await eve.page.waitForTimeout(1000);
  }
  if (!quorumHalf) {
    const statusBar = await eve.page.locator('#status').textContent();
    throw new Error(`iris's first claim never showed the (1/2) corroboration quorum. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CROSSING PROGRESS: (1/2) after eve’s corroborating check');

  let firstCrossingDone = false;
  for (let attempt = 0; !firstCrossingDone && attempt < 15; attempt++) {
    await runContributionFlow(frank, creditISummary, 'verify', { choiceValue: 'yes', textValue: 'the second corroborator agrees' });
    firstCrossingDone = await settleFlowI
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!firstCrossingDone) await frank.page.waitForTimeout(1000);
  }
  if (!firstCrossingDone) {
    const statusBar = await frank.page.locator('#status').textContent();
    throw new Error(`iris's first claim's completing check never recorded. Status bar: ${statusBar || '(empty)'}`);
  }

  let bothCreditsSeen = false;
  // The chips are /account-mounted (route-scoped in the SPA): walk iris back
  // to her account before polling — alice's page was left there by the
  // attendance assert.
  await nav(iris.page, '/account');
  for (let attempt = 0; !bothCreditsSeen && attempt < 15; attempt++) {
    bothCreditsSeen = (await c17Chip.count()) > 0 && (await c0Chip.count()) > 0;
    if (!bothCreditsSeen) {
      await alice.page.waitForTimeout(1000);
      await iris.page.waitForTimeout(1000);
    }
  }
  if (!bothCreditsSeen) throw new Error(`the credit chips missing after iris's first proven work (guide C_17 / star C_0)`);
  const guideTally = (await c17Chip.textContent()).trim();
  const crossingTally = (await c0Chip.textContent()).trim();
  console.log('CROSSING TALLIES:', guideTally, '|', crossingTally);
  if (guideTally !== 'C_17 Meaning — 1') {
    throw new Error(`alice's C_17 tally should read 'C_17 Meaning — 1' (match 1 x the unset alpha default 1), got '${guideTally}'`);
  }
  if (crossingTally !== 'C_0 Crossing — 1') {
    throw new Error(`iris's C_0 tally should read 'C_0 Crossing — 1' (the first-crossing credit: match 1 x the unset alpha default 1), got '${crossingTally}'`);
  }
  // $RES INVARIANT (C_0): the star's balance stands exactly at its captured
  // seat — the embedded credit writes her tally, never money.
  await nav(iris.page, '/account');
  const irisResAfterFirst = Number(((await iris.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (irisResAfterFirst !== irisRes) {
    throw new Error(`iris's balance moved across her first proven work (before ${irisRes}, after ${irisResAfterFirst}) — the C_0 credit must be tally-only`);
  }
  console.log('CROSSING RES INVARIANT: the C_0 credit moved no $RES');

  // The star settles her first claim like every schema.
  let firstSettled = false;
  for (let attempt = 0; !firstSettled && attempt < 15; attempt++) {
    await openContribution(iris, creditISummary);
    await completeFlow(iris.page, 'settle', { textValue: 'accepting the corroborated crossing' });
    firstSettled = await iris.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!firstSettled) await iris.page.waitForTimeout(1000);
  }
  if (!firstSettled) {
    const statusBar = await iris.page.locator('#status').textContent();
    throw new Error(`iris's first claim's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (iris’s first claim)');

  // The once-guard: the star's SECOND verified contribution — her claim II,
  // corroborated by gina + harry — adds NEITHER: the verifiers' mirrors see
  // the stamp, so no re-carry rides, and the shared register consumes both
  // consumers. Both chips hold at EXACTLY 1 (reads after the settle flow's
  // mount settles replication).
  await openContribution(iris, creditIISummary);
  let quorumHalfII = false;
  for (let attempt = 0; !quorumHalfII && attempt < 15; attempt++) {
    await runContributionFlow(gina, creditIISummary, 'verify', { choiceValue: 'yes', textValue: 'the star’s second crossing checks out' });
    quorumHalfII = await gina.page
      .locator('.lc-phase__progress:text-is("1/2")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!quorumHalfII) await gina.page.waitForTimeout(1000);
  }
  if (!quorumHalfII) {
    const statusBar = await gina.page.locator('#status').textContent();
    throw new Error(`iris's second claim never showed the (1/2) corroboration quorum. Status bar: ${statusBar || '(empty)'}`);
  }
  let secondCrossingDone = false;
  for (let attempt = 0; !secondCrossingDone && attempt < 15; attempt++) {
    await runContributionFlow(harry, creditIISummary, 'verify', { choiceValue: 'yes', textValue: 'the second corroboration completes' });
    secondCrossingDone = await settleFlowII
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!secondCrossingDone) await harry.page.waitForTimeout(1000);
  }
  if (!secondCrossingDone) {
    const statusBar = await harry.page.locator('#status').textContent();
    throw new Error(`iris's second claim's completing check never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  await nav(alice.page, '/account');
  await nav(iris.page, '/account');
  await alice.page.waitForTimeout(1000);
  await iris.page.waitForTimeout(1000);
  const guideTallyAfterSecond = (await c17Chip.textContent()).trim();
  const crossingTallyAfterSecond = (await c0Chip.textContent()).trim();
  console.log('CROSSING TALLIES (after the second claim):', guideTallyAfterSecond, '|', crossingTallyAfterSecond);
  if (guideTallyAfterSecond !== 'C_17 Meaning — 1' || crossingTallyAfterSecond !== 'C_0 Crossing — 1') {
    throw new Error(`the once-guard must hold after the star's second verified contribution, got C_17 '${guideTallyAfterSecond}' / C_0 '${crossingTallyAfterSecond}'`);
  }
  const irisResAfterSecond = Number(((await iris.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (irisResAfterSecond !== irisRes) {
    throw new Error(`iris's balance moved across her second claim (before ${irisRes}, after ${irisResAfterSecond})`);
  }
  console.log('ONCE-REGISTER: the star’s second verified contribution added NEITHER — the chips hold at 1');

  // --- C_5 teaching claim (slice #6e) ---
  // Rides the claim-family arcs (recognition → orientation): it MUST come
  // after the orientation arc, because its reviewer needs a fresh reciprocity
  // pair with alice — every base-cast pair (bob, carol, dave) is consumed by
  // the earlier flows, and eve has only ever checked bob's and iris's work
  // (never alice's). Round 2 is still open (the spine closed round 1 and
  // round 2 is never published in this script), so the claim's contributions
  // cannot touch any published-aggregate assert downstream.
  //
  // alice claims she taught bob: the taught pick is bob (members minus self),
  // the record tie pick is a record AUTHORED BY BOB (slice #6e's sharpened
  // tie — the picker screens the chosen taught member's ACCEPTED records: bob's
  // settled oriented claim A; the still-UNSETTLED claim B and ALICE'S cycle-1
  // record are screened out — asserted), the reviewer is eve (alice's fresh
  // pair). Eve's named check rides the re-carried taught/record tie (the
  // machine pins both against the claim's stamps AND the tied record's owner
  // set — negative legs jest's G-5-A/B/C) and, on the pass, credits the
  // FILER's C_5 tally (the teacher's demonstrated-teaching dimension — the
  // per-dim credit target that differs from C_19's recognized recipient).
  console.log('Teaching: alice claims she taught bob — the tie is bob’s proven record');
  const teachSummary = 'Teaching e2e demo ' + Math.floor(Math.random() * 10000);
  await nav(alice.page, '/contribute');
  await alice.page.click('#new-contribution-btn');
  const teachFlow = alice.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await teachFlow.waitFor({ state: 'visible', timeout: 10000 });
  // The DERIVED picker carries C_5 (implemented ∧ schema-wired ∧ pickable).
  await teachFlow.locator('.wizard-option[value="5"]').check();
  await teachFlow.locator('.wizard-next').click();
  // The taught pick (count 1): bob — the sorted non-self members.
  await teachFlow.locator('.wizard-member--taught').first().waitFor({ state: 'visible', timeout: 10000 });
  await teachFlow.locator(`.wizard-member--taught[value="${bobName}"]`).check();
  await teachFlow.locator('.wizard-next').click();
  // The record tie pick (count 1): the options are the CHOSEN taught member's
  // accepted records — bob's settled oriented claim A among them. The screen's
  // two negative asserts: alice's own accepted cycle-1 record and bob's
  // UNSETTLED claim B are never offered on a claim teaching bob.
  const recordPick = teachFlow.locator('.wizard-member--record').first();
  await recordPick.waitFor({ state: 'visible', timeout: 10000 });
  const taughtScreen = teachFlow.locator(`.wizard-member--record[value="${claimAId}"]`);
  let taughtRecordOffered = false;
  for (let attempt = 0; !taughtRecordOffered && attempt < 10; attempt++) {
    taughtRecordOffered = (await taughtScreen.count()) > 0;
    if (!taughtRecordOffered) await alice.page.waitForTimeout(1000);
  }
  if (!taughtRecordOffered) {
    throw new Error(`The teaching claim's record pick never offered the taught member's accepted record (${claimAId})`);
  }
  const wrongOwnerOffered = await teachFlow.locator(`.wizard-member--record[value="${cycle1Id}"]`).count();
  if (wrongOwnerOffered !== 0) {
    throw new Error(`The tie pick offered alice's own record on a claim teaching bob — the owner screen never landed`);
  }
  const unsettledOffered = await teachFlow.locator(`.wizard-member--record[value="${claimBId}"]`).count();
  if (unsettledOffered !== 0) {
    throw new Error(`The tie pick offered bob's UNSETTLED claim B — the accepted-only screen never landed`);
  }
  await taughtScreen.check();
  await teachFlow.locator('.wizard-next').click();
  await teachFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await teachFlow.locator(`.wizard-member--verifiers[value="${eveName}"]`).check();
  await teachFlow.locator('.wizard-next').click();
  await teachFlow.locator('textarea').fill(teachSummary);
  await teachFlow.locator('.wizard-next').click();
  await teachFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/teaching');
  await teachFlow.locator('.wizard-next').click();
  // The review state carries the claim's shape: the taught member by name and
  // the tie mapped to its summary from the mirror.
  await teachFlow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const teachReview = (await teachFlow.locator('#wizard-review').textContent()) ?? '';
  if (!teachReview.includes(`Taught: ${bobName}`)) throw new Error(`Teaching claim review missing the taught line: ${teachReview}`);
  if (!teachReview.includes(`Tied record: "${claimASummary}"`)) throw new Error(`Teaching claim review missing the tied-record line: ${teachReview}`);
  await teachFlow.locator('.wizard-submit').click();
  await alice.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  console.log('Submitted teaching claim:', alice.page.url().split('/contribute/')[1]);

  // eve's named check → the settle flow mounts on alice's page (the
  // established round-trip proof), retrying through the demo clock.
  const teachSettleFlow = alice.page.locator('.wizard-flow[data-flow-id="settle"]');
  let teachChecked = false;
  for (let attempt = 0; !teachChecked && attempt < 15; attempt++) {
    await runContributionFlow(eve, teachSummary, 'verify', { choiceValue: 'yes', textValue: 'the student’s record demonstrates the teaching' });
    teachChecked = await teachSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!teachChecked) await eve.page.waitForTimeout(1000);
  }
  if (!teachChecked) {
    const statusBar = await eve.page.locator('#status').textContent();
    throw new Error(`The teaching claim's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }

  // The claim settles like every schema (alice stays on the lifecycle page).
  let teachSettled = false;
  for (let attempt = 0; !teachSettled && attempt < 15; attempt++) {
    await completeFlow(alice.page, 'settle', { textValue: 'accepting the teaching claim' });
    teachSettled = await alice.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!teachSettled) await alice.page.waitForTimeout(1000);
  }
  if (!teachSettled) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The teaching claim's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (teaching claim)');

  // The tally increment is ALICE's (the FILER — the teacher's
  // demonstrated-teaching tally; bob earns nothing on her claim). The pin
  // reads the chip's OWN element, EXACT text (match 1 × the unset alpha
  // default 1, the established standard; the container textContent would run
  // across span boundaries).
  await nav(alice.page, '/account');
  const teachChip = alice.page.locator('#dim-tallies .tally:has-text("C_5")');
  let teachTallySeen = false;
  for (let attempt = 0; !teachTallySeen && attempt < 15; attempt++) {
    teachTallySeen = (await teachChip.count()) > 0;
    if (!teachTallySeen) await alice.page.waitForTimeout(1000);
  }
  if (!teachTallySeen) throw new Error(`alice's C_5 tally missing from #dim-tallies after the teaching claim`);
  const teachTally = (await teachChip.textContent()).trim();
  console.log('TEACHING TALLY:', teachTally);
  if (teachTally !== 'C_5 Teaching — 1') {
    throw new Error(`alice's C_5 tally should read 'C_5 Teaching — 1' (match 1 x the unset alpha default 1), got '${teachTally}'`);
  }
  // The STUDENT earned nothing: bob carries no C_5 chip.
  await nav(bob.page, '/account');
  await bob.page.locator('#ledger').waitFor({ state: 'visible', timeout: 10000 });
  if ((await bob.page.locator('#dim-tallies .tally:has-text("C_5")').count()) !== 0) {
    throw new Error(`bob (the student) carries a C_5 chip — the filer's tally was misattributed`);
  }

  // --- C_15 exposure claims (slice #6f) ---
  // The claim family's corroboration shape: the filer names TWO corroborators
  // at the wizard's verifiers pick (the C_15 schema's all-parties count-2 —
  // submitContribution's exact-tick rule covers dim '15'), the flow gains NO
  // tie picks between the dim choice and the verifiers pick (claimTieSteps(15)
  // is empty — pinned jest-side), and the penalty gateway pays the mirror
  // image when the claim's verification completes with a REJECT.
  //
  // WHY gina + harry (registered in the orientation arc above as iris's
  // second claim's corroborators): reciprocity is strictly one check per
  // member pair in BOTH directions, and every base-cast pair with alice is
  // already consumed by the flows above (bob, carol, dave, eve all checked
  // alice's work) — but gina's and harry's pairs with ALICE are still
  // unconsumed (they have only checked IRIS), so alice's pick list offers
  // them. They sort after every member the ballot sections below assert on,
  // so the custodian-election asserts are untouched. (Alice's own C_0 credit
  // fired long ago — her first proven work was cycle 1's completing check —
  // so this claim's completion rides no first-crossing event.)
  console.log('Exposure: gina and harry corroborate (pairs with alice still fresh)');
  // THE CREDIT ARC: alice's exposure claim, corroborators gina + harry.
  // Gina's upheld check shows the all-parties (1/2) quorum chip; Harry's
  // completing check credits the FILER's C_15 tally (match 1 × the unset
  // alpha default 1 — the same filer-credit shape as the C_5 claim, and no
  // $RES moves because the classification dim pays no bounty); alice settles.
  console.log('Exposure credit arc: alice files, gina + harry uphold');
  const exposeSummary = 'Exposure e2e demo ' + Math.floor(Math.random() * 10000);
  await submitContribution(alice, '15', exposeSummary, [ginaName, harryName]);
  const exposeSettleFlow = alice.page.locator('.wizard-flow[data-flow-id="settle"]');

  let exposeHalf = false;
  for (let attempt = 0; !exposeHalf && attempt < 15; attempt++) {
    await runContributionFlow(gina, exposeSummary, 'verify', { choiceValue: 'yes', textValue: 'the incentive skew is real' });
    exposeHalf = await gina.page
      .locator('.lc-phase__progress:text-is("1/2")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!exposeHalf) {
    const statusBar = await gina.page.locator('#status').textContent();
    throw new Error(`The exposure claim's quorum never showed (1/2). Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('EXPOSURE PROGRESS: (1/2) after the first corroborator');

  let exposeVerified = false;
  for (let attempt = 0; !exposeVerified && attempt < 15; attempt++) {
    await runContributionFlow(harry, exposeSummary, 'verify', { choiceValue: 'yes', textValue: 'the second corroborator agrees' });
    exposeVerified = await exposeSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!exposeVerified) {
    const statusBar = await harry.page.locator('#status').textContent();
    throw new Error(`The exposure claim's second corroborator never completed. Status bar: ${statusBar || '(empty)'}`);
  }

  let exposeSettled = false;
  for (let attempt = 0; !exposeSettled && attempt < 15; attempt++) {
    await completeFlow(alice.page, 'settle', { textValue: 'accepting the corroborated exposure' });
    exposeSettled = await alice.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!exposeSettled) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The exposure claim's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (exposure credit arc)');

  // The FILER's chip: 'C_15 Exposing — 1', EXACT (element-scoped — a
  // container read would run across adjacent span boundaries, and presence
  // alone would miss a units-scale regression, the established standard).
  await nav(alice.page, '/account');
  const exposeChip = alice.page.locator('#dim-tallies .tally:has-text("C_15")');
  let exposeTallySeen = false;
  for (let attempt = 0; !exposeTallySeen && attempt < 15; attempt++) {
    exposeTallySeen = (await exposeChip.count()) > 0;
    if (!exposeTallySeen) await alice.page.waitForTimeout(1000);
  }
  if (!exposeTallySeen) throw new Error(`alice's C_15 tally missing from #dim-tallies after the exposure arc`);
  const exposeTally = (await exposeChip.textContent()).trim();
  console.log('EXPOSURE TALLY:', exposeTally);
  if (exposeTally !== 'C_15 Exposing — 1') {
    throw new Error(`alice's C_15 tally should read 'C_15 Exposing — 1' (match 1 x the unset alpha default 1), got '${exposeTally}'`);
  }

  // THE PENALTY ARC: eve's false exposure, corroborators carol + dave. A
  // rejection terminates the lifecycle immediately — the machine's final
  // resolution happens at the FIRST reject — so carol's REJECT is where the
  // gateway fires (dave is never asked): eve's C_15 tally takes the symmetric
  // penalty (−match × alpha 15, the per-mille accumulate with a negative
  // delta) and her chip reads NEGATIVE. The penalty is credibility-only —
  // no $RES moves (the account balance is asserted below as chip presence's
  // jest-side counterpart).
  console.log('Exposure penalty arc: eve files, carol rejects');
  const falseSummary = 'False exposure e2e demo ' + Math.floor(Math.random() * 10000);
  await submitContribution(eve, '15', falseSummary, [carolName, daveName]);

  let falseRejected = false;
  for (let attempt = 0; !falseRejected && attempt < 15; attempt++) {
    await runContributionFlow(carol, falseSummary, 'verify', { choiceValue: 'no', textValue: 'the claimed skew is disproven' });
    falseRejected = await eve.page
      .locator('.lc-pill--rejected')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!falseRejected) {
    const statusBar = await eve.page.locator('#status').textContent();
    throw new Error(`The false exposure's reject never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: rejected (exposure penalty arc)');

  // The FILER's chip renders the NEGATIVE tally: the tally panel lists every
  // nonzero tally (C_15's penalty is the negative state the panel now shows),
  // and the per-mille register −1000 renders as '-1' after the /1000 read.
  await nav(eve.page, '/account');
  const falseChip = eve.page.locator('#dim-tallies .tally:has-text("C_15")');
  let falseTallySeen = false;
  for (let attempt = 0; !falseTallySeen && attempt < 15; attempt++) {
    falseTallySeen = (await falseChip.count()) > 0;
    if (!falseTallySeen) await eve.page.waitForTimeout(1000);
  }
  if (!falseTallySeen) throw new Error(`eve's C_15 penalty tally missing from #dim-tallies after the rejected exposure`);
  const falseTally = (await falseChip.textContent()).trim();
  console.log('PENALTY TALLY:', falseTally);
  if (falseTally !== 'C_15 Exposing — -1') {
    throw new Error(`eve's C_15 tally should read 'C_15 Exposing — -1' (the symmetric penalty: −match x the unset alpha default), got '${falseTally}'`);
  }


  // --- C_7 milestone claims (slice #6g) ---
  // The claim family's two-gate shape: ONE named verifier carries BOTH of
  // the two-verify-step schema's milestones — and a pair whose check history
  // is already consumed (bob checked alice's C_1 back in cycle 1) stays
  // eligible, because the milestone claim's pair rule keys per-verify-STEP
  // (the machine's carve, jest M-F; the single-verify schemas keep the
  // standing pair-once bar verbatim). The milestones shape the credit's
  // TIMING, not its count: bob's M1 check advances the rail to the M2 phase
  // and pays NO claim credit; his M2 check ('verify-2') is the final —
  // credited once — gate; the filer settles. Both checks pay the standing
  // +2 per-check credit (+4 total, pinned on bob's balance delta), and no
  // $RES moves to the filer (the classification dim pays no bounty).
  console.log('Milestone arc: alice files a C_7 naming bob');
  await nav(bob.page, '/account');
  await bob.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const bobResBefore = Number(((await bob.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (Number.isNaN(bobResBefore)) {
    throw new Error(`bob's pre-arc $RES balance never rendered a parsable number`);
  }

  const milestoneSummary = 'Milestone e2e demo ' + Math.floor(Math.random() * 10000);
  await submitContribution(alice, '7', milestoneSummary, [bobName]);
  const milestoneSettleFlow = alice.page.locator('.wizard-flow[data-flow-id="settle"]');

  // Bob's M1 check (the 'verify' step): the pass advances past it, and the
  // phase rail on his page moves to the M2 phase — its own (0/1) progress
  // chip on the current 'Milestone 2' phase, with the verify flow still the
  // mounted turn (the SAME flow the first gate used). Each retry SAMPLES
  // the rail first and only drives when it has not advanced: the M2 phase
  // mounts the same flow id, so a blind re-drive would run the SECOND check.
  let m1Advanced = false;
  for (let attempt = 0; !m1Advanced && attempt < 15; attempt++) {
    m1Advanced = await bob.page
      .locator('.lc-phase:has-text("Milestone 2") .lc-phase__progress:text-is("0/1")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!m1Advanced) {
      await runContributionFlow(bob, milestoneSummary, 'verify', { choiceValue: 'yes', textValue: 'the first milestone checks out' });
    }
  }
  if (!m1Advanced) {
    const statusBar = await bob.page.locator('#status').textContent();
    throw new Error(`The milestone rail never advanced to the M2 phase after the first check. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('MILESTONE RAIL: advanced to the M2 phase after bob\'s first check');

  // No claim credit yet (the credit's timing is M2): alice's page still shows
  // the second gate waiting — the milestone waiting text, not a member name.
  let m2Waiting = false;
  for (let attempt = 0; !m2Waiting && attempt < 15; attempt++) {
    await nav(alice.page, '/contribute');
    const row = alice.page.locator(`.contribution-row:has-text("${milestoneSummary}")`).first();
    await row.waitFor({ state: 'visible', timeout: 10000 });
    await row.click();
    m2Waiting = await alice.page
      .locator('.lc-phase:has-text("Milestone 2") .lc-phase__wait:text-is("awaiting the second milestone check")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!m2Waiting) {
    throw new Error(`alice's milestone page never showed the M2 phase waiting on the second check`);
  }
  console.log('MILESTONE PHASE TEXT: awaiting the second milestone check');

  // Bob's M2 check (the 'verify-2' step): the SAME verifier's second op is
  // the final gate — credited once — and the settle flow mounts for the
  // filer (she is still on her lifecycle page).
  let m2Verified = false;
  for (let attempt = 0; !m2Verified && attempt < 15; attempt++) {
    await runContributionFlow(bob, milestoneSummary, 'verify', { choiceValue: 'yes', textValue: 'the second milestone checks out' });
    m2Verified = await milestoneSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!m2Verified) {
    const statusBar = await bob.page.locator('#status').textContent();
    throw new Error(`The milestone claim's second check never completed. Status bar: ${statusBar || '(empty)'}`);
  }

  let milestoneSettled = false;
  for (let attempt = 0; !milestoneSettled && attempt < 15; attempt++) {
    await completeFlow(alice.page, 'settle', { textValue: 'accepting the proven milestones' });
    milestoneSettled = await alice.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!milestoneSettled) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The milestone claim's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (milestone arc)');

  // The FILER's chip: 'C_7 Driving — 1', EXACT (element-scoped — the
  // established standard), credited ONCE by the two checks.
  await nav(alice.page, '/account');
  const driveChip = alice.page.locator('#dim-tallies .tally:has-text("C_7")');
  let driveTallySeen = false;
  for (let attempt = 0; !driveTallySeen && attempt < 15; attempt++) {
    driveTallySeen = (await driveChip.count()) > 0;
    if (!driveTallySeen) await alice.page.waitForTimeout(1000);
  }
  if (!driveTallySeen) throw new Error(`alice's C_7 tally missing from #dim-tallies after the milestone arc`);
  const driveTally = (await driveChip.textContent()).trim();
  console.log('MILESTONE TALLY:', driveTally);
  if (driveTally !== 'C_7 Driving — 1') {
    throw new Error(`alice's C_7 tally should read 'C_7 Driving — 1' (two gates, credited once at the last), got '${driveTally}'`);
  }

  // bob's +4 total for the two checks, pinned as a balance DELTA on his
  // account page (the per-check credit fires at each gate; the settle and
  // the claim's tally move nothing of his).
  await nav(bob.page, '/account');
  await bob.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const bobResAfter = Number(((await bob.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (bobResAfter - bobResBefore !== 4) {
    throw new Error(`bob's balance should have gained exactly +4 $RES for the two milestone checks (before ${bobResBefore}, after ${bobResAfter})`);
  }
  console.log('MILESTONE CREDIT: bob +4 $RES for the two checks');


  // --- C_9 discovery claims (slice #6h) ---
  // The milestone machinery plus the OPTIONAL ADOPTION TIE. The direct
  // proposal above ('Multi-choice direct') is long expired by now, so
  // alice's Execute op reaches the machine regardless of majority and stamps
  // its executed state — the card's pill flipping to 'Executed' is the
  // machine's adoption truth rendered (and the un-executed cards keep
  // 'Open', the proposalExecuted reads staying false). Then alice files a
  // C_9 tying it: the wizard's adopt pick offers EXACTLY her executed
  // proposals (the tie screen — the un-executed quadratic is NEVER offered,
  // the same truth the submit gate machine-reads), the reviewer is frank
  // (a member whose pair with alice the earlier arcs never consumed —
  // eve's pair went to the teaching claim, gina's and harry's to the
  // corroborated exposure; frank has only ever checked bob's and iris's
  // work), and the SAME named verifier carries BOTH
  // milestone gates (the carve). The final gate credits once: alice's C_9
  // chip is exact AND her balance gains EXACTLY the +5 $RES adoption bonus
  // (the classification dim pays no bounty — the bonus is the tie's), while
  // frank's two checks pay the standing +4.
  console.log('Discovery: alice executes the direct proposal, then ties it into a C_9 claim');
  await nav(alice.page, '/proposals');
  const directCard = alice.page.locator(`.proposal-card:has(.proposal-card__id:text-is("${directId}"))`).first();
  let executedPillSeen = false;
  for (let attempt = 0; !executedPillSeen && attempt < 15; attempt++) {
    await directCard.locator('button.execute').click({ force: true });
    executedPillSeen = await directCard
      .locator('.pill:text-is("Executed")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!executedPillSeen) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The executed proposal's pill never flipped to 'Executed'. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('PROPOSAL EXECUTED: the direct proposal’s card shows the Executed pill');

  await nav(alice.page, '/account');
  await alice.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const aliceResBefore = Number(((await alice.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (Number.isNaN(aliceResBefore)) {
    throw new Error(`alice's pre-discovery $RES balance never rendered a parsable number`);
  }
  await nav(frank.page, '/account');
  await frank.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const frankResBefore = Number(((await frank.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (Number.isNaN(frankResBefore)) {
    throw new Error(`frank's pre-discovery $RES balance never rendered a parsable number`);
  }

  const discoverySummary = 'Discovery e2e demo ' + Math.floor(Math.random() * 10000);
  await nav(alice.page, '/contribute');
  await alice.page.click('#new-contribution-btn');
  const discoveryFlow = alice.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await discoveryFlow.waitFor({ state: 'visible', timeout: 10000 });
  await discoveryFlow.locator('.wizard-option[value="9"]').check();
  await discoveryFlow.locator('.wizard-next').click();
  // The adopt pick (count 1 — alice's executed proposals): the executed
  // direct proposal is offered; the UN-executed quadratic is never here
  // (the mirror's executed screen, the same truth the submit gate reads).
  const tieDirect = discoveryFlow.locator(`.wizard-member--adopt[value="${directId}"]`);
  let tieOffered = false;
  for (let attempt = 0; !tieOffered && attempt < 10; attempt++) {
    tieOffered = (await tieDirect.count()) > 0;
    if (!tieOffered) await alice.page.waitForTimeout(1000);
  }
  if (!tieOffered) {
    throw new Error(`The adopt pick never offered alice's executed proposal (${directId})`);
  }
  const tieOpenOffered = await discoveryFlow.locator(`.wizard-member--adopt[value="${qId}"]`).count();
  if (tieOpenOffered !== 0) {
    throw new Error(`The adopt pick offered the UN-executed proposal ${qId} — the executed screen never landed`);
  }
  await tieDirect.check();
  await discoveryFlow.locator('.wizard-next').click();
  await discoveryFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await discoveryFlow.locator(`.wizard-member--verifiers[value="${frankName}"]`).check();
  await discoveryFlow.locator('.wizard-next').click();
  await discoveryFlow.locator('textarea').fill(discoverySummary);
  await discoveryFlow.locator('.wizard-next').click();
  await discoveryFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/discovery');
  await discoveryFlow.locator('.wizard-next').click();
  // The review carries the tie mapped to its title from the mirror.
  await discoveryFlow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const discoveryReview = (await discoveryFlow.locator('#wizard-review').textContent()) ?? '';
  if (!discoveryReview.includes('Type: 9')) {
    throw new Error(`Discovery claim review missing the C_9 type line: ${discoveryReview}`);
  }
  if (!discoveryReview.includes(`Adopted decision: "Multi-choice direct" (${directId})`)) {
    throw new Error(`Discovery claim review missing the adopted-decision line (title + the tie id): ${discoveryReview}`);
  }
  await discoveryFlow.locator('.wizard-submit').click();
  await alice.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  console.log('Submitted discovery claim:', alice.page.url().split('/contribute/')[1]);
  const discoverySettleFlow = alice.page.locator('.wizard-flow[data-flow-id="settle"]');

  // frank's M1 check: the pass advances the rail to the M2 phase — its own
  // (0/1) chip on the 'Milestone 2' phase, the verify flow still mounted.
  // Sample first, drive only when it has not advanced (the same-flow mechanic
  // the C_7 arc established).
  let discoveryM1 = false;
  for (let attempt = 0; !discoveryM1 && attempt < 15; attempt++) {
    discoveryM1 = await frank.page
      .locator('.lc-phase:has-text("Milestone 2") .lc-phase__progress:text-is("0/1")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!discoveryM1) {
      try {
        await runContributionFlow(frank, discoverySummary, 'verify', { choiceValue: 'yes', textValue: 'the discovery checks out' });
      } catch (err) {
        // A transient locator race inside one attempt must not escape the
        // retry loop (the completeFlow mechanic) — the rail sample below
        // re-drives the check.
        await frank.page.waitForTimeout(1000);
      }
    }
  }
  if (!discoveryM1) {
    const statusBar = await frank.page.locator('#status').textContent();
    throw new Error(`The discovery rail never advanced to the M2 phase after the first check. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('DISCOVERY RAIL: advanced to the M2 phase after frank\'s first check');

  // No credit yet: alice's page still shows the second gate waiting on the
  // milestone text, not a name (the discovery claim's M2 rides 'verify-2').
  let discoveryM2Waiting = false;
  for (let attempt = 0; !discoveryM2Waiting && attempt < 15; attempt++) {
    await nav(alice.page, '/contribute');
    const row = alice.page.locator(`.contribution-row:has-text("${discoverySummary}")`).first();
    await row.waitFor({ state: 'visible', timeout: 10000 });
    await row.click();
    discoveryM2Waiting = await alice.page
      .locator('.lc-phase:has-text("Milestone 2") .lc-phase__wait:text-is("awaiting the second milestone check")')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!discoveryM2Waiting) {
    throw new Error(`alice's discovery page never showed the M2 phase waiting on the second check`);
  }
  console.log('DISCOVERY PHASE TEXT: awaiting the second milestone check');

  // frank's M2 check (the 'verify-2' step): the final gate — the tally and
  // the adoption bonus both fire here, once — and the settle flow mounts for
  // the filer.
  let discoveryM2 = false;
  for (let attempt = 0; !discoveryM2 && attempt < 15; attempt++) {
    try {
      await runContributionFlow(frank, discoverySummary, 'verify', { choiceValue: 'yes', textValue: 'the steering validation checks out' });
    } catch (err) {
      // The per-attempt race guard, as on the M1 loop.
      await frank.page.waitForTimeout(1000);
    }
    discoveryM2 = await discoverySettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!discoveryM2) {
    const statusBar = await frank.page.locator('#status').textContent();
    throw new Error(`The discovery claim's second check never completed. Status bar: ${statusBar || '(empty)'}`);
  }

  let discoverySettled = false;
  for (let attempt = 0; !discoverySettled && attempt < 15; attempt++) {
    await completeFlow(alice.page, 'settle', { textValue: 'accepting the discovered finding' });
    discoverySettled = await alice.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!discoverySettled) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The discovery claim's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (discovery arc)');

  // The FILER's chip: 'C_9 Discovering — 1', EXACT (element-scoped — the
  // established standard), credited once by the two gates.
  await nav(alice.page, '/account');
  const discoveryChip = alice.page.locator('#dim-tallies .tally:has-text("C_9")');
  let discoveryTallySeen = false;
  for (let attempt = 0; !discoveryTallySeen && attempt < 15; attempt++) {
    discoveryTallySeen = (await discoveryChip.count()) > 0;
    if (!discoveryTallySeen) await alice.page.waitForTimeout(1000);
  }
  if (!discoveryTallySeen) throw new Error(`alice's C_9 tally missing from #dim-tallies after the discovery arc`);
  const discoveryTally = (await discoveryChip.textContent()).trim();
  console.log('DISCOVERY TALLY:', discoveryTally);
  if (discoveryTally !== 'C_9 Discovering — 1') {
    throw new Error(`alice's C_9 tally should read 'C_9 Discovering — 1' (two gates, credited once at the last), got '${discoveryTally}'`);
  }

  // The ADOPTION BONUS: alice's balance delta is EXACTLY +5 $RES (the flat
  // tie bonus at the final gate; the settle and the tally move nothing of
  // hers), and frank carries exactly the two checks' +4 (the bonus is the
  // FILER's — the verifier never gains it).
  await nav(frank.page, '/account');
  await frank.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const frankResAfter = Number(((await frank.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (frankResAfter - frankResBefore !== 4) {
    throw new Error(`frank's balance should have gained exactly +4 $RES for the two checks (before ${frankResBefore}, after ${frankResAfter})`);
  }
  await nav(alice.page, '/account');
  await alice.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const aliceResAfter = Number(((await alice.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (aliceResAfter - aliceResBefore !== 5) {
    throw new Error(`alice's balance should have gained exactly +5 $RES for the adopted tie (before ${aliceResBefore}, after ${aliceResAfter})`);
  }
  console.log('DISCOVERY BONUS: alice +5 $RES for the adopted tie');


  // --- C_16 crisis chain (slice #6j) ---
  // The TWO-SHAPE claim: a DETECTION (reported, never paid — sized by its
  // reviewer at the verify turn's added severity step) and a RESPONSE tied to
  // a VERIFIED-SIZED crisis (credited to the FILER, scaled by the crisis's
  // machine-stamped severity). Fresh pairs per arc (the established
  // reciprocity convention): june detects, karl verifies her detection,
  // lena responds tying june's crisis, milo verifies the response (the
  // response's verifier makes NO severity choice — the credit reads the
  // crisis's register, never the response's own review). june's $RES car
  // stays EXACTLY 0 through the whole chain (the detection pays nothing —
  // "spotting one earns nothing", T-E's browser seat).
  console.log('Crisis chain: june reports, karl sizes at 4, lena stabilizes, milo verifies');
  const juneName = 'june_e2e_' + Math.floor(Math.random() * 10000);
  const karlName = 'karl_e2e_' + Math.floor(Math.random() * 10000);
  const lenaName = 'lena_e2e_' + Math.floor(Math.random() * 10000);
  const miloName = 'milo_e2e_' + Math.floor(Math.random() * 10000);
  june = await runUser(juneName);
  console.log('Tenth page registered:', juneName);
  karl = await runUser(karlName);
  console.log('Eleventh page registered:', karlName);
  lena = await runUser(lenaName);
  console.log('Twelfth page registered:', lenaName);
  milo = await runUser(miloName);
  console.log('Thirteenth page registered:', miloName);

  // june's $RES seat: fresh member, EXACTLY 0 — the chain's detection pays
  // its filer NOTHING (every credit below is tally-only).
  const juneDetectionRes = async () => {
    await nav(june.page, '/account');
    await june.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
    const v = Number(((await june.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
    if (Number.isNaN(v)) throw new Error(`june's $RES balance never rendered a parsable number`);
    return v;
  };
  if (await juneDetectionRes() !== 0) {
    throw new Error(`june's pre-arc $RES balance should be EXACTLY 0 for a fresh member`);
  }

  // THE DETECTION (the wizard drives the dynamic 0|1 crisis pick): NO sized
  // crisis exists yet, so the pick renders EMPTY ("Nothing eligible") and its
  // count is EXACTLY 0 — the DETECTION path passes Next straight through.
  const detectSummary = 'Crisis report e2e demo ' + Math.floor(Math.random() * 10000);
  await nav(june.page, '/contribute');
  await june.page.click('#new-contribution-btn');
  const detectFlow = june.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await detectFlow.waitFor({ state: 'visible', timeout: 10000 });
  // The DERIVED picker carries C_16 (implemented ∧ schema-wired ∧ pickable).
  await detectFlow.locator('.wizard-option[value="16"]').check();
  await detectFlow.locator('.wizard-next').click();
  const emptyCrisisPick = detectFlow.locator('.wizard-member--crisis');
  let crisisPickEmpty = false;
  for (let attempt = 0; !crisisPickEmpty && attempt < 10; attempt++) {
    crisisPickEmpty = (await emptyCrisisPick.count()) === 0
      && (await detectFlow.locator('p.muted:has-text("Nothing eligible to pick right now.")').count()) > 0;
    if (!crisisPickEmpty) await june.page.waitForTimeout(1000);
  }
  if (!crisisPickEmpty) {
    throw new Error(`The C_16 wizard's crisis pick should render EMPTY (the machine has no sized crisis) on june's detection`);
  }
  await detectFlow.locator('.wizard-next').click();
  await detectFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await detectFlow.locator(`.wizard-member--verifiers[value="${karlName}"]`).check();
  await detectFlow.locator('.wizard-next').click();
  await detectFlow.locator('textarea').fill(detectSummary);
  await detectFlow.locator('.wizard-next').click();
  await detectFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/crisis-report');
  await detectFlow.locator('.wizard-next').click();
  await detectFlow.locator('.wizard-submit').click();
  await june.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  const crisisId = june.page.url().split('/contribute/')[1];
  console.log('Submitted the crisis detection:', crisisId);

  // THE REGISTER SCREEN'S IN-FLIGHT NEGATIVE (the machine severity register
  // is still 0 — the detection is unverified): lena's C_16 wizard at this
  // exact window offers NO crisis at all (the same empty state june walked)
  // — an unsized crisis is never offerable, the register screen's browser
  // leg. (The machine gate's negative legs stay jest's T-C.)
  await nav(lena.page, '/contribute');
  await lena.page.click('#new-contribution-btn');
  const lenaProbeFlow = lena.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await lenaProbeFlow.waitFor({ state: 'visible', timeout: 10000 });
  await lenaProbeFlow.locator('.wizard-option[value="16"]').check();
  await lenaProbeFlow.locator('.wizard-next').click();
  let probeEmpty = false;
  for (let attempt = 0; !probeEmpty && attempt < 10; attempt++) {
    probeEmpty = (await lenaProbeFlow.locator('.wizard-member--crisis').count()) === 0;
    if (!probeEmpty) await lena.page.waitForTimeout(1000);
  }
  if (!probeEmpty) {
    throw new Error(`lena's probe C_16 wizard offered a crisis while none was sized yet — the severity register screen never landed`);
  }
  await lenaProbeFlow.locator('.wizard-flow__cancel').click();
  console.log('CRISIS SCREEN NEGATIVE: the unsized register offers nothing (the probe walked away)');

  // karl's verify turn: the rail carries the added sizing step (the rail is
  // the EXACT element-level render — the decision flow alone reads no
  // 'How severe?' dot), and the drive ticks the severity radio class (the
  // step id keys it — the decision radios are a different class entirely).
  await openContribution(karl, detectSummary);
  const karlVerifyFlow = karl.page.locator('.wizard-flow[data-flow-id="verify"]');
  let severityDotSeen = false;
  for (let attempt = 0; !severityDotSeen && attempt < 15; attempt++) {
    if ((await karlVerifyFlow.locator('.wizard-flow__dot:text-is("How severe?")').count()) === 0) {
      await openContribution(karl, detectSummary);
      if ((await karlVerifyFlow.locator('.wizard-flow__dot:text-is("How severe?")').count()) === 0) await karl.page.waitForTimeout(1000);
      continue;
    }
    severityDotSeen = true;
  }
  if (!severityDotSeen) {
    throw new Error(`karl's verify flow rail never carried the 'How severe?' sizing step`);
  }
  const detectSettleFlow = june.page.locator('.wizard-flow[data-flow-id="settle"]');
  let crisisChecked = false;
  for (let attempt = 0; !crisisChecked && attempt < 15; attempt++) {
    await runContributionFlow(karl, detectSummary, 'verify', { choiceValue: 'yes', textValue: 'the crisis is live and reported', severity: '4' });
    crisisChecked = await detectSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!crisisChecked) {
    const statusBar = await karl.page.locator('#status').textContent();
    throw new Error(`The crisis detection's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CRISIS SIZED: karl upheld at severity 4');

  // The detection settles like every schema (june stays on the lifecycle page).
  let crisisSettled = false;
  for (let attempt = 0; !crisisSettled && attempt < 15; attempt++) {
    await completeFlow(june.page, 'settle', { textValue: 'accepting the verified crisis' });
    crisisSettled = await june.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!crisisSettled) {
    const statusBar = await june.page.locator('#status').textContent();
    throw new Error(`The crisis detection's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (crisis detection)');

  // THE RESPONSE: lena's wizard now offers EXACTLY the one sized crisis (the
  // register read surfacing — the raw id, the established LOW-cosmetic
  // pattern), the review line maps it through the mirror, and the response
  // ties it.
  await nav(lena.page, '/contribute');
  await lena.page.click('#new-contribution-btn');
  const respondFlow = lena.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await respondFlow.waitFor({ state: 'visible', timeout: 10000 });
  await respondFlow.locator('.wizard-option[value="16"]').check();
  await respondFlow.locator('.wizard-next').click();
  const crisisOption = respondFlow.locator(`.wizard-member--crisis[value="${crisisId}"]`);
  let crisisOffered = false;
  for (let attempt = 0; !crisisOffered && attempt < 10; attempt++) {
    crisisOffered = (await crisisOption.count()) > 0;
    if (!crisisOffered) await lena.page.waitForTimeout(1000);
  }
  if (!crisisOffered) {
    throw new Error(`The response wizard never offered the sized crisis (${crisisId}) — the severity register's read never surfaced`);
  }
  const offeredCrisisCount = (await respondFlow.locator('.wizard-member--crisis').count());
  if (offeredCrisisCount !== 1) {
    throw new Error(`The crisis pick should offer EXACTLY the one sized crisis (got ${offeredCrisisCount})`);
  }
  await crisisOption.check();
  await respondFlow.locator('.wizard-next').click();
  await respondFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await respondFlow.locator(`.wizard-member--verifiers[value="${miloName}"]`).check();
  await respondFlow.locator('.wizard-next').click();
  const respondSummary = 'Crisis stabilization e2e demo ' + Math.floor(Math.random() * 10000);
  await respondFlow.locator('textarea').fill(respondSummary);
  await respondFlow.locator('.wizard-next').click();
  await respondFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/crisis-response');
  await respondFlow.locator('.wizard-next').click();
  await respondFlow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const respondReview = (await respondFlow.locator('#wizard-review').textContent()) ?? '';
  if (!respondReview.includes(`Stabilized crisis: "${detectSummary}"`)) {
    throw new Error(`Response review missing the stabilized-crisis line: ${respondReview}`);
  }
  await respondFlow.locator('.wizard-submit').click();
  await lena.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  console.log('Submitted the crisis response:', lena.page.url().split('/contribute/')[1]);

  // milo's verify turn: NO sizing step (the response's reviewer never
  // re-sizes — the credit reads the crisis's register). The rail's NEGATIVE
  // render is the pin: no 'How severe?' dot on his verify flow at all.
  await openContribution(milo, respondSummary);
  const miloVerifyFlow = milo.page.locator('.wizard-flow[data-flow-id="verify"]');
  for (let attempt = 0; attempt < 15; attempt++) {
    if ((await miloVerifyFlow.count()) === 0) {
      await openContribution(milo, respondSummary);
      continue;
    }
    break;
  }
  if ((await miloVerifyFlow.locator('.wizard-flow__dot:text-is("How severe?")').count()) !== 0) {
    throw new Error(`milo's verify flow (the RESPONSE) carries a sizing step — the response reviewer must never be asked for a severity`);
  }
  const respondSettleFlow = lena.page.locator('.wizard-flow[data-flow-id="settle"]');
  let responseChecked = false;
  for (let attempt = 0; !responseChecked && attempt < 15; attempt++) {
    await runContributionFlow(milo, respondSummary, 'verify', { choiceValue: 'yes', textValue: 'the stabilization rides the verified crisis' });
    responseChecked = await respondSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!responseChecked) {
    const statusBar = await milo.page.locator('#status').textContent();
    throw new Error(`The crisis response's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }

  let respondSettled = false;
  for (let attempt = 0; !respondSettled && attempt < 15; attempt++) {
    await completeFlow(lena.page, 'settle', { textValue: 'accepting the stabilization' });
    respondSettled = await lena.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!respondSettled) {
    const statusBar = await lena.page.locator('#status').textContent();
    throw new Error(`The crisis response's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (crisis response)');

  // THE FILER'S CHIP, 'C_16 Responding — 2' EXACT (element-scoped — the
  // established standard; the chip carries the dimension CLASS, per every
  // earlier pin): match 1 × the unset alpha default 1 × the crisis's
  // verified severity 4 × 0.5 = 2.0 — the sizing knob rendered.
  await nav(lena.page, '/account');
  const crisisChip = lena.page.locator('#dim-tallies .tally:has-text("C_16")');
  let crisisTallySeen = false;
  for (let attempt = 0; !crisisTallySeen && attempt < 15; attempt++) {
    crisisTallySeen = (await crisisChip.count()) > 0;
    if (!crisisTallySeen) await lena.page.waitForTimeout(1000);
  }
  if (!crisisTallySeen) throw new Error(`lena's C_16 tally missing from #dim-tallies after the response`);
  const crisisTally = (await crisisChip.textContent()).trim();
  console.log('CRISIS RESPONSE TALLY:', crisisTally);
  if (crisisTally !== 'C_16 Responding — 2') {
    throw new Error(`lena's C_16 tally should read 'C_16 Responding — 2' (match 1 x alpha 1 x severity 4 x 0.5), got '${crisisTally}'`);
  }

  // THE FILER-NO-CREDIT PIN (the detection's spec line, element-scoped):
  // june — who reported and settled the crisis — carries NO C_16 chip at all
  // ("spotting one earns nothing"); her C_0 entry credit (her first proven
  // work) rides beside it, and C_16 is the ABSENT state the panel shows.
  await nav(june.page, '/account');
  await june.page.locator('#dim-tallies').waitFor({ state: 'visible', timeout: 10000 });
  let detectChipCount = -1;
  for (let attempt = 0; attempt < 15; attempt++) {
    detectChipCount = (await june.page.locator('#dim-tallies .tally:has-text("C_16")').count());
    if (detectChipCount === 0) break;
    await june.page.waitForTimeout(1000);
  }
  if (detectChipCount !== 0) {
    throw new Error(`june (the crisis DETECTOR) carries a C_16 chip — the detection must pay the filer nothing`);
  }
  console.log('FILER-NO-CREDIT: the detector carries no C_16 chip');

  // THE $RES INVARIANT (T-E's browser seat): june still holds EXACTLY 0 (the
  // chain's two settled contributions moved no money to either filer); the
  // verifiers carry exactly the standing +2 each. lena's balance too (the
  // response credit is tally-only — no C_16 bounty, no bonus).
  if (await juneDetectionRes() !== 0) {
    throw new Error(`june's $RES moved across the crisis chain — the detection path must pay nothing and C_16 carries no bounty`);
  }
  await nav(lena.page, '/account');
  await lena.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const lenaRes = Number(((await lena.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (lenaRes !== 0) {
    throw new Error(`lena (the response filer) should hold EXACTLY 0 $RES (the credit is tally-only), got '${lenaRes}'`);
  }
  await nav(karl.page, '/account');
  await karl.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const karlRes = Number(((await karl.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (karlRes !== 2) {
    throw new Error(`karl (the sizing verifier) should hold EXACTLY +2 $RES for his check, got '${karlRes}'`);
  }
  console.log('CRISIS RES INVARIANT: the chain moved no $RES to the filers; the verifiers carry +2 each');



  // --- Custodian election flow ---
  // carol and dave registered (live pages) back in the contribution flows;
  // the candidates list is every member set — alphabetical, so alice is
  // still the first checkbox candidate on every page and wins both cycles
  // (2-0, no tie, no runoff).
  //
  // This section is the wire-drift regression proof (issue #37): finalize
  // makes the server broadcast a SERVER-signed sync_roles op, which under
  // the drift (vendored wire-v4 client wasm vs wire-v5 server ops) no page
  // could apply — 'Failed to apply update: Operation.deserialize failed' —
  // leaving every signer at their pre-grant key version (key_stale on their
  // next op). npm run copy-wasm re-synced the vendored binary (wire v5) and
  // server/test/crabs-wasm-format.test.ts guards the pair, so the asserts
  // below must hold: the grant applies (custodians badge), the custodian
  // controls render, and the post-election ops are accepted.

  // Start the election from alice's page — elections live on /elections.
  await nav(alice.page, '/elections');
  await alice.page.click('#start-election');
  await alice.page.waitForTimeout(1500);

  // Alice and bob each cast a ballot (checkboxes scoped to their election card).
  await alice.page.locator('.ballot-option').first().waitFor({ state: 'visible', timeout: 30000 });
  const checkboxes = await alice.page.$$('.ballot-option');
  await checkboxes[0].click(); // alice picks first candidate
  await alice.page.click('#election-area button.button--primary');
  await alice.page.waitForTimeout(1500);

  // bob's ballot: his page was still on /contribute — navigate once, first.
  await nav(bob.page, '/elections');
  await bob.page.locator('.ballot-option').first().waitFor({ state: 'visible', timeout: 30000 });
  const bobCheckboxes = await bob.page.$$('.ballot-option');
  await bobCheckboxes[0].click();
  await bob.page.click('#election-area button.button--primary');
  await bob.page.waitForTimeout(1500);

  // Wait for expiry (60s), then finalize.
  await alice.page.waitForTimeout(62000);
  await alice.page.click('.finalize-election');
  await alice.page.waitForTimeout(2000);

  // Finalize makes the server broadcast a SERVER-signed sync_roles op — the
  // call the wire-drift bug broke (failed deserialize → 'Failed to apply
  // update'). The demo clock re-renders the custodians list every second, so
  // alice's seat badge appearing proves the grant APPLIED on her client,
  // which is also what catches her key version up (without it her next op
  // dies key_stale on the server).
  // The custodians list (with the badges) lives on /custodians — navigate
  // once BEFORE the retry loop so the clock re-renders can't race the nav.
  await nav(alice.page, '/custodians');
  let syncRolesApplied = false;
  for (let attempt = 0; !syncRolesApplied && attempt < 15; attempt++) {
    syncRolesApplied = await alice.page
      .locator('#custodians .member-item__badge', { hasText: aliceName })
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  const postFinalizeStatus = (await alice.page.locator('#status').textContent()) || '';
  if (!syncRolesApplied) {
    throw new Error(`sync_roles grant never applied on the client after finalize (custodians list never showed alice). Status bar: ${postFinalizeStatus || '(empty)'}`);
  }
  if (postFinalizeStatus.includes('Failed to apply update') || postFinalizeStatus.includes('key_stale')) {
    throw new Error(`sync_roles apply surfaced an error after finalize. Status bar: ${postFinalizeStatus}`);
  }
  console.log('SYNC_ROLES APPLY: applied — alice in the custodians list, key version caught up');

  // Custodian controls render once the grant applied (alice is a winner with
  // the most picks). The set_token_config custodian op and its form were
  // deleted; since phase 2, votes are gated by the salient-derived balance
  // (not $RES), so skip straight to member removal — the removal is also
  // alice's first custodian-signed op after the grant, so a failed key
  // catch-up would surface here as 'Remove error: ...'. Single shot (no
  // retry): a re-click could target the next member's row after re-render.
  const removeBtn = alice.page.locator('.remove-member').first();
  let removedName = null;
  let controlsReady = false;
  for (let attempt = 0; !controlsReady && attempt < 10; attempt++) {
    controlsReady = (await removeBtn.count()) > 0;
    if (!controlsReady) await alice.page.waitForTimeout(1000);
  }
  if (!controlsReady) {
    throw new Error('Custodian controls (.remove-member) never rendered even though the sync_roles grant applied.');
  }
  await removeBtn.click({ force: true });
  await alice.page.waitForTimeout(1500);
  const removeStatus = (await alice.page.locator('#status').textContent()) || '';
  if (!removeStatus.includes('removed from the DAO.')) {
    throw new Error(`Custodian member removal never succeeded. Status bar: ${removeStatus || '(empty)'}`);
  }
  removedName = (removeStatus.match(/^(.+?) removed from the DAO\.$/) || [])[1] || null;
  console.log('CUSTODIAN REMOVAL ACCEPTED:', removedName);

  console.log('Custodian election smoke flow completed');

  // --- Phase-2 round extension: salient quadratic on the published round ---
  // Round 2 is open after the spine. alice publishes her C_1 contribution's
  // harm-adjusted tally (0.5: match 1 × reduced factor 0.5; alpha defaults
  // to 1) into the proposal's salient mask, so her vote balance is
  // base 3 + 0.5x1 = 3.5: the first vote (cumulative 1) counts and the
  // second (cumulative 1+4=5 > 3.5) is rejected.
  //
  // This creation is the post-election acceptance proof (issue #37): under
  // the wasm wire-drift it died key_stale — sync_roles never applied, so
  // alice kept signing at her pre-grant key version. submitOp resolves only
  // on the server's op_accepted, so the rendered card plus the tallies below
  // prove the fix (apply + catch-up) end-to-end.
  let sId = null;
  // Proposals live on /proposals — alice's page just came from /custodians.
  await nav(alice.page, '/proposals');
  sId = await createProposal(alice.page, 'Salient quadratic round 2', 'quadratic', 'One, Two, Three', ['1']);
  console.log('Created C_1-salient quadratic proposal on round 2', sId);

  if (sId) {
    let salientFirstLanded = false;
    for (let attempt = 0; !salientFirstLanded && attempt < 15; attempt++) {
      await voteOption(alice.page, sId, 'One');
      const tallies = await getOptionTallies(alice.page, sId);
      salientFirstLanded = tallies[0] === '1';
    }
    let salientVoteRejected = false;
    for (let attempt = 0; !salientVoteRejected && attempt < 15; attempt++) {
      await voteOption(alice.page, sId, 'One');
      salientVoteRejected = (await alice.page.locator('#status').textContent()).includes('Vote error');
    }
    const sTallies = await getOptionTallies(alice.page, sId);
    console.log('SALIENT QUADRATIC TALLIES:', sTallies);
    if (!salientFirstLanded) {
      throw new Error(`First salient quadratic vote never landed; tallies ${JSON.stringify(sTallies)}`);
    }
    if (!salientVoteRejected) {
      throw new Error(`Second salient quadratic vote (cumulative 1+4=5 > balance 3.5) was not rejected. Tallies: ${JSON.stringify(sTallies)}`);
    }
    if (JSON.stringify(sTallies) !== JSON.stringify(['1', '0', '0'])) {
      throw new Error(`Expected ['1','0','0'] on salient quadratic proposal, got ${JSON.stringify(sTallies)}`);
    }
  }

  // Round panel advanced with the spine and the published RCT badge shows —
  // carrying the harm-adjusted aggregate: alice's lone published entry is the
  // reduced C_1, so the mirrored factor lands in the badge (0.5, not 1).
  // The round label is /round-only, the RCT badge is /custodians-only.
  await nav(alice.page, '/round');
  const roundLabel = await alice.page.locator('.round-label').textContent();
  console.log('ROUND PANEL:', roundLabel);
  if (!roundLabel.startsWith('Round 2')) {
    throw new Error(`Expected round panel to show 'Round 2 ...', got '${roundLabel}'`);
  }
  await nav(alice.page, '/custodians');
  const rctBadge = await alice.page.locator(`[data-member-rct="${aliceName}"]`).textContent();
  console.log('ALICE RCT BADGE:', rctBadge);
  if (rctBadge.trim() !== '0.5 RCT') {
    throw new Error(`Expected alice's harm-adjusted RCT badge to read '0.5 RCT', got '${rctBadge.trim()}'`);
  }

  // --- Second election cycle (compact repeat, issue #37) ---
  // One grant is easy; the drift bug compounded across cycles, so repeat
  // the loop: start → ballots → expiry → finalize → sync_roles apply → and
  // prove the catch-up again with an accepted post-cycle op. Whoever the
  // removal took out cannot cast ballots (cast_ballot needs
  // member/custodian), so that page is skipped.
  console.log('Second election cycle: start → ballot → expiry → finalize');
  const secondCycleVoters = [bob, carol, dave]
    .map((user, i) => ({ user, name: [bobName, carolName, daveName][i] }))
    .filter((v) => v.name !== removedName);
  if (!secondCycleVoters.length) {
    throw new Error('No second-cycle voter left: the removal took the only other member with a live page');
  }
  const secondVoter = secondCycleVoters[0];

  // Ballot submit with retry: the demo clock re-renders the election cards
  // every second — it detaches Playwright element handles mid-action and can
  // swallow a click in flight — so click from inside the page (check the
  // first candidate, press the open card's ballot submit) and retry until
  // the card marks the ballot as cast ('you voted' in the countdown line).
  // Cycle 1's card is finalized (no ballot form), so the ballot widgets on
  // these pages belong to this second election only.
  const castRepeatBallot = async (user, label) => {
    await user.page.locator('.ballot-option').first().waitFor({ state: 'visible', timeout: 30000 });
    let cast = false;
    for (let attempt = 0; !cast && attempt < 10; attempt++) {
      await user.page.evaluate(() => {
        const first = [...document.querySelectorAll('.ballot-option')][0];
        if (first) first.click();
        const submit = [...document.querySelectorAll('#election-area button')]
          .find((b) => b.textContent.includes('Submit ballot'));
        if (submit) submit.click();
      });
      cast = await user.page
        .locator('.proposal-card__type:has-text("you voted")')
        .first()
        .waitFor({ state: 'visible', timeout: 3000 })
        .then(() => true, () => false);
    }
    if (!cast) {
      const st = await user.page.locator('#status').textContent();
      throw new Error(`Second-cycle ballot never registered on ${label}'s page. Status bar: ${st || '(empty)'}`);
    }
  };

  await nav(alice.page, '/elections');
  await alice.page.click('#start-election');
  await alice.page.waitForTimeout(1500);
  await castRepeatBallot(alice, 'alice');
  await nav(secondVoter.user.page, '/elections');
  await castRepeatBallot(secondVoter.user, secondVoter.name);

  await alice.page.waitForTimeout(62000);
  await alice.page.click('.finalize-election');
  await alice.page.waitForTimeout(2000);
  const repeatFinalizeStatus = (await alice.page.locator('#status').textContent()) || '';
  if (!repeatFinalizeStatus.includes('Election finalized.')) {
    throw new Error(`Second finalize never reported success (a failed sync_roles apply would overwrite the status). Status bar: ${repeatFinalizeStatus || '(empty)'}`);
  }

  // The strongest repeat-cycle assert: alice's first client-signed op after
  // the SECOND key-version bump must be accepted by the server (submitOp
  // resolves only on op_accepted) and rendered back.
  // Post-cycle proposal: alice's page just came from /elections.
  await nav(alice.page, '/proposals');
  const c2Id = await createProposal(alice.page, 'Second-cycle direct', 'direct', 'Yes, No');
  console.log('Post-second-cycle op accepted:', c2Id);
  const c2Status = (await alice.page.locator('#status').textContent()) || '';
  if (c2Status.includes('Rejected:') || c2Status.includes('key_stale') || c2Status.includes('Failed to apply update')) {
    throw new Error(`Post-second-cycle op failed. Status bar: ${c2Status}`);
  }
  console.log('SECOND ELECTION CYCLE: sync_roles applied and the post-cycle op accepted');

  // --- The nurture arc (slice #6l, C_3 Empress) ---
  // After an existing settled pair (the whole session's lifecycle arcs) a
  // MENTOR declares nurture; the mentee's NEXT accepted settle pays the
  // mentor's capped 25% share of the mentee's credited tally:
  //   1. alice declares mentoring for iris (the /custodians Mentoring panel,
  //      the Orientation panel's twin) + the feed row ("nurtures ... growth").
  //   2. iris's fresh Recording claim settles accepted → alice's C_3 chip
  //      EXACT: 25% of iris's live C_2 chip (match 1 × alpha 1 → base 1 →
  //      the chip reads the live-computed 0.25).
  //   3. iris's SECOND settle in the SAME round → the chip HOLDS (the pair's
  //      once-per-round register caps the share; the settle still succeeds).
  //   4. alice closes round 2 through the spine → iris's round-3 settle
  //      re-shares against the then-live tally (the chip grows by 25% of the
  //      re-read base).
  const chipText = async (page, code) => {
    const chip = page.locator(`#dim-tallies .tally:has-text("${code}")`);
    for (let attempt = 0; attempt < 15; attempt++) {
      if ((await chip.count()) > 0) return (await chip.textContent()).trim();
      await page.waitForTimeout(1000);
    }
    return null;
  };
  const chipValue = (text) => text === null ? 0 : Number((text.split('—')[1] ?? '').trim());

  console.log('NURTURE ARC: alice opens the Mentoring panel for', irisName);
  await nav(alice.page, '/custodians');
  const mentoringFlowLoc = alice.page.locator('.wizard-flow[data-flow-id="mentoring"]');
  await mentoringFlowLoc.waitFor({ state: 'visible', timeout: 10000 });
  const irisMentee = mentoringFlowLoc.locator(`.wizard-member[value="${irisName}"]`);
  let irisMenteeOffered = false;
  for (let attempt = 0; !irisMenteeOffered && attempt < 10; attempt++) {
    irisMenteeOffered = (await irisMentee.count()) > 0;
    if (!irisMenteeOffered) await alice.page.waitForTimeout(1000);
  }
  if (!irisMenteeOffered) {
    throw new Error('The mentoring panel never offered iris (already mentored, or the eligibility read never caught up)');
  }
  let mentored = false;
  for (let attempt = 0; !mentored && attempt < 10; attempt++) {
    mentored = await completeFlow(alice.page, 'mentoring', { tickMember: irisName });
    if (!mentored) await alice.page.waitForTimeout(1000);
  }
  if (!mentored) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The mentoring declaration never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('MENTORING DECLARED:', aliceName, '→', irisName);

  // The nurture feed row: 'X nurtures Y's growth'.
  let nurtureRowSeen = false;
  for (let attempt = 0; !nurtureRowSeen && attempt < 15; attempt++) {
    await nav(alice.page, '/');
    nurtureRowSeen = (await alice.page.locator(`.event-row:has-text("nurtures ${irisName}'s growth")`).count()) > 0;
    if (!nurtureRowSeen) await alice.page.waitForTimeout(1000);
  }
  if (!nurtureRowSeen) throw new Error('The feed never showed the mentoring declaration row');
  console.log('FEED ROW: nurtures', irisName);

  // (2) iris's first nurtured record: a fresh Recording claim (C_2's
  // single-verify v2 walk), june named as the cycle's verifier. Full arc
  // driven by the standing helper (targeted submit → verify → settle).
  const nurtureSummary1 = 'Nurture e2e demo I ' + Math.floor(Math.random() * 10000);
  await runWizardCycle(iris, june, '2', nurtureSummary1, 'the nurtured record checks out', 'accepting the nurtured record');
  // The chips live on /account — the standing reads there (the declare left
  // alice on /custodians, the settle wizard left iris on the lifecycle page).
  await nav(alice.page, '/account');
  await nav(iris.page, '/account');
  const aliceC3AfterFirst = await chipText(alice.page, 'C_3');
  const irisC2AfterFirst = await chipText(iris.page, 'C_2');
  console.log('NURTURE TALLIES: alice', aliceC3AfterFirst, '| iris', irisC2AfterFirst);
  const expectedFirst = `C_3 Nurturing — ${0.25 * chipValue(irisC2AfterFirst)}`;
  if (aliceC3AfterFirst === null || aliceC3AfterFirst !== expectedFirst) {
    throw new Error(`alice's C_3 chip should read '${expectedFirst}' (25% of iris's live C_2 ${irisC2AfterFirst}), got '${aliceC3AfterFirst}'`);
  }

  // (3) the SAME round's second record: karl verifies, iris settles — the
  // settle succeeds (the pill flips) but the pair's once-per-round register
  // keeps the chip standing.
  const nurtureSummary2 = 'Nurture e2e demo II ' + Math.floor(Math.random() * 10000);
  await runWizardCycle(iris, karl, '2', nurtureSummary2, 'the second nurtured record checks out too', 'accepting the second nurtured record');
  await nav(alice.page, '/account');
  await nav(iris.page, '/account');
  const aliceC3AfterSecond = await chipText(alice.page, 'C_3');
  const irisC2AfterSecond = await chipText(iris.page, 'C_2');
  console.log('NURTURE CAP: alice', aliceC3AfterSecond, '| iris', irisC2AfterSecond);
  if (aliceC3AfterSecond === null || aliceC3AfterSecond !== aliceC3AfterFirst) {
    throw new Error(`alice's C_3 chip should hold '${aliceC3AfterFirst}' after the same-round second settle (the pair once-gate), got '${aliceC3AfterSecond}'`);
  }

  // (4) the NEXT round: alice closes round 2 through the spine; iris's
  // round-3 record (lena verifies) re-shares — the chip grows by 25% of the
  // then-live base (the re-share is exact, computed from the live chips).
  console.log('Closing round 2 through the spine for the nurture re-share');
  await runRoundSpineStep(alice, 'audit', 'phase-6l e2e audit note: fair against v1', 'fair', 'Audited');
  await runRoundSpineStep(alice, 'reckon', 'phase-6l e2e reckon note: records settled', null, 'Reckoned');
  await runRoundSpineStep(alice, 'publish', null, null, 'Open');
  const nurtureSummary3 = 'Nurture e2e demo III ' + Math.floor(Math.random() * 10000);
  await runWizardCycle(iris, lena, '2', nurtureSummary3, 'the round-three nurtured record checks out', 'accepting the round-three nurtured record');
  await nav(alice.page, '/account');
  await nav(iris.page, '/account');
  const aliceC3BeforeThird = chipValue(aliceC3AfterSecond);
  const irisC2AfterThird = await chipText(iris.page, 'C_2');
  const aliceC3AfterThird = await chipText(alice.page, 'C_3');
  console.log('NURTURE RE-SHARE: alice', aliceC3AfterThird, '| iris', irisC2AfterThird);
  const expectedThird = `C_3 Nurturing — ${(aliceC3BeforeThird + 0.25 * chipValue(irisC2AfterThird))}`;
  if (aliceC3AfterThird === null || aliceC3AfterThird !== expectedThird) {
    throw new Error(`alice's C_3 chip should read '${expectedThird}' after the round-3 re-share (25% of iris's live C_2 ${irisC2AfterThird}), got '${aliceC3AfterThird}'`);
  }
  console.log('NURTURE ARC: declared, capped, cycle-gated');


  // --- C_12 reframe arc (slice #6m) ---
  // The DECISION-DELTA claim: the tied proposal's leading option must FLIP
  // after the snapshot. Fresh pairs per the standing convention: nora (the
  // reframe FILER), omar (her SINGLE named verifier — the claim rides one
  // plain gate), quinn (the second of the two votes that flip the leader).
  // Choreography: nora creates the direct proposal and votes 'Water' (the
  // leader exists at the snapshot); her C_12 wizard offers EXACTLY the live
  // proposals (the reframe pick, the id as the value, the review mapping the
  // title); the claim files BEFORE the flip (the snapshot's truth is the
  // point); omar + quinn then vote 'Fire' → the leader moves; omar's single
  // check completes the claim (the gate passes: the recomputed leader
  // differs from the snapshot's); nora's C_12 chip EXACT and her $RES EXACTLY
  // 0 (the classification dim pays tallies only — her C_0 first-proven
  // credit rides tally-only beside it), omar +2 for the check.
  console.log('Reframe: nora files the C_12 pre-flip; omar + quinn move the leader');
  const noraName = 'nora_e2e_' + Math.floor(Math.random() * 10000);
  const omarName = 'omar_e2e_' + Math.floor(Math.random() * 10000);
  const quinnName = 'quinn_e2e_' + Math.floor(Math.random() * 10000);
  nora = await runUser(noraName);
  console.log('Fourteenth page registered:', noraName);
  omar = await runUser(omarName);
  console.log('Fifteenth page registered:', omarName);
  quinn = await runUser(quinnName);
  console.log('Sixteenth page registered:', quinnName);

  // nora's $RES seat: fresh member, EXACTLY 0 (the arc's tally-only pin).
  await nav(nora.page, '/account');
  await nora.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const noraResBefore = Number(((await nora.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (noraResBefore !== 0) {
    throw new Error(`nora's pre-arc $RES balance should be EXACTLY 0 for a fresh member, got '${noraResBefore}'`);
  }

  // THE DECISION: a direct proposal with two options. nora votes 'Water' —
  // the leader EXISTS at the snapshot (the unset→set edge stays out of this
  // arc; jest's V-12-E pins that edge).
  await nav(nora.page, '/proposals');
  const reframeId = await createProposal(nora.page, 'Water or Fire', 'direct', 'Water, Fire');
  console.log('Created the reframe target proposal', reframeId);
  let waterLanded = false;
  for (let attempt = 0; !waterLanded && attempt < 15; attempt++) {
    await voteOption(nora.page, reframeId, 'Water');
    const tallies = await getOptionTallies(nora.page, reframeId);
    waterLanded = tallies[0] === '1';
  }
  if (!waterLanded) {
    throw new Error(`nora's snapshot-era Water vote never landed`);
  }

  // THE CLAIM: the wizard's reframe pick drives like the other tie steps —
  // the DERIVED picker carries C_12 (implemented ∧ schema-wired ∧ pickable),
  // the single-select choice offers EXACTLY the live proposals with the id
  // as the value, and the review line maps the tie to its title.
  const reframeSummary = 'Reframe e2e demo ' + Math.floor(Math.random() * 10000);
  await nav(nora.page, '/contribute');
  await nora.page.click('#new-contribution-btn');
  const reframeFlow = nora.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await reframeFlow.waitFor({ state: 'visible', timeout: 10000 });
  await reframeFlow.locator('.wizard-option[value="12"]').check();
  await reframeFlow.locator('.wizard-next').click();
  const reframeTarget = reframeFlow.locator(`.wizard-option--reframe[value="${reframeId}"]`);
  let reframeTargetOffered = false;
  for (let attempt = 0; !reframeTargetOffered && attempt < 10; attempt++) {
    reframeTargetOffered = (await reframeTarget.count()) > 0;
    if (!reframeTargetOffered) await nora.page.waitForTimeout(1000);
  }
  if (!reframeTargetOffered) {
    throw new Error(`The reframe pick never offered the live proposal (${reframeId})`);
  }
  await reframeTarget.check();
  await reframeFlow.locator('.wizard-next').click();
  await reframeFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await reframeFlow.locator(`.wizard-member--verifiers[value="${omarName}"]`).check();
  await reframeFlow.locator('.wizard-next').click();
  await reframeFlow.locator('textarea').fill(reframeSummary);
  await reframeFlow.locator('.wizard-next').click();
  await reframeFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/reframe');
  await reframeFlow.locator('.wizard-next').click();
  await reframeFlow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const reframeReview = (await reframeFlow.locator('#wizard-review').textContent()) ?? '';
  if (!reframeReview.includes('Type: 12')) {
    throw new Error(`Reframe claim review missing the C_12 type line: ${reframeReview}`);
  }
  if (!reframeReview.includes(`Tied decision: "Water or Fire" (${reframeId})`)) {
    throw new Error(`Reframe claim review missing the tied-decision line (title + the tie id): ${reframeReview}`);
  }
  await reframeFlow.locator('.wizard-submit').click();
  await nora.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  console.log('Submitted reframe claim:', nora.page.url().split('/contribute/')[1]);
  const reframeSettleFlow = nora.page.locator('.wizard-flow[data-flow-id="settle"]');

  // THE FLIP: two Fire votes after the snapshot move the leader (the direct
  // poll allows one vote per member — omar and quinn are the pair of fresh
  // voters). omar voting first is fine: voting bars nothing of his later
  // verify (the reciprocity pairs are check-vs-check only).
  let fireFlipped = false;
  for (let attempt = 0; !fireFlipped && attempt < 15; attempt++) {
    await voteOption(omar.page, reframeId, 'Fire');
    const tallies = await getOptionTallies(omar.page, reframeId);
    fireFlipped = tallies[1] === '1';
  }
  let quinnLanded = false;
  for (let attempt = 0; !quinnLanded && attempt < 15; attempt++) {
    await voteOption(quinn.page, reframeId, 'Fire');
    const tallies = await getOptionTallies(quinn.page, reframeId);
    quinnLanded = tallies[1] === '2';
  }
  const reframeTallies = await getOptionTallies(omar.page, reframeId);
  if (!fireFlipped || !quinnLanded) {
    throw new Error(`The flip votes never landed; tallies ${JSON.stringify(reframeTallies)}`);
  }
  if (JSON.stringify(reframeTallies) !== JSON.stringify(['1', '2'])) {
    throw new Error(`Expected the leader flipped to Fire ['1','2'], got ${JSON.stringify(reframeTallies)}`);
  }
  console.log('THE FLIP: the Fire votes landed; the leader moved past the snapshot');

  // omar's single gate: the pass walks the leader-delta gate (the honest
  // re-carry rides the mirror's proposalTie) and completes the claim — the
  // settle flow mounting on nora's page is the round-trip's proof.
  let reframeChecked = false;
  for (let attempt = 0; !reframeChecked && attempt < 15; attempt++) {
    await runContributionFlow(omar, reframeSummary, 'verify', { choiceValue: 'yes', textValue: 'the decision’s leader moved past the snapshot' });
    reframeChecked = await reframeSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!reframeChecked) {
    const statusBar = await omar.page.locator('#status').textContent();
    throw new Error(`The reframe claim's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }

  // nora settles (she stays on the lifecycle page) → the pill flips.
  let reframeSettled = false;
  for (let attempt = 0; !reframeSettled && attempt < 15; attempt++) {
    await completeFlow(nora.page, 'settle', { textValue: 'accepting the reframe' });
    reframeSettled = await nora.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!reframeSettled) {
    const statusBar = await nora.page.locator('#status').textContent();
    throw new Error(`The reframe claim's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (reframe arc)');

  // THE FILER'S CHIP, 'C_12 Re-seeing — 1' EXACT (element-scoped — the
  // established standard): match 1 × the unset alpha default 1 × harm none
  // = 1, credited once at the single completing gate.
  await nav(nora.page, '/account');
  const reframeChip = nora.page.locator('#dim-tallies .tally:has-text("C_12")');
  let reframeTallySeen = false;
  for (let attempt = 0; !reframeTallySeen && attempt < 15; attempt++) {
    reframeTallySeen = (await reframeChip.count()) > 0;
    if (!reframeTallySeen) await nora.page.waitForTimeout(1000);
  }
  if (!reframeTallySeen) throw new Error(`nora's C_12 tally missing from #dim-tallies after the reframe arc`);
  const reframeTally = (await reframeChip.textContent()).trim();
  console.log('REFRAME TALLY:', reframeTally);
  if (reframeTally !== 'C_12 Re-seeing — 1') {
    throw new Error(`nora's C_12 tally should read 'C_12 Re-seeing — 1' (match 1 x alpha 1 x harm none), got '${reframeTally}'`);
  }

  // THE $RES INVARIANT: the reframe claim moved NO money to the filer (her
  // balance stands EXACTLY where the fresh-member read left it — the C_0
  // first-proven credit beside the gate is tally-only); the verifier carries
  // EXACTLY the standing +2 for his single check.
  await nav(nora.page, '/account');
  await nora.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const noraResAfter = Number(((await nora.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (noraResAfter !== noraResBefore) {
    throw new Error(`nora's $RES moved across the reframe arc (before ${noraResBefore}, after ${noraResAfter}) — the C_12 claim must be tally-only`);
  }
  await nav(omar.page, '/account');
  await omar.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const omarRes = Number(((await omar.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (omarRes !== 2) {
    throw new Error(`omar (the reframe verifier) should hold EXACTLY +2 $RES for his check, got '${omarRes}'`);
  }
  console.log('REFRAME RES INVARIANT: the filer moved no $RES; the verifier carries +2');


  // --- C_8 dispute resolution arc (slice #6n) ---
  // The MULTI-PARTY claim: dave resolves a dispute between carol and eve.
  // The wizard drives the two disputant picks (the second screens the first),
  // the reviewer is harry (a fresh reciprocity pair for dave: harry has only
  // ever checked iris's work); the resolution's verify turn carries the added
  // SIZING step (the C_16 pattern). The parties sign from THEIR OWN tabs —
  // the Accept turn mounts on the lifecycle page of every named disputant —
  // and the SETTLE stays server-gated until BOTH signatures stand: dave's
  // premature settle (after carol alone) is rejected by the machine (the
  // status message is the server-checked leg). dave settles → his C_8 chip
  // reads the severity scale EXACTLY: severity 3 × 0.5 → ×1.5 ('C_8
  // Resolving — 1.5'); the disputants earn nothing (no C_8 chips) and no
  // money moves to anyone (tally-only; the verifier's standing +2 rides his
  // own balance).
  console.log('Dispute: dave resolves carol vs eve; both parties sign their own tabs');
  const disputeSummary = 'Dispute resolution e2e demo ' + Math.floor(Math.random() * 10000);
  await nav(dave.page, '/contribute');
  await dave.page.click('#new-contribution-btn');
  const disputeFlow = dave.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await disputeFlow.waitFor({ state: 'visible', timeout: 10000 });
  await disputeFlow.locator('.wizard-option[value="8"]').check();
  await disputeFlow.locator('.wizard-next').click();
  // The FIRST disputant pick (count 1): carol.
  await disputeFlow.locator('.wizard-member--partyA').first().waitFor({ state: 'visible', timeout: 10000 });
  await disputeFlow.locator(`.wizard-member--partyA[value="${carolName}"]`).check();
  await disputeFlow.locator('.wizard-next').click();
  // The SECOND disputant pick: the first pick's screens — carol is NEVER
  // offered again (the negative render; only eve remains in the two-member
  // pool minus dave minus carol).
  const partyBPick = disputeFlow.locator('.wizard-member--partyB').first();
  await partyBPick.waitFor({ state: 'visible', timeout: 10000 });
  const carolOfferedTwice = await disputeFlow.locator(`.wizard-member--partyB[value="${carolName}"]`).count();
  if (carolOfferedTwice !== 0) {
    throw new Error('The second disputant pick offered carol again — the partyA screen never landed');
  }
  await disputeFlow.locator(`.wizard-member--partyB[value="${eveName}"]`).check();
  await disputeFlow.locator('.wizard-next').click();
  await disputeFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await disputeFlow.locator(`.wizard-member--verifiers[value="${harryName}"]`).check();
  await disputeFlow.locator('.wizard-next').click();
  await disputeFlow.locator('textarea').fill(disputeSummary);
  await disputeFlow.locator('.wizard-next').click();
  await disputeFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/dispute');
  await disputeFlow.locator('.wizard-next').click();
  await disputeFlow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const disputeReview = (await disputeFlow.locator('#wizard-review').textContent()) ?? '';
  if (!disputeReview.includes(`Disputants: ${carolName} & ${eveName}`)) {
    throw new Error(`Dispute review missing the disputants line: ${disputeReview}`);
  }
  await disputeFlow.locator('.wizard-submit').click();
  await dave.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  console.log('Submitted dispute resolution:', dave.page.url().split('/contribute/')[1]);
  const disputeSettleFlow = dave.page.locator('.wizard-flow[data-flow-id="settle"]');

  // harry's verify turn: the rail carries the sizing step ('How severe?',
  // the exact dot — the element-level render the C_16 arc pinned), and the
  // drive ticks the severity radios at EXACTLY 3.
  await openContribution(harry, disputeSummary);
  const harryVerifyFlow = harry.page.locator('.wizard-flow[data-flow-id="verify"]');
  let disputeDotSeen = false;
  for (let attempt = 0; !disputeDotSeen && attempt < 15; attempt++) {
    disputeDotSeen = (await harryVerifyFlow.locator('.wizard-flow__dot:text-is("How severe?")').count()) > 0;
    if (!disputeDotSeen) {
      await openContribution(harry, disputeSummary);
      if ((await harryVerifyFlow.locator('.wizard-flow__dot:text-is("How severe?")').count()) === 0) await harry.page.waitForTimeout(1000);
      continue;
    }
  }
  if (!disputeDotSeen) {
    throw new Error(`harry's verify flow rail never carried the 'How severe?' sizing step`);
  }
  let disputeChecked = false;
  for (let attempt = 0; !disputeChecked && attempt < 15; attempt++) {
    await runContributionFlow(harry, disputeSummary, 'verify', { choiceValue: 'yes', textValue: 'the resolution sizes the dispute', severity: '3' });
    disputeChecked = await disputeSettleFlow
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!disputeChecked) await harry.page.waitForTimeout(1000);
  }
  if (!disputeChecked) {
    const statusBar = await harry.page.locator('#status').textContent();
    throw new Error(`The dispute resolution's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('RESOLUTION SIZED: harry upheld at severity 3');

  // The parties' waiting line BEFORE any signature (carol's page — she is
  // named by the claim payload, so the row is hers to open): the settle
  // phase renders the acceptance count from the machine's accepted set.
  await openContribution(carol, disputeSummary);
  let noneYetSeen = false;
  for (let attempt = 0; !noneYetSeen && attempt < 15; attempt++) {
    noneYetSeen = await carol.page
      .locator(".lc-phase__wait:text-is(\"awaiting both parties' acceptance — none yet\")")
      .count() > 0;
    if (!noneYetSeen) await carol.page.waitForTimeout(1000);
  }
  if (!noneYetSeen) {
    throw new Error(`carol's dispute page never showed the acceptance waiting line (none yet)`);
  }
  console.log('ACCEPTANCE LINE: awaiting both parties — none yet');

  // CAROL'S TAB: the Accept turn mounts for the named disputant; her
  // signature records through the mini confirm flow.
  let carolAccepted = false;
  for (let attempt = 0; !carolAccepted && attempt < 15; attempt++) {
    await openContribution(carol, disputeSummary);
    carolAccepted = await completeFlow(carol.page, 'accept', {});
    if (!carolAccepted) await carol.page.waitForTimeout(1000);
  }
  if (!carolAccepted) {
    const statusBar = await carol.page.locator('#status').textContent();
    throw new Error(`carol's Accept turn never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  let carolAcceptRow = false;
  for (let attempt = 0; !carolAcceptRow && attempt < 15; attempt++) {
    await nav(carol.page, '/');
    carolAcceptRow = (await carol.page.locator(`.event-row:has-text("accepts ${daveName}'s")`).count()) > 0;
    if (!carolAcceptRow) await carol.page.waitForTimeout(1000);
  }
  if (!carolAcceptRow) throw new Error(`The feed never showed carol's acceptance row`);
  console.log('PARTY SIGNATURE: carol accepted from her own tab');

  // THE SETTLE GATE'S SERVER-CHECKED LEG: dave settles with ONE signature
  // standing — the machine rejects the op (status message), the settlement
  // does not record.
  let gateHeld = false;
  for (let attempt = 0; !gateHeld && attempt < 10; attempt++) {
    await completeFlow(dave.page, 'settle', { textValue: 'settling with one signature only' });
    gateHeld = (await dave.page.locator('#status').textContent()).includes('Settle error');
    if (!gateHeld) await dave.page.waitForTimeout(1000);
  }
  if (!gateHeld) {
    throw new Error(`dave's premature settle (one signature standing) was NOT rejected — the acceptance gate never held`);
  }
  console.log('SETTLE GATE: the one-signature settle was rejected by the machine');

  // EVE'S TAB: the second disputant signs; the once-per-signer signatures now
  // stand at two and her Accept turn unmounts (the signed read's negative
  // render — the flow does not re-offer after her own acceptance).
  let eveAccepted = false;
  for (let attempt = 0; !eveAccepted && attempt < 15; attempt++) {
    await openContribution(eve, disputeSummary);
    eveAccepted = await completeFlow(eve.page, 'accept', {});
    if (!eveAccepted) await eve.page.waitForTimeout(1000);
  }
  if (!eveAccepted) {
    const statusBar = await eve.page.locator('#status').textContent();
    throw new Error(`eve's Accept turn never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  await openContribution(eve, disputeSummary);
  const eveAcceptAgain = await eve.page.locator('.wizard-flow[data-flow-id="accept"]').count();
  if (eveAcceptAgain !== 0) {
    throw new Error(`eve's Accept turn re-offered after her signed acceptance — the once-per-signer read never unmounted it`);
  }
  console.log('PARTY SIGNATURE: eve accepted; both signatures stand');

  // dave settles (his page still on the dispute): the pill flips and the
  // SEVERITY-SCALED chip lands — match 1 × alpha 1 × severity 3 × 0.5 = 1.5.
  let disputeSettled = false;
  for (let attempt = 0; !disputeSettled && attempt < 15; attempt++) {
    await completeFlow(dave.page, 'settle', { textValue: 'accepting the signed resolution' });
    disputeSettled = await dave.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!disputeSettled) {
    const statusBar = await dave.page.locator('#status').textContent();
    throw new Error(`The dispute's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (dispute arc)');

  await nav(dave.page, '/account');
  const disputeChip = dave.page.locator('#dim-tallies .tally:has-text("C_8")');
  let disputeTallySeen = false;
  for (let attempt = 0; !disputeTallySeen && attempt < 15; attempt++) {
    disputeTallySeen = (await disputeChip.count()) > 0;
    if (!disputeTallySeen) await dave.page.waitForTimeout(1000);
  }
  if (!disputeTallySeen) throw new Error(`dave's C_8 tally missing from #dim-tallies after the dispute arc`);
  const disputeTally = (await disputeChip.textContent()).trim();
  console.log('DISPUTE TALLY:', disputeTally);
  if (disputeTally !== 'C_8 Resolving — 1.5') {
    throw new Error(`dave's C_8 tally should read 'C_8 Resolving — 1.5' (match 1 x alpha 1 x severity 3 x 0.5), got '${disputeTally}'`);
  }

  // THE DISPUTANTS EARNT NOTHING: carol's and eve's pages carry NO C_8 chip
  // at all (element-scoped negative renders — the signature is not a wage).
  for (const [label, user] of [['carol', carol], ['eve', eve]]) {
    await nav(user.page, '/account');
    await user.page.locator('#dim-tallies').waitFor({ state: 'visible', timeout: 10000 });
    let partyChipCount = -1;
    for (let attempt = 0; attempt < 10; attempt++) {
      partyChipCount = (await user.page.locator('#dim-tallies .tally:has-text("C_8")').count());
      if (partyChipCount === 0) break;
      await user.page.waitForTimeout(1000);
    }
    if (partyChipCount !== 0) {
      throw new Error(`${label} (an accepting disputant) carries a C_8 chip — the acceptance must pay nobody`);
    }
  }
  console.log('ACCEPTANCE PAYS NOTHING: carol and eve carry no C_8 chips');


  // --- C_6 joint-build arc (slice #6n) ---
  // iris and carol BUILD TOGETHER: iris files naming carol as the co-builder,
  // milo reviews (his pair with iris is fresh — milo has only ever checked
  // lena's crisis response), and CAROL's acceptance is the ONE signature the
  // settle gate demands (the filer never signs their own build; the premature
  // settle is the server-checked rejection leg). The verify turn carries NO
  // sizing step (the negative render — a joint build is not sized), and the
  // settle splits the matched credit EVENLY: half each. (The spec's bob+
  // carol framing moves to iris: the custodian arc's removal assert — the
  // .remove-member first row, deterministic-bob — revokes bob's membership
  // before this arc, and a removed member's ops die unauthorized.)
  console.log('Joint build: iris files with carol; the co-author signs before the settle opens');
  await nav(iris.page, '/account');
  await iris.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  // The filer's $RES seat (a DELTA pin — iris carries the nurture arc's C_2
  // bounties, so the seat is not zero): the joint arc itself must move none
  // of it (the split is tally-only).
  const irisResBeforeJoint = Number(((await iris.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (Number.isNaN(irisResBeforeJoint)) {
    throw new Error(`iris's pre-arc $RES balance never rendered a parsable number`);
  }
  const jointSummary = 'Joint build e2e demo ' + Math.floor(Math.random() * 10000);
  await nav(iris.page, '/contribute');
  await iris.page.click('#new-contribution-btn');
  const jointFlow = iris.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await jointFlow.waitFor({ state: 'visible', timeout: 10000 });
  await jointFlow.locator('.wizard-option[value="6"]').check();
  await jointFlow.locator('.wizard-next').click();
  await jointFlow.locator('.wizard-member--jointWith').first().waitFor({ state: 'visible', timeout: 10000 });
  await jointFlow.locator(`.wizard-member--jointWith[value="${carolName}"]`).check();
  await jointFlow.locator('.wizard-next').click();
  await jointFlow.locator('.wizard-member--verifiers').first().waitFor({ state: 'visible', timeout: 10000 });
  await jointFlow.locator(`.wizard-member--verifiers[value="${miloName}"]`).check();
  await jointFlow.locator('.wizard-next').click();
  await jointFlow.locator('textarea').fill(jointSummary);
  await jointFlow.locator('.wizard-next').click();
  await jointFlow.locator('.wizard-evidence-pointer').fill('https://example.com/evidence/joint');
  await jointFlow.locator('.wizard-next').click();
  await jointFlow.locator('.wizard-submit').waitFor({ state: 'visible', timeout: 10000 });
  const jointReview = (await jointFlow.locator('#wizard-review').textContent()) ?? '';
  if (!jointReview.includes(`Joint with: ${carolName}`)) {
    throw new Error(`Joint review missing the co-builder line: ${jointReview}`);
  }
  await jointFlow.locator('.wizard-submit').click();
  await iris.page.waitForURL(/\/contribute\/[0-9a-f-]{36}$/, { timeout: 30000 });
  console.log('Submitted joint build:', iris.page.url().split('/contribute/')[1]);

  // gina's leg becomes milo's: NO sizing step (the negative render — a joint
  // build is never sized; its credit reads the verified verdict, not a
  // severity). The verify completes the claim rail (the settle step becomes
  // current), which is what exposes the settle gate's server-checked leg
  // below.
  await openContribution(milo, jointSummary);
  const jointVerifyFlow = milo.page.locator('.wizard-flow[data-flow-id="verify"]');
  let miloFlowSeen = false;
  for (let attempt = 0; !miloFlowSeen && attempt < 15; attempt++) {
    miloFlowSeen = (await jointVerifyFlow.count()) > 0;
    if (!miloFlowSeen) await openContribution(milo, jointSummary);
  }
  if (!miloFlowSeen) {
    throw new Error(`milo's verify flow never rendered for the joint build`);
  }
  if ((await jointVerifyFlow.locator('.wizard-flow__dot:text-is("How severe?")').count()) !== 0) {
    throw new Error(`milo's verify flow (the JOINT BUILD) carries a sizing step — a joint build is never sized`);
  }
  let jointChecked = false;
  for (let attempt = 0; !jointChecked && attempt < 15; attempt++) {
    await runContributionFlow(milo, jointSummary, 'verify', { choiceValue: 'yes', textValue: 'the joint build checks out' });
    jointChecked = await iris.page.locator('.wizard-flow[data-flow-id="settle"]').first()
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
    if (!jointChecked) await milo.page.waitForTimeout(1000);
  }
  if (!jointChecked) {
    const statusBar = await milo.page.locator('#status').textContent();
    throw new Error(`The joint build's verify never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('JOINT BUILD VERIFIED: milo upheld the joint work');

  // THE SERVER-CHECKED LEG (the co-author hasn't signed): the settle dies on
  // the machine's acceptance gate — the status message is the proof.
  let jointGateHeld = false;
  for (let attempt = 0; !jointGateHeld && attempt < 10; attempt++) {
    await completeFlow(iris.page, 'settle', { textValue: 'settling before the co-author signed' });
    jointGateHeld = (await iris.page.locator('#status').textContent()).includes('Settle error');
    if (!jointGateHeld) await iris.page.waitForTimeout(1000);
  }
  if (!jointGateHeld) {
    throw new Error(`iris's premature settle (no co-author signature) was NOT rejected — the C_6 acceptance gate never held`);
  }
  console.log('SETTLE GATE: the unsigned joint build was rejected by the machine');

  // CAROL'S TAB: the co-author's Accept turn mounts; she signs.
  let coAuthorAccepted = false;
  for (let attempt = 0; !coAuthorAccepted && attempt < 15; attempt++) {
    await openContribution(carol, jointSummary);
    coAuthorAccepted = await completeFlow(carol.page, 'accept', {});
    if (!coAuthorAccepted) await carol.page.waitForTimeout(1000);
  }
  if (!coAuthorAccepted) {
    const statusBar = await carol.page.locator('#status').textContent();
    throw new Error(`carol's joint-build Accept turn never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  let coAuthorAcceptRow = false;
  for (let attempt = 0; !coAuthorAcceptRow && attempt < 15; attempt++) {
    await nav(carol.page, '/');
    coAuthorAcceptRow = (await carol.page.locator(`.event-row:has-text("accepts ${irisName}'s")`).count()) > 0;
    if (!coAuthorAcceptRow) await carol.page.waitForTimeout(1000);
  }
  if (!coAuthorAcceptRow) throw new Error(`The feed never showed carol's joint-build acceptance row`);
  console.log('CO-AUTHOR SIGNATURE: carol accepted the joint build');

  // iris settles (she is still on the joint page): the split fires — half each.
  let jointSettled = false;
  for (let attempt = 0; !jointSettled && attempt < 15; attempt++) {
    await completeFlow(iris.page, 'settle', { textValue: 'accepting the joint build' });
    jointSettled = await iris.page
      .locator('.lc-pill--accepted')
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true, () => false);
  }
  if (!jointSettled) {
    const statusBar = await iris.page.locator('#status').textContent();
    throw new Error(`The joint build's pill never flipped to accepted. Status bar: ${statusBar || '(empty)'}`);
  }
  console.log('CONTRIBUTION STATUS PILL: accepted (joint-build arc)');

  // THE EVEN SPLIT: BOTH builders' C_6 chips read 'C_6 Joining — 0.5' EXACT
  // (element-scoped — the established standard; match 1 × alpha 1 × harm
  // none ÷ 2 = 0.5 per side).
  const jointChip = async (page) => {
    const chip = page.locator('#dim-tallies .tally:has-text("C_6")');
    for (let attempt = 0; attempt < 15; attempt++) {
      if ((await chip.count()) > 0) return (await chip.textContent()).trim();
      await page.waitForTimeout(1000);
    }
    return null;
  };
  await nav(iris.page, '/account');
  const irisC6 = await jointChip(iris.page);
  await nav(carol.page, '/account');
  const carolC6 = await jointChip(carol.page);
  console.log('JOINT SPLIT: iris', irisC6, '| carol', carolC6);
  if (irisC6 !== 'C_6 Joining — 0.5' || carolC6 !== 'C_6 Joining — 0.5') {
    throw new Error(`The joint split should read 'C_6 Joining — 0.5' on BOTH builders, got iris '${irisC6}' / carol '${carolC6}'`);
  }
  // $RES: the settle moved NO money to either builder (tally-only) — iris's
  // balance stands EXACTLY at its zero seat, and the reviewer earns the
  // standing +2 for his check (his second: crisis response + joint check).
  await nav(iris.page, '/account');
  await iris.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const irisResAfterJoint = Number(((await iris.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  if (irisResAfterJoint !== irisResBeforeJoint) {
    throw new Error(`iris's balance moved across the joint arc (before ${irisResBeforeJoint}, after ${irisResAfterJoint}) — the split must be tally-only`);
  }
  await nav(milo.page, '/account');
  await milo.page.locator('#account-res').waitFor({ state: 'visible', timeout: 10000 });
  const miloRes = Number(((await milo.page.locator('#account-res').textContent()).match(/([\d.]+) \$RES/) || [])[1]);
  console.log('JOINT RES INVARIANT: the split moved no $RES; milo holds', miloRes);
  if (miloRes !== 4) {
    throw new Error(`milo should hold EXACTLY 4 $RES (his crisis check +2 and this joint check +2), got '${miloRes}'`);
  }
  console.log('JOINT-BUILD ARC: co-author signed, split split evenly');

  // --- C_13/C_14 resource arc (slice #6p — THE FINAL DIMENSION SLICE) ---
  // Three FRESH members for fresh pairs (rose, sam, ted — none has checked or
  // been checked by anyone): the closure claims release their match into the
  // RESOURCE POOL (surfaced on /account as `N pool (band [min, max])`), the
  // in-band publish pays the C_14 HOLDING credit to every closers' filer, the
  // custodian narrows the band via the Weights panel, and the NEXT publish
  // runs OUT of band: no holding credit and the STALL gateway ticks (surfaced
  // as the `, stall n` tail on the pool line).
  //
  // Note the stall's history is honest here: the earlier spine publishes
  // (rounds 1 and 2) ran against a pool of 0 — OUT of the [1,5] defaults —
  // so the gateway had ticked to 2 before this arc; the in-band publish
  // below RESETS it to 0, and the out-of-band one ticks it back to 1 (the
  // alarm the design leaves to the humans).
  console.log('Resources: three fresh members; the closures release into the pool');
  // GROUND-TRUTH NOTE: the stall-bearing pool pins below read ALICE's page —
  // her replica carries the machine's own full op history (she authored every
  // op live). A FRESH replica's boot replay skips certain historical ops
  // (pre-existing handler gates: the expired vote, the C_9 discovery chain's
  // replay — pre-dating slice #6p), so its pre-arc stall count lags; the
  // later live publishes re-converge every replica (each validates the
  // publish's entries against its own round register — the aggregation's
  // self-healing read).
  const roseName = 'rose_e2e_' + Math.floor(Math.random() * 10000);
  const samName = 'sam_e2e_' + Math.floor(Math.random() * 10000);
  const tedName = 'ted_e2e_' + Math.floor(Math.random() * 10000);
  rose = await runUser(roseName);
  console.log('Fresh page registered:', roseName);
  sam = await runUser(samName);
  console.log('Fresh page registered:', samName);
  ted = await runUser(tedName);
  console.log('Fresh page registered:', tedName);

  // THE FIRST CLOSURE: rose ends something cleanly; sam carries the gate.
  // The release rides the verify: pool += 1.
  const closure1Summary = 'Closure e2e demo I ' + Math.floor(Math.random() * 10000);
  await submitClosureClaim(rose, samName, closure1Summary, 'the preserved learning: what ending taught us');
  await closeSubmissionCycle(rose, sam, closure1Summary, 'the closure is clean and its learning preserved', 'accepting the verified closure');
  let poolRead = await poolLine(alice);
  console.log('RESOURCE POOL:', poolRead);
  // Every earlier spine publish ran against pool 0 — OUT of the [1,5]
  // defaults — so the gateway sits at stall 2 here; the release itself is
  // the pool's first movement.
  if (poolRead !== '1 pool (band [1, 5], stall 2)') {
    throw new Error(`After the first release the pool line should read '1 pool (band [1, 5], stall 2)', got '${poolRead}'`);
  }

  // THE NEGATIVE LEG (the preserved-learning gate's UI side): ted starts a
  // closure claim, reaches the REQUIRED learning step, and leaves it EMPTY —
  // the shell's text-step validation disables Next (an empty closure is
  // machine-rejected, staged endings earn no credit; jest R-B's machine
  // leg). The flow stays on the step; cancelling backs out cleanly.
  console.log('The empty closure: the learning step blocks an empty drive');
  await nav(ted.page, '/contribute');
  await ted.page.click('#new-contribution-btn');
  const emptyFlow = ted.page.locator('.wizard-flow[data-flow-id="contribute-new"]');
  await emptyFlow.waitFor({ state: 'visible', timeout: 10000 });
  await emptyFlow.locator('.wizard-option[value="13"]').check();
  await emptyFlow.locator('.wizard-next').click();
  await emptyFlow.locator('.wizard-field--learning').waitFor({ state: 'visible', timeout: 10000 });
  const nextDisabled = await emptyFlow.locator('.wizard-next').isDisabled();
  if (!nextDisabled) {
    throw new Error(`The empty learning step did NOT disable Next — the preserved-learning gate never landed`);
  }
  await emptyFlow.locator('.wizard-flow__cancel').click();
  console.log('LEARNING GATE: the empty closure never passes the flow');

  // THE SECOND CLOSURE: sam ends something else; ted carries the gate. Pool 2.
  const closure2Summary = 'Closure e2e demo II ' + Math.floor(Math.random() * 10000);
  await submitClosureClaim(sam, tedName, closure2Summary, 'what the second ending preserved');
  await closeSubmissionCycle(sam, ted, closure2Summary, 'the second closure checks out', 'accepting the second closure');
  poolRead = await poolLine(alice);
  console.log('RESOURCE POOL:', poolRead);
  if (poolRead !== '2 pool (band [1, 5], stall 2)') {
    throw new Error(`After the second release the pool line should read '2 pool (band [1, 5], stall 2)', got '${poolRead}'`);
  }

  // THE IN-BAND PUBLISH: alice drives round 3's spine; the pool (2) sits in
  // the default band, so BOTH closers earn the C_14 holding chip (match 1 ×
  // the unset alpha default 1, EXACT — element-scoped, the established
  // standard), and the in-band publish RESETS the stall gateway to 0.
  console.log('Publishing round 3 in-band: the holding credit pays the closers');
  await runRoundSpineStep(alice, 'audit', 'phase-6p e2e audit note: fair against v1', 'fair', 'Audited');
  await runRoundSpineStep(alice, 'reckon', 'phase-6p e2e reckon note: records settled', null, 'Reckoned');
  await runRoundSpineStep(alice, 'publish', null, null, 'Open');
  const c14RoseChip = rose.page.locator('#dim-tallies .tally:has-text("C_14")');
  const c14SamChip = sam.page.locator('#dim-tallies .tally:has-text("C_14")');
  // The chips are /account-mounted (route-scoped in the SPA): walk the
  // closers back to their accounts before polling (the established mechanic).
  await nav(rose.page, '/account');
  await nav(sam.page, '/account');
  let c14ChipsSeen = false;
  for (let attempt = 0; !c14ChipsSeen && attempt < 15; attempt++) {
    c14ChipsSeen = (await c14RoseChip.count()) > 0 && (await c14SamChip.count()) > 0;
    if (!c14ChipsSeen) await rose.page.waitForTimeout(1000);
  }
  if (!c14ChipsSeen) throw new Error(`The closers' C_14 holding chips missing from #dim-tallies after the in-band publish`);
  await nav(rose.page, '/account');
  await nav(sam.page, '/account');
  const roseC14 = (await c14RoseChip.textContent()).trim();
  const samC14 = (await c14SamChip.textContent()).trim();
  console.log('HOLDING CREDITS:', roseC14, '|', samC14);
  if (roseC14 !== 'C_14 Balancing — 1' || samC14 !== 'C_14 Balancing — 1') {
    throw new Error(`The in-band publish should read 'C_14 Balancing — 1' on BOTH closers (match 1 x alpha 1), got rose '${roseC14}' / sam '${samC14}'`);
  }
  poolRead = await poolLine(rose);
  console.log('RESOURCE POOL:', poolRead);
  if (poolRead !== '2 pool (band [1, 5])') {
    throw new Error(`After the in-band publish the pool line should lose the stall tail (the gateway reset), got '${poolRead}'`);
  }

  // THE BAND: alice (the seated custodian — she won both election cycles)
  // narrows the band to [3, 5] through the Weights panel's two inputs.
  console.log('The band: alice narrows the pool band to [3, 5]');
  await nav(alice.page, '/custodians');
  await alice.page.locator('#health-band-min').fill('3');
  await alice.page.locator('#health-band-max').fill('5');
  await alice.page.click('#set-band-btn');
  let bandSet = false;
  for (let attempt = 0; !bandSet && attempt < 15; attempt++) {
    bandSet = (await alice.page.locator('#status').textContent()).includes('Resource pool band set to [3, 5].');
    if (!bandSet) await alice.page.waitForTimeout(1000);
  }
  if (!bandSet) {
    const statusBar = await alice.page.locator('#status').textContent();
    throw new Error(`The band set never recorded. Status bar: ${statusBar || '(empty)'}`);
  }
  poolRead = await poolLine(alice);
  console.log('RESOURCE POOL:', poolRead);
  if (poolRead !== '2 pool (band [3, 5])') {
    throw new Error(`After the band set the pool line should read '2 pool (band [3, 5])', got '${poolRead}'`);
  }

  // THE OUT-OF-BAND PUBLISH: ted's plain Recording claim (a round-4 entry
  // that is NOT a closure — the pool would otherwise release into the band
  // the publish reads) keeps the aggregation non-empty; alice publishes
  // round 4 against pool 2 < min 3: OUT of band — no holding credit (the
  // C_13 chips hold exactly where the in-band publish put them) and the
  // STALL ticks back to 1 (the `, stall 1` tail, the visible gateway).
  console.log('Publishing round 4 out-of-band: no holding credit, the stall ticks');
  await runWizardCycle(ted, rose, '2', 'Recorded round-4 e2e demo ' + Math.floor(Math.random() * 10000), 'the round-four record checks out', 'accepting the round-four record');
  // ted's record releases nothing (dims 2 — the release rides dims-13
  // closures only), so the pool still sits at 2 BELOW the new minimum; the
  // gateway is still at 0 (the arc's in-band publish reset it).
  poolRead = await poolLine(ted);
  console.log('RESOURCE POOL:', poolRead);
  if (poolRead !== '2 pool (band [3, 5])') {
    throw new Error(`Before the round-4 publish the pool line should read '2 pool (band [3, 5])' (stall 0 since the in-band reset), got '${poolRead}'`);
  }
  await runRoundSpineStep(alice, 'audit', 'phase-6p e2e round-4 audit note: fair against v1', 'fair', 'Audited');
  await runRoundSpineStep(alice, 'reckon', 'phase-6p e2e round-4 reckon note: records settled', null, 'Reckoned');
  await runRoundSpineStep(alice, 'publish', null, null, 'Open');
  poolRead = await poolLine(alice);
  console.log('RESOURCE POOL:', poolRead);
  if (poolRead !== '2 pool (band [3, 5], stall 1)') {
    throw new Error(`After the out-of-band publish the pool line should read '2 pool (band [3, 5], stall 1)' (the gateway tick), got '${poolRead}'`);
  }
  // THE NO-CREDIT LEG: ted (no C_13 dims) carries NO C_14 chip at all, and
  // the closers' chips HOLD at exactly 1 (element-scoped reads).
  await nav(ted.page, '/account');
  await ted.page.locator('#dim-tallies').waitFor({ state: 'visible', timeout: 10000 });
  let tedC14Count = -1;
  for (let attempt = 0; attempt < 10; attempt++) {
    tedC14Count = await ted.page.locator('#dim-tallies .tally:has-text("C_14")').count();
    if (tedC14Count === 0) break;
    await ted.page.waitForTimeout(1000);
  }
  if (tedC14Count !== 0) {
    throw new Error(`ted's round-4 record earned a C_14 chip OUT of band — the holding credit never gated`);
  }
  await nav(rose.page, '/account');
  const roseC14Held = (await c14RoseChip.textContent()).trim();
  if (roseC14Held !== 'C_14 Balancing — 1') {
    throw new Error(`rose's C_14 chip must HOLD at 'C_14 Balancing — 1' after the out-of-band publish, got '${roseC14Held}'`);
  }
  console.log('OUT-OF-BAND: no holding credit, the gateway ticks — the resource arc closes the BOARD');

  console.log('Smoke test passed');
  } catch (err) {
    // Dump per-page diagnostics so failures stay legible: the status bar
    // (rendered on every route) and short snapshots of the lists. These are
    // route-scoped in the SPA, so each read gets a short timeout — a page
    // sitting on a route without that node just reports its route instead of
    // stalling the dump for 30s.
    for (const [name, u] of [['alice', alice], ['bob', bob], ['carol', carol], ['dave', dave], ['eve', eve], ['frank', frank], ['gina', gina], ['harry', harry], ['iris', iris], ['june', june], ['karl', karl], ['lena', lena], ['milo', milo], ['nora', nora], ['omar', omar], ['quinn', quinn], ['rose', rose], ['sam', sam], ['ted', ted]]) {
      if (!u?.page) continue;
      try {
        console.log(`[${name} status]`, await u.page.locator('#status').textContent({ timeout: 2000 }));
        console.log(`[${name} round]`, await u.page.locator('.round-label').textContent({ timeout: 2000 }).catch(() => '(not on /round)'));
        console.log(`[${name} proposals]`, (await u.page.locator('#proposals').innerHTML({ timeout: 2000 }).catch(() => '(not on /proposals)')).slice(0, 400));
        console.log(`[${name} contributions]`, (await u.page.locator('#contributions-list').innerHTML({ timeout: 2000 }).catch(() => '(not on /contribute)')).slice(0, 400));
      } catch (e) {
        console.log(`[${name} debug]`, e.message);
      }
    }
    throw err;
  } finally {
    for (const u of [alice, bob, carol, dave, eve, frank, gina, harry, iris, june, karl, lena, milo, nora, omar, quinn, rose, sam, ted]) {
      if (u) { try { await u.browser.close(); } catch (err) { /* already closed */ } }
    }
  }
})();
