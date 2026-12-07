import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMPACT_ON_IDLE, compactOnIdle, contextTokens } from '../../dist/index.js';
import {
  advance,
  ask,
  big,
  compactions,
  context,
  gate,
  live,
  MINUTE,
  rig,
  settle,
  until,
} from './rig.mjs';

const IDLE = 65 * MINUTE;

function compacter(options = {}) {
  const outcomes = [];
  const extra = compactOnIdle({
    enabled: true,
    idleMs: IDLE,
    minTokens: 100,
    ...options,
    onOutcome: (outcome) => {
      outcomes.push(outcome);
    },
  });
  return { extra, outcomes };
}

async function chatty(r, extensions) {
  const opened = await r.open(extensions);
  r.faux.setResponses([r.say('hello'), r.say('again')]);
  await ask(opened.root, big);
  r.time.now += MINUTE;
  await ask(opened.root, big);
  return opened;
}

async function watched(r, extra) {
  const opened = await chatty(r, [extra.extension]);
  await opened.harness.commit((tx) => extra.watch(tx, opened.root.id), context);
  await settle(opened.harness);
  return opened;
}

function tokensOf(view) {
  return view.entries.at(-1).model[0].usage.totalTokens;
}

test('an idle conversation is compacted once, and again only after new messages', async () => {
  const r = rig();
  const { extra, outcomes } = compacter({ instructions: 'keep the names' });
  const { harness, root } = await watched(r, extra);
  assert.equal(extra.name, COMPACT_ON_IDLE);
  const tokens = tokensOf(await root.context(context));
  r.faux.appendResponses([r.summary]);
  await advance(r, harness, IDLE - 1);
  assert.deepEqual(outcomes, []);
  await advance(r, harness, 1);
  assert.equal(outcomes.length, 1);
  const [outcome] = outcomes;
  assert.deepEqual(
    { ...outcome, taskId: undefined },
    {
      status: 'compacted',
      conversationId: root.id,
      tokens,
      taskId: undefined,
    }
  );
  const task = await harness.waitForTask(outcome.taskId, context);
  assert.equal(task.state.outcome.status, 'completed');
  await settle(harness);
  assert.equal(await compactions(root), 1);
  assert.equal(
    (await harness.getTask(outcome.taskId, context)).input.instructions,
    'keep the names'
  );
  await advance(r, harness, IDLE);
  await advance(r, harness, IDLE);
  assert.equal(outcomes.length, 1);
  r.faux.appendResponses([r.say('later'), r.summary]);
  await ask(root, big);
  await advance(r, harness, IDLE);
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[1].status, 'compacted');
  await harness.waitForTask(outcomes[1].taskId, context);
  await settle(harness);
  assert.equal(await compactions(root), 1);
  assert.equal((await root.context(context)).entries[0].model[0].timestamp, r.time.now);
  await harness.close(context);
});

test('a small context is skipped with its size', async () => {
  const r = rig();
  const { extra, outcomes } = compacter({ minTokens: async () => 1_000_000 });
  const { harness, root } = await watched(r, extra);
  const tokens = tokensOf(await root.context(context));
  await advance(r, harness, IDLE);
  assert.deepEqual(outcomes, [
    { status: 'skipped', conversationId: root.id, reason: 'small', tokens },
  ]);
  assert.equal(await compactions(root), 0);
  await harness.close(context);
});

test('a disabled conversation is skipped and settings see the conversation', async () => {
  const r = rig();
  const seen = [];
  const { extra, outcomes } = compacter({
    enabled: (conversationId) => {
      seen.push(conversationId);
      return false;
    },
  });
  const { harness, root } = await watched(r, extra);
  await advance(r, harness, IDLE);
  assert.deepEqual(outcomes, [{ status: 'skipped', conversationId: root.id, reason: 'disabled' }]);
  assert.deepEqual(seen, [root.id]);
  await harness.close(context);
});

test('an idle time of zero turns the watch off', async () => {
  const r = rig();
  const { extra, outcomes } = compacter({ idleMs: 0 });
  const { harness, root } = await chatty(r, [extra.extension]);
  const id = await harness.commit((tx) => extra.watch(tx, root.id), context);
  await settle(harness);
  assert.equal((await harness.getTask(id, context)).state.status, 'terminal');
  await advance(r, harness, IDLE);
  assert.deepEqual(outcomes, []);
  await harness.close(context);
});

