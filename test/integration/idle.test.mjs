import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineExtension } from '@earendil-works/pi-durable';
import { idleWatch } from '../../dist/idle.js';
import { advance, ask, context, MINUTE, rig, settle } from './rig.mjs';

const IDLE = 30 * MINUTE;

function watcher(options = {}) {
  const wakes = [];
  const watch = idleWatch({
    name: 'test.idle',
    idleMs: options.idleMs ?? (() => IDLE),
    now: options.now,
    async onIdle(wake, ctx) {
      wakes.push({
        conversationId: wake.conversationId,
        input: wake.input,
        since: wake.since,
        now: wake.now,
        first: wake.first,
      });
      await options.onIdle?.(wake, ctx);
    },
  });
  return { watch, wakes };
}

async function quiet(r, extensions) {
  const opened = await r.open(extensions);
  r.faux.setResponses([r.say('hello')]);
  await ask(opened.root, 'hi');
  return opened;
}

test('a quiet conversation wakes once its idle time has passed, then every idle time with first false', async () => {
  const r = rig();
  const { watch, wakes } = watcher();
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  const since = r.time.now;
  await harness.commit((tx) => watch.watch(tx, root.id, { who: 'root' }), context);
  await settle(harness);
  assert.deepEqual(harness.wake(), { active: false, at: since + IDLE });
  await advance(r, harness, IDLE - 1);
  assert.equal(wakes.length, 0);
  await advance(r, harness, 1);
  assert.deepEqual(wakes, [
    { conversationId: root.id, input: { who: 'root' }, since, now: since + IDLE, first: true },
  ]);
  await advance(r, harness, IDLE);
  assert.equal(wakes.length, 2);
  assert.equal(wakes[1].first, false);
  assert.equal(wakes[1].since, since);
  await harness.close(context);
});

test('a new message re-arms the watch', async () => {
  const r = rig();
  const { watch, wakes } = watcher();
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  await harness.commit((tx) => watch.watch(tx, root.id), context);
  await settle(harness);
  r.time.now += IDLE / 2;
  r.faux.appendResponses([r.say('again')]);
  await ask(root, 'more');
  const since = r.time.now;
  await advance(r, harness, IDLE / 2);
  assert.equal(wakes.length, 0);
  assert.deepEqual(harness.wake(), { active: false, at: since + IDLE });
  await advance(r, harness, IDLE / 2);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].since, since);
  assert.equal(wakes[0].first, true);
  await harness.close(context);
});

test('watch keeps one task per conversation', async () => {
  const r = rig();
  const { watch } = watcher();
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  const first = await harness.commit((tx) => watch.watch(tx, root.id), context);
  const second = await harness.commit((tx) => watch.watch(tx, root.id), context);
  assert.equal(second, first);
  assert.deepEqual((await harness.snapshot(watch.doc, context)).tasks, {
    [root.id]: Number(first),
  });
  await harness.close(context);
});

test('the sleep survives a restart', async () => {
  const r = rig();
  const before = watcher();
  const { harness, root } = await quiet(r, [defineFor(before.watch)]);
  const since = r.time.now;
  await harness.commit((tx) => before.watch.watch(tx, root.id), context);
  await settle(harness);
  await harness.close(context);
  const after = watcher();
  const reopened = await r.open([defineFor(after.watch)]);
  await advance(r, reopened.harness, IDLE);
  assert.equal(before.wakes.length, 0);
  assert.deepEqual(after.wakes, [
    { conversationId: root.id, input: {}, since, now: since + IDLE, first: true },
  ]);
  await reopened.harness.close(context);
});

test('an idle time of undefined stops the watch and frees its slot', async () => {
  const r = rig();
  let on = true;
  const { watch, wakes } = watcher({ idleMs: () => (on ? IDLE : undefined) });
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  const id = await harness.commit((tx) => watch.watch(tx, root.id), context);
  await settle(harness);
  on = false;
  await advance(r, harness, IDLE);
  assert.equal(wakes.length, 0);
  assert.equal((await harness.getTask(id, context)).state.status, 'terminal');
  assert.deepEqual((await harness.snapshot(watch.doc, context)).tasks, {});
  on = true;
  const next = await harness.commit((tx) => watch.watch(tx, root.id), context);
  assert.notEqual(next, id);
  await harness.close(context);
});

test('a failing onIdle is reported and the watch keeps going', async () => {
  const r = rig();
  const { watch, wakes } = watcher({
    onIdle: () => {
      throw new Error('boom');
    },
  });
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  await harness.commit((tx) => watch.watch(tx, root.id), context);
  await settle(harness);
  await advance(r, harness, IDLE);
  await advance(r, harness, IDLE);
  assert.equal(wakes.length, 2);
  assert.ok(
    r.reports.some((report) => String(report.error?.message ?? report.error).includes('boom'))
  );
  await harness.close(context);
});

test('aborting the watch frees its slot', async () => {
  const r = rig();
  const { watch } = watcher();
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  const id = await harness.commit((tx) => watch.watch(tx, root.id), context);
  await settle(harness);
  await harness.abortTask(id, context);
  await settle(harness);
  const record = await harness.getTask(id, context);
  assert.deepEqual(record.state.outcome, { status: 'aborted' });
  assert.deepEqual((await harness.snapshot(watch.doc, context)).tasks, {});
  await harness.close(context);
});

test('a watch that ends leaves a slot another task holds', async () => {
  const r = rig();
  const { watch } = watcher();
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  const id = await harness.commit((tx) => watch.watch(tx, root.id), context);
  await settle(harness);
  await harness.commit(async (tx) => {
    (await tx.doc(watch.doc)).tasks[String(root.id)] = Number(id) + 1000;
  }, context);
  await harness.abortTask(id, context);
  await settle(harness);
  assert.deepEqual((await harness.snapshot(watch.doc, context)).tasks, {
    [String(root.id)]: Number(id) + 1000,
  });
  await harness.close(context);
});

