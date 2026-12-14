<template>
  <SectionHeading number="05" eyebrow="Custodians" title="Keepers of the keys">
    <template #lede>Members of the DAO, the seated custodians, and custodian admin controls.</template>
  </SectionHeading>

  <div class="cols">
    <Panel number="01" kicker="Members">
      <ul id="members" class="member-list">
        <li class="member-item">
          <span class="member-item__name">{{ ds.username }}</span>
          <span v-if="youAreCustodian" class="member-item__badge">custodian</span>
          <span class="member-item__badge">you</span>
          <span class="member-item__tokens">🪙 {{ resBalance }} $RES</span>
          <span class="rct-badge" :data-member-rct="ds.username">{{ rctOf(ds.username) }} RCT</span>
        </li>
        <li v-for="m in otherMembers" :key="m" class="member-item">
          <span class="member-item__name">{{ m }}</span>
          <span v-if="isSeat(m)" class="member-item__badge">custodian</span>
          <span class="rct-badge" :data-member-rct="m">{{ rctOf(m) }} RCT</span>
        </li>
      </ul>
    </Panel>

    <Panel number="02" kicker="Custodian seats">
      <div id="custodians" class="custodian-list">
        <span v-for="(c, i) in seats" :key="c" class="member-item__badge">Seat {{ i + 1 }}: {{ c }}</span>
        <span v-if="seats.length === 0" class="muted">No custodians elected yet.</span>
      </div>
    </Panel>

    <Panel number="03" kicker="Custodian controls">
      <div id="remove-controls" class="remove-controls">
        <template v-if="ds.isCustodian">
          <div v-for="m in removable" :key="m" class="member-item">
            <span class="member-item__name">{{ m }}</span>
            <button type="button" class="button button--secondary remove-member" :disabled="ds.submitting" @click="ds.removeMember(m)">Remove</button>
          </div>
          <span v-if="removable.length === 0" class="muted">No other members to remove.</span>
        </template>
        <span v-else class="muted">Custodian-only controls.</span>
      </div>
    </Panel>

    <Panel number="04" kicker="Weights (custodian)">
      <form class="proposal-form" :class="{ hidden: !ds.isCustodian }" @submit.prevent>
        <div class="form-group"><input id="alpha-c1" v-model="alpha.c1" class="form-input" type="text" placeholder="alpha C_1 (e.g. 2)" /></div>
        <div class="form-group"><input id="alpha-c2" v-model="alpha.c2" class="form-input" type="text" placeholder="alpha C_2 (e.g. 0.5)" /></div>
        <div class="form-group"><input id="alpha-version" v-model="alpha.version" class="form-input" type="text" placeholder="weights version label" /></div>
        <div class="proposal-form__actions">
          <button id="set-alpha-btn" class="button button--secondary" type="button" :disabled="ds.submitting" @click="onSetAlpha">Set weights</button>
          <button id="set-calibration-btn" class="button button--secondary" type="button" :disabled="ds.submitting" @click="ds.setCalibrationVersion">Set calibration v1</button>
        </div>
        <!-- The resource band (slice #6p, C_14): the custodian narrows or
             opens the pool's healthy band — the set_health_band op's two
             INTEGER inputs ride the same form (the machine validates 0 ≤ min
             ≤ max; the pool level and the stall gateway read it at publish). -->
        <div class="form-group band-row">
          <input id="health-band-min" v-model="band.min" class="form-input" type="text" :placeholder="`health min (now ${currentBand.min})`" />
          <input id="health-band-max" v-model="band.max" class="form-input" type="text" :placeholder="`health max (now ${currentBand.max})`" />
        </div>
        <div class="proposal-form__actions">
          <button id="set-band-btn" class="button button--secondary" type="button" :disabled="ds.submitting" @click="onSetBand">Set band</button>
        </div>
      </form>
      <p v-if="!ds.isCustodian" class="muted">Custodian-only controls.</p>
    </Panel>

    <Panel number="05" kicker="Orientation">
      <div id="orientation" class="orientation">
        <template v-if="orientationOptions.length > 0">
          <WizardFlow
            :key="`orientation-${orientationSeq}`"
            :flow="orientationFlow"
            target-id=""
            @close="onOrientationClosed"
          />
        </template>
        <p v-else class="muted">{{ orientationDeadEnd }}</p>
      </div>
    </Panel>

    <Panel number="06" kicker="Mentoring">
      <div id="mentoring" class="orientation">
        <template v-if="mentoringOptions.length > 0">
          <WizardFlow
            :key="`mentoring-${mentoringSeq}`"
            :flow="mentoringFlow"
            target-id=""
            @close="onMentoringClosed"
          />
        </template>
        <p v-else class="muted">{{ mentoringDeadEnd }}</p>
      </div>
    </Panel>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useDaoStore } from '../../stores/dao';