test('a busy conversation is skipped, and compacted once it went quiet', async () => {
  const r = rig();
  const { extra, outcomes } = compacter();
  const { harness, root } = await watched(r, extra);
  r.hold.tool = gate();
  r.faux.appendResponses([r.call('block')]);
  const submission = await root.submit({ type: 'input', content: 'work' }, context);
  await until(async () =>
    (await live(harness, root))?.tools?.some((slot) => slot.status === 'running')
  );
  r.time.now += IDLE;
  harness.resume();
  await until(() => outcomes.length > 0);
  assert.deepEqual(outcomes, [{ status: 'skipped', conversationId: root.id, reason: 'busy' }]);
  r.faux.appendResponses([r.say('finished'), r.summary]);
  r.hold.tool.open();
  await submission.wait(context);
  await advance(r, harness, IDLE);
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[1].status, 'compacted');
  await harness.waitForTask(outcomes[1].taskId, context);
  await settle(harness);
  assert.equal(await compactions(root), 1);
  await harness.close(context);
});

test('a running compaction counts as busy', async () => {
  const r = rig();
  const { extra, outcomes } = compacter();
  const { harness, root } = await watched(r, extra);
  r.hold.summary = gate();
  r.faux.appendResponses([r.summary]);
  const conversation = await harness.conversation(root.id, context);
  const id = await conversation.compact(undefined, context);
  await until(async () => (await live(harness, root))?.compactions?.length);
  r.time.now += IDLE;
  harness.resume();
  await until(() => outcomes.length > 0);
  assert.deepEqual(outcomes, [{ status: 'skipped', conversationId: root.id, reason: 'busy' }]);
  r.hold.summary.open();
  await harness.waitForTask(id, context);
  await settle(harness);
  await harness.close(context);
});

test('a conversation waiting for its model is busy', async () => {
  const r = rig();
  const { extra, outcomes } = compacter();
  const { harness, root } = await watched(r, extra);
  r.hold.summary = gate();
  r.faux.appendResponses([r.summary]);
  const submission = await root.submit({ type: 'input', content: 'think hard' }, context);
  await until(async () => (await live(harness, root))?.run);
  r.time.now += IDLE;
  harness.resume();
  await until(() => outcomes.length > 0);
  assert.deepEqual(outcomes, [{ status: 'skipped', conversationId: root.id, reason: 'busy' }]);
  r.hold.summary.open();
  await submission.wait(context);
  await harness.close(context);
});

test('a conversation that never ran is small', async () => {
  const r = rig();
  const { extra, outcomes } = compacter({ now: () => r.time.now });
  const { harness, root } = await r.open([]);
  const due = await extra.arm(harness, root.id, context);
  r.time.now = due;
  assert.equal((await extra.fire(harness, root.id, context)).status, 'fired');
  assert.deepEqual(outcomes, [
    { status: 'skipped', conversationId: root.id, reason: 'small', tokens: 0 },
  ]);
  await harness.close(context);
});

test('a run parked on a long sleep is not busy', async () => {
  const r = rig();
  const { extra, outcomes } = compacter();
  const { harness, root } = await watched(r, extra);
  r.faux.appendResponses([r.call('park')]);
  await root.submit({ type: 'input', content: 'wait for it' }, context);
  await until(async () =>
    (await live(harness, root))?.tools?.some((slot) => slot.status === 'sleeping')
  );
  await settle(harness);
  r.faux.appendResponses([r.summary]);
  await advance(r, harness, IDLE);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'compacted');
  await harness.close(context);
});

test('the idle sleep survives a restart', async () => {
  const r = rig();
  const before = compacter();
  const { harness, root } = await watched(r, before.extra);
  await harness.close(context);
  const after = compacter();
  const reopened = await r.open([after.extra.extension]);
  r.faux.appendResponses([r.summary]);
  await advance(r, reopened.harness, IDLE);
  assert.equal(before.outcomes.length, 0);
  assert.equal(after.outcomes.length, 1);
  assert.equal(after.outcomes[0].status, 'compacted');
  await reopened.harness.waitForTask(after.outcomes[0].taskId, context);
  await settle(reopened.harness);
  assert.equal(reopened.root.id, root.id);
  assert.equal(await compactions(reopened.root), 1);
  await reopened.harness.close(context);
});