test('aborting the watch while onIdle runs stops it without a report', async () => {
  const r = rig();
  const box = {};
  const { watch, wakes } = watcher({
    onIdle: async (wake) => {
      box.aborted = box.harness.abortTask(box.id, context);
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error(`cut ${wake.conversationId}`);
    },
  });
  const { harness, root } = await quiet(r, [defineFor(watch)]);
  box.harness = harness;
  box.id = await harness.commit((tx) => watch.watch(tx, root.id), context);
  await settle(harness);
  await advance(r, harness, IDLE);
  await box.aborted;
  assert.equal(wakes.length, 1);
  assert.deepEqual((await harness.getTask(box.id, context)).state.outcome, { status: 'aborted' });
  assert.deepEqual((await harness.snapshot(watch.doc, context)).tasks, {});
  assert.ok(
    !r.reports.some((report) => String(report.error?.message ?? report.error).startsWith('cut'))
  );
  await harness.close(context);
});

test('a conversation without messages starts its idle clock when first watched', async () => {
  const r = rig();
  const durable = watcher();
  const external = watcher({ now: () => r.time.now });
  const { harness, root } = await r.open([defineFor(durable.watch)]);
  r.time.now += MINUTE;
  const since = r.time.now;
  assert.equal(await external.watch.arm(harness, root.id, context), since + IDLE);
  await harness.commit((tx) => durable.watch.watch(tx, root.id), context);
  harness.resume();
  await settle(harness);
  assert.deepEqual(harness.wake(), { active: false, at: since + IDLE });
  await harness.close(context);
});

test('arm and fire wake on the host clock: early, on time, twice and late', async () => {
  const r = rig();
  const { watch, wakes } = watcher({ now: () => r.time.now });
  const { harness, root } = await quiet(r, []);
  const since = r.time.now;
  const due = await watch.arm(harness, root.id, context);
  assert.equal(due, since + IDLE);
  assert.equal(await watch.arm(harness, root.id, context), due);
  r.time.now = due - 1;
  assert.deepEqual(await watch.fire(harness, root.id, context), { status: 'early', due });
  assert.equal(wakes.length, 0);
  r.time.now = due;
  assert.deepEqual(await watch.fire(harness, root.id, context, { who: 'host' }), {
    status: 'fired',
    first: true,
    due: due + IDLE,
  });
  assert.deepEqual(wakes, [
    { conversationId: root.id, input: { who: 'host' }, since, now: due, first: true },
  ]);
  assert.deepEqual(await watch.fire(harness, root.id, context), {
    status: 'early',
    due: due + IDLE,
  });
  assert.equal(wakes.length, 1);
  r.time.now = due + 5 * IDLE;
  assert.deepEqual(await watch.fire(harness, root.id, context), {
    status: 'fired',
    first: false,
    due: due + 6 * IDLE,
  });
  assert.equal(wakes.length, 2);
  r.faux.appendResponses([r.say('again')]);
  await ask(root, 'more');
  assert.equal(await watch.arm(harness, root.id, context), r.time.now + IDLE);
  await harness.close(context);
});

test('arm and fire stop when the idle time is undefined or the conversation is gone', async () => {
  const r = rig();
  let on = true;
  const { watch, wakes } = watcher({
    idleMs: () => (on ? IDLE : undefined),
    now: () => r.time.now,
  });
  const { harness, root } = await quiet(r, []);
  await watch.arm(harness, root.id, context);
  on = false;
  assert.equal(await watch.arm(harness, root.id, context), undefined);
  r.time.now += IDLE;
  assert.deepEqual(await watch.fire(harness, root.id, context), { status: 'stopped' });
  assert.equal((await harness.snapshot(watch.doc, context)).watches?.[root.id], undefined);
  on = true;
  assert.deepEqual(await watch.fire(harness, 999, context), { status: 'stopped' });
  assert.equal(wakes.length, 0);
  await harness.close(context);
});

test('an entry without model messages is no activity', async () => {
  const r = rig();
  const { watch } = watcher({ now: () => r.time.now });
  const { harness, root } = await quiet(r, []);
  const since = r.time.now;
  r.time.now += MINUTE;
  const note = await root.submit(
    { type: 'write', entry: { kind: 'test.note', data: { seen: true } } },
    context
  );
  await note.wait(context);
  const untimed = await root.submit(
    {
      type: 'write',
      entry: { kind: 'test.untimed', model: [{ role: 'user', content: 'aside' }] },
    },
    context
  );
  await untimed.wait(context);
  assert.equal(await watch.arm(harness, root.id, context), since + IDLE);
  const off = idleWatch({ name: 'test.off', idleMs: () => undefined, onIdle: () => undefined });
  assert.deepEqual(await off.fire(harness, root.id, context), { status: 'stopped' });
  await harness.close(context);
});

test('arm and fire use the wall clock without a host clock', async () => {
  const r = rig({ start: Date.now() });
  const { watch } = watcher();
  const { harness, root } = await quiet(r, []);
  const early = await watch.fire(harness, root.id, context);
  assert.equal(early.status, 'early');
  assert.ok(early.due >= r.time.now + IDLE && early.due <= Date.now() + IDLE);
  assert.equal(await watch.arm(harness, root.id, context), early.due);
  await harness.close(context);
});

function defineFor(watch) {
  return defineExtension({ name: `${watch.name}-extension`, tasks: [watch.task] });
}