import { useStatusStore } from '../../stores/status';
import SectionHeading from '../../design/components/SectionHeading.vue';
import Panel from '../../design/components/Panel.vue';
import WizardFlow from '../../wizard/WizardFlow.vue';
import type { FlowAnswers, FlowDefinition } from '../../wizard/types';

const ds = useDaoStore();
const status = useStatusStore();
const alpha = reactive({ c1: '', c2: '', version: '' });
const band = reactive({ min: '', max: '' });

// The band inputs' placeholders read the LIVE band (the [1,5] defaults until
// a custodian narrows it — the pool level beside it is the /account panel's).
const currentBand = computed(() => { void ds.tick; return ds.dao?.getHealthBand() ?? { min: 1, max: 5 }; });

async function onSetBand() {
  const min = parseInt(band.min, 10);
  const max = parseInt(band.max, 10);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < 0 || min > max) {
    status.set('The band needs integers with 0 ≤ min ≤ max.', 'error');
    return;
  }
  const ok = await ds.setHealthBand(min, max);
  if (ok) band.min = band.max = '';
}

async function onSetAlpha() {
  const raw: Record<string, number> = {};
  const c1 = parseFloat(alpha.c1);
  const c2 = parseFloat(alpha.c2);
  if (Number.isFinite(c1) && c1 > 0) raw['1'] = c1;
  if (Number.isFinite(c2) && c2 > 0) raw['2'] = c2;
  const version = alpha.version;
  if (Object.keys(raw).length === 0 || !version.trim()) {
    status.set('At least one weight and a version label are required.', 'error');
    return;
  }
  await ds.setRctAlpha(raw, version.trim());
  if (status.kind === 'success') alpha.c1 = alpha.c2 = alpha.version = '';
}

const otherMembers = computed(() => ds.members.filter((m) => m !== ds.username));
const seats = computed(() => { void ds.tick; return ds.dao?.custodians ?? []; });
const youAreCustodian = computed(() => seats.value.includes(ds.username));
const removable = computed(() => otherMembers.value);
const resBalance = computed(() => { void ds.tick; return ds.dao && ds.username ? ds.dao.getResBalance(ds.username) : 0; });
function isSeat(m: string) { return seats.value.includes(m); }
function rctOf(m: string) { void ds.tick; return ds.dao?.getRctBalance(m) ?? 0; }

// ---- Orientation (slice #6d, C_17): the guide declares; the star waits for
// ---- first proven work. In-place mini flow (members pick count 1 → review);
// ---- the once-register screens the candidates, so a member's first guide
// ---- takes them OUT of every other guide's list.