test('arm and fire compact once on a host timer, whether it fires early, late or twice', async () => {
  const r = rig();
  const { extra, outcomes } = compacter({ now: () => r.time.now });
  const { harness, root } = await chatty(r, []);
  const due = await extra.arm(harness, root.id, context);
  assert.equal(due, r.time.now + IDLE);
  r.time.now = due - MINUTE;
  assert.deepEqual(await extra.fire(harness, root.id, context), { status: 'early', due });
  assert.deepEqual(outcomes, []);
  r.faux.appendResponses([r.summary]);
  r.time.now = due + 3 * MINUTE;
  assert.deepEqual(await extra.fire(harness, root.id, context), {
    status: 'fired',
    first: true,
    due: r.time.now + IDLE,
  });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'compacted');
  assert.equal((await extra.fire(harness, root.id, context)).status, 'early');
  await harness.waitForTask(outcomes[0].taskId, context);
  await settle(harness);
  r.time.now += 3 * IDLE;
  assert.deepEqual(await extra.fire(harness, root.id, context), {
    status: 'fired',
    first: false,
    due: r.time.now + IDLE,
  });
  assert.equal(outcomes.length, 1);
  assert.equal(await compactions(root), 1);
  await harness.close(context);
});

test('the durable compaction matches Conversation.compact', async () => {
  async function observe(start, extensions = []) {
    const r = rig();
    const { harness, root } = await chatty(r, extensions);
    r.hold.summary = gate();
    r.faux.appendResponses([r.summary]);
    const id = await start(r, harness, root);
    const pending = await until(async () => (await live(harness, root))?.compactions);
    r.hold.summary.open();
    const {
      id: _id,
      conversationId,
      startedAt,
      endedAt,
      state,
      ...record
    } = await harness.waitForTask(id, context);
    await settle(harness);
    const view = await root.context(context);
    await harness.close(context);
    return {
      pending: pending.map((slot) => ({ ...slot, taskId: slot.taskId === id })),
      record,
      outcome: state.outcome.status,
      entries: view.entries.map((entry) => entry.kind),
      owner: conversationId === root.id,
    };
  }
  const manual = await observe(async (_r, harness, root) =>
    (await harness.conversation(root.id, context)).compact('keep it short', context)
  );
  const { extra, outcomes } = compacter({ instructions: () => 'keep it short' });
  const durable = await observe(
    async (r, harness, root) => {
      await harness.commit((tx) => extra.watch(tx, root.id), context);
      r.time.now += IDLE;
      harness.resume();
      await until(() => outcomes.length > 0);
      return outcomes[0].taskId;
    },
    [extra.extension]
  );
  assert.deepEqual(durable, manual);
  assert.equal(manual.pending.length, 1);
  assert.equal(manual.outcome, 'completed');
  assert.deepEqual(manual.entries, ['pi.compaction', 'pi.user', 'pi.assistant']);
});

test('contextTokens reads the newest answer after the compaction head', () => {
  const answer = (timestamp, totalTokens) => ({
    kind: 'pi.assistant',
    model: [{ timestamp, usage: { totalTokens } }],
  });
  const head = (timestamp) => ({ kind: 'pi.compaction', model: [{ timestamp }] });
  assert.equal(contextTokens([]), 0);
  assert.equal(contextTokens([{ kind: 'pi.user', model: [{ timestamp: 1 }] }]), 0);
  assert.equal(contextTokens([answer(1, 10), answer(2, 20)]), 20);
  assert.equal(
    contextTokens([answer(1, 10), { kind: 'pi.assistant', model: [{ timestamp: 3 }] }]),
    10
  );
  assert.equal(contextTokens([head(5), answer(4, 30)]), 0);
  assert.equal(contextTokens([head(5), answer(6, 30)]), 30);
  assert.equal(
    contextTokens([head('1970-01-01T00:00:00.005Z'), answer('1970-01-01T00:00:00.006Z', 40)]),
    40
  );
  assert.equal(contextTokens([answer(1, 'many')]), 0);
  assert.equal(contextTokens([{ kind: 'pi.compaction' }, answer(undefined, 7)]), 0);
  assert.equal(contextTokens([head('not a date'), answer(1, 9)]), 9);
});