// Page-level remount key: a CANCELLED flow remounts fresh (the NewContribution
// hosting); a SUBMITTED one re-derives against the re-tick'ed eligible list.
const orientationSeq = ref(0);
const orientationOptions = computed(() => {
  void ds.tick;
  if (!ds.dao || !ds.username) return [];
  return ds.dao.eligibleOrientees(ds.members);
});
// The visible dead-end: distinguish "the DAO is young" from "everyone is
// already oriented" — an honest line for each.
const orientationDeadEnd = computed(() => {
  void ds.tick;
  const others = ds.members.filter((m) => m !== ds.username).length;
  if (others === 0) return 'No other members yet — orientees appear here as members join.';
  return 'No eligible orientees right now — every other member is already oriented.';
});
const orientationFlow = computed<FlowDefinition>(() => ({
  id: 'orientation',
  title: 'Run orientation',
  steps: [
    {
      kind: 'members', id: 'orientee', title: 'Who do you orient?',
      options: orientationOptions.value, count: 1,
    },
    { kind: 'review' },
  ],
  reviewSummary: (a: FlowAnswers) => [`Guiding: ${(a.orientee ?? '').trim()}`],
  submit: async (a: FlowAnswers) => {
    const ok = await ds.declareOrientation((a.orientee ?? '').trim());
    if (!ok) throw new Error('The orientation did not record — check the message below the page.');
  },
}));
function onOrientationClosed() {
  orientationSeq.value += 1;
}

// ---- Mentoring (slice #6l, C_3): the mentor declares whose growth they
// ---- nurture; the mentee's accepted settle pays the mentor's share. The
// ---- orientation panel's twin (members pick count 1 → review); the
// ---- single-mentor read screens the candidates, so an already-mentored
// ---- member leaves every mentor's list.
const mentoringSeq = ref(0);
const mentoringOptions = computed(() => {
  void ds.tick;
  if (!ds.dao || !ds.username) return [];
  return ds.dao.eligibleMentees(ds.members);
});
// The visible dead-end: distinguish "the DAO is young" from "everyone is
// already mentored" — an honest line for each.
const mentoringDeadEnd = computed(() => {
  void ds.tick;
  const others = ds.members.filter((m) => m !== ds.username).length;
  if (others === 0) return 'No other members yet — mentees appear here as members join.';
  return 'No eligible mentees right now — every other member is already mentored.';
});
const mentoringFlow = computed<FlowDefinition>(() => ({
  id: 'mentoring',
  title: 'Declare mentoring',
  steps: [
    {
      kind: 'members', id: 'mentee', title: 'Who do you nurture?',
      options: mentoringOptions.value, count: 1,
    },
    { kind: 'review' },
  ],
  reviewSummary: (a: FlowAnswers) => [`Nurturing: ${(a.mentee ?? '').trim()}`],
  submit: async (a: FlowAnswers) => {
    const ok = await ds.declareMentoring((a.mentee ?? '').trim());
    if (!ok) throw new Error('The mentoring declaration did not record — check the message below the page.');
  },
}));
function onMentoringClosed() {
  mentoringSeq.value += 1;
}
</script>

<style scoped>
.cols { display: grid; grid-template-columns: 1fr; gap: var(--space-6); }
@media (min-width: 900px) { .cols { grid-template-columns: 1fr 1fr; } .cols .panel:nth-child(n+3) { grid-column: 1 / -1; } }
.cols > :deep(.panel) { min-height: min-content; }
.member-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
.member-item {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-3);
  padding: var(--space-3) var(--space-4); background: var(--glass);
  border: 1px solid var(--line); border-radius: var(--radius); font-size: .875rem;
}
.member-item__name { font-family: var(--font-mono); color: var(--ink); }
.member-item__badge {
  font-family: var(--font-mono); font-size: .7rem; letter-spacing: .08em;
  color: var(--jade); border: 1px solid rgba(95, 208, 160, .5);
  border-radius: 100px; padding: var(--space-1) var(--space-2);
}
.rct-badge {
  font-family: var(--font-mono); font-size: .72rem; font-weight: 500;
  color: var(--amber); border: 1px solid rgba(232, 168, 76, .5);
  border-radius: 100px; padding: .1rem var(--space-2);
}
.custodian-list { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.remove-controls { display: flex; flex-direction: column; gap: var(--space-2); }
.member-item__tokens { font-family: var(--font-mono); font-size: .78rem; color: var(--amber); white-space: nowrap; }
.orientation { max-width: 640px; }
</style>
