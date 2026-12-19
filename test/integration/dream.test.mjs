import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, LiveDoc } from '@earendil-works/pi-durable';
import { dreams as fromSubpath } from '../../dist/dream.js';
import { DREAM, dreamPrompt, dreamRequest, dreams, NOTE_LENGTH } from '../../dist/index.js';
import { context, gate, MINUTE, rig, settle, until } from './rig.mjs';

const MODEL = { provider: 'faux', modelId: 'faux-1' };
const FILE = 'MEMORY.md';

function writer() {
  const writes = [];
  const tool = defineTool({
    name: 'write',
    description: 'Writes a file',
    parameters: {
      type: 'object',
      properties: { file: { type: 'string' }, text: { type: 'string' } },
      required: ['file'],
    },
    async execute(args) {
      writes.push(args);
      return { output: [{ type: 'text', text: `wrote ${args.file}` }] };
    },
  });
  return { writes, extension: defineExtension({ name: 'test-writer', tools: [tool] }) };
}

function dreamer(options = {}) {
  const prompts = [];
  const extra = dreams({
    agent: () => ({ model: MODEL }),
    prompt: (dream) => {
      prompts.push(dream);
      return `Dream ${dream.id} of ${dream.input.file}`;
    },
    pin: (call, dream) =>
      call.name !== 'write' ||
      call.arguments.file === dream.input.file ||
      `Only ${dream.input.file} can be written here.`,
    ...options,
  });
  return { extra, prompts };
}

function writes(r, file) {
  return () =>
    fauxAssistantMessage([fauxToolCall('write', { file, text: 'merged' })], {
      stopReason: 'toolUse',
      timestamp: r.time.now,
    });
}

async function settled(extra, harness, id) {
  return until(async () => {
    const state = await extra.state(harness, id, context);
    return state.state === 'settled' ? state : undefined;
  });
}

async function results(harness, conversationId) {
  const conversation = await harness.conversation(conversationId, context);
  const view = await conversation.context(context);
  return view.entries
    .filter((entry) => entry.kind === 'pi.tool-result')
    .map((entry) => entry.model[0].content.map((part) => part.text).join(''));
}

async function firstInput(harness, conversationId) {
  const conversation = await harness.conversation(conversationId, context);
  const view = await conversation.context(context);
  return view.entries.find((entry) => entry.kind === 'pi.user').model[0].content;
}

test('a dream runs once, in a conversation of its own, and its closing words are its note', async () => {
  const r = rig();
  const w = writer();
  const { extra, prompts } = dreamer({ now: () => r.time.now });
  const { harness, root } = await r.open([w.extension, extra.extension]);
  assert.equal(extra.name, DREAM);
  assert.equal(fromSubpath, dreams);
  assert.deepEqual(await extra.state(harness, '7', context), { state: 'unknown' });
  r.faux.setResponses([writes(r, FILE), r.say('  Merged two entries into one.  ')]);
  const started = await extra.start(harness, { id: '7', input: { file: FILE } }, context);
  assert.equal(started.accepted, true);
  assert.notEqual(started.conversationId, root.id);
  const { conversationId } = started;
  assert.deepEqual(await settled(extra, harness, '7'), {
    state: 'settled',
    conversationId,
    status: 'done',
    note: 'Merged two entries into one.',
  });
  assert.deepEqual(w.writes, [{ file: FILE, text: 'merged' }]);
  assert.deepEqual(prompts, [{ id: '7', input: { file: FILE } }]);
  assert.equal(await firstInput(harness, conversationId), `Dream 7 of ${FILE}`);
  const request = await harness.commit(
    (tx) => tx.submissionByRequest(conversationId, dreamRequest('7')),
    context
  );
  assert.equal(request.requestId, 'dream:7');
  assert.deepEqual(await extra.start(harness, { id: '7', input: { file: 'other' } }, context), {
    conversationId,
    accepted: false,
  });
  assert.equal(prompts.length, 1);
  assert.deepEqual(await extra.of(harness, conversationId, context), {
    id: '7',
    input: { file: FILE },
    conversationId,
    started: r.time.now,
  });
  assert.equal(await extra.of(harness, root.id, context), undefined);
  r.faux.appendResponses([r.say('Nothing to merge.')]);
  const next = await extra.start(harness, { id: '8', input: { file: FILE } }, context);
  assert.notEqual(next.conversationId, conversationId);
  assert.equal((await settled(extra, harness, '8')).note, 'Nothing to merge.');
  await harness.close(context);
});

test('the pin refuses what the host says, only in a dream', async () => {
  const r = rig();
  const w = writer();
  const { extra } = dreamer();
  const strict = dreams({
    name: 'strict-dream',
    agent: () => ({ model: MODEL }),
    prompt: () => 'Dream strictly',
    pin: (call) => call.name !== 'write',
  });
  const { harness, root } = await r.open([w.extension, extra.extension, strict.extension]);
  r.faux.setResponses([writes(r, 'other.md'), writes(r, FILE), r.say('Done.')]);
  const { conversationId } = await extra.start(
    harness,
    { id: 'pinned', input: { file: FILE } },
    context
  );
  await settled(extra, harness, 'pinned');
  const [refused, wrote] = await results(harness, conversationId);
  assert.match(refused, /Only MEMORY\.md can be written here\./);
  assert.match(wrote, /wrote MEMORY\.md/);
  r.faux.appendResponses([writes(r, FILE), r.say('Could not.')]);
  const blocked = await strict.start(harness, { id: 'x' }, context);
  assert.equal(strict.name, 'strict-dream');
  await settled(strict, harness, 'x');
  const [message] = await results(harness, blocked.conversationId);
  assert.match(message, /write cannot run in this dream: it writes only what the dream is about\./);
  r.faux.appendResponses([writes(r, 'anything.md'), r.say('Wrote it.')]);
  await (await root.submit({ type: 'input', content: 'write anything' }, context)).wait(context);
  assert.deepEqual(
    w.writes.map((args) => args.file),
    [FILE, 'anything.md']
  );
  await harness.close(context);
});

test('without a pin a dream writes anything, and without an agent it has no model', async () => {
  const r = rig();
  const w = writer();
  const open = dreams({ prompt: () => 'Dream openly', agent: () => ({ model: MODEL }) });
  const bare = dreams({ name: 'bare-dream', prompt: () => 'Dream without a model' });
  assert.equal(open.extension.hooks?.length ?? 0, 0);
  const { harness } = await r.open([w.extension, open.extension, bare.extension]);
  r.faux.setResponses([writes(r, 'anything.md'), r.say('Done.')]);
  await open.start(harness, { id: 'open' }, context);
  await settled(open, harness, 'open');
  assert.deepEqual(w.writes, [{ file: 'anything.md', text: 'merged' }]);
  const { conversationId } = await bare.start(harness, { id: 'bare' }, context);
  const state = await settled(bare, harness, 'bare');
  assert.deepEqual(state, {
    state: 'settled',
    conversationId,
    status: 'unanswered',
    reason: state.reason,
    note: null,
  });
  assert.equal(typeof state.reason, 'string');
  await harness.close(context);
});

test('a dream is queued behind its conversation, running while it works, parked while it sleeps', async () => {
  const r = rig();
  const { extra } = dreamer({ pin: undefined });
  const { harness } = await r.open([extra.extension]);
  const busy = await harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: MODEL } },
    context
  );
  r.hold.tool = gate();
  r.faux.setResponses([r.call('block'), r.say('blocked'), r.call('park')]);
  const first = await busy.submit({ type: 'input', content: 'hold on' }, context);
  await until(async () =>
    (await harness.snapshot(LiveDoc, busy.id, context))?.tools?.some(
      (slot) => slot.status === 'running'
    )
  );
  await extra.record(harness, { id: 'q', conversationId: busy.id, input: { file: FILE } }, context);
  assert.deepEqual(await extra.state(harness, 'q', context), { state: 'unknown' });
  assert.equal(
    (await extra.start(harness, { id: 'q', input: { file: FILE } }, context)).conversationId,
    busy.id
  );
  assert.deepEqual(await extra.state(harness, 'q', context), {
    state: 'queued',
    conversationId: busy.id,
  });
  r.hold.tool.open();
  await first.wait(context);
  await until(async () =>
    (await harness.snapshot(LiveDoc, busy.id, context))?.tools?.some(
      (slot) => slot.status === 'sleeping'
    )
  );
  assert.deepEqual(await extra.state(harness, 'q', context), {
    state: 'parked',
    conversationId: busy.id,
  });
  r.hold.tool = gate();
  r.faux.appendResponses([r.call('block'), r.say('held')]);
  const { conversationId } = await extra.start(
    harness,
    { id: 'r', input: { file: FILE } },
    context
  );
  await until(async () =>
    (await harness.snapshot(LiveDoc, conversationId, context))?.tools?.some(
      (slot) => slot.status === 'running'
    )
  );
  assert.deepEqual(await extra.state(harness, 'r', context), { state: 'running', conversationId });
  r.hold.tool.open();
  assert.equal((await settled(extra, harness, 'r')).note, 'held');
  r.faux.appendResponses([r.say('woke')]);
  r.time.now += 1000 * MINUTE;
  harness.resume();
  assert.equal((await settled(extra, harness, 'q')).note, 'woke');
  await harness.close(context);
});

test('an aborted dream settles unanswered, and a long note is cut', async () => {
  const r = rig();
  const { extra } = dreamer({ noteLength: 12 });
  const { harness } = await r.open([extra.extension]);
  r.hold.tool = gate();
  r.faux.setResponses([r.call('block')]);
  const { conversationId } = await extra.start(
    harness,
    { id: 'a', input: { file: FILE } },
    context
  );
  await until(async () => (await extra.state(harness, 'a', context)).state === 'running');
  const conversation = await harness.conversation(conversationId, context);
  const aborting = conversation.abort(context);
  r.hold.tool.open();
  await aborting;
  assert.deepEqual(await settled(extra, harness, 'a'), {
    state: 'settled',
    conversationId,
    status: 'unanswered',
    reason: 'aborted',
    note: null,
  });
  r.faux.appendResponses([r.say('Merged the two pages about the purge into one.')]);
  await extra.start(harness, { id: 'b', input: { file: FILE } }, context);
  assert.equal((await settled(extra, harness, 'b')).note, 'Merged the t');
  r.faux.appendResponses([r.say('   ')]);
  await extra.start(harness, { id: 'c', input: { file: FILE } }, context);
  assert.equal((await settled(extra, harness, 'c')).note, null);
  r.faux.appendResponses([
    () => fauxAssistantMessage([fauxThinking('which ones'), fauxText('Moved one.')]),
  ]);
  await extra.start(harness, { id: 'd', input: { file: FILE } }, context);
  assert.equal((await settled(extra, harness, 'd')).note, 'Moved one.');
  assert.equal(NOTE_LENGTH, 2000);
  await harness.close(context);
});

test('two starts at once make one dream', async () => {
  const r = rig();
  const { extra } = dreamer();
  const { harness } = await r.open([extra.extension]);
  r.faux.setResponses([r.say('Once.'), r.say('Twice.')]);
  const both = await Promise.all([
    extra.start(harness, { id: 'once', input: { file: FILE } }, context),
    extra.start(harness, { id: 'once', input: { file: FILE } }, context),
  ]);
  assert.equal(both[0].conversationId, both[1].conversationId);
  assert.equal((await settled(extra, harness, 'once')).note, 'Once.');
  await settle(harness);
  assert.equal(r.faux.getPendingResponseCount(), 1);
  await harness.close(context);
});

test('a host makes and submits a dream its own way', async () => {
  const r = rig();
  const made = [];
  const submitted = [];
  let harness;
  const { extra } = dreamer({
    agent: undefined,
    now: () => 42,
    async create(init, dream, ctx) {
      made.push(dream);
      const conversation = await harness.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: MODEL }, init },
        ctx
      );
      return conversation.id;
    },
    async submit(conversation, submission, ctx) {
      submitted.push(submission);
      return conversation.submit({ ...submission, whenBusy: 'followUp' }, ctx);
    },
  });
  ({ harness } = await r.open([extra.extension]));
  r.faux.setResponses([r.say('Mine.')]);
  const { conversationId } = await extra.start(
    harness,
    { id: 'h', input: { file: FILE } },
    context
  );
  assert.equal((await settled(extra, harness, 'h')).note, 'Mine.');
  assert.deepEqual(made, [{ id: 'h', input: { file: FILE } }]);
  assert.deepEqual(submitted, [
    { type: 'input', content: `Dream h of ${FILE}`, requestId: 'dream:h' },
  ]);
  assert.equal((await extra.of(harness, conversationId, context)).started, 42);
  await harness.close(context);
});

test('a failed creation fails the start, and a dream whose conversation is gone says so', async () => {
  const r = rig();
  const { extra } = dreamer({
    create: async () => {
      throw new Error('no room');
    },
  });
  const { harness } = await r.open([extra.extension]);
  await assert.rejects(extra.start(harness, { id: 'f' }, context), /no room/);
  assert.deepEqual(await extra.state(harness, 'f', context), { state: 'unknown' });
  const other = dreamer();
  r.faux.setResponses([r.say('Here.')]);
  await other.extra.start(harness, { id: 'g', input: { file: FILE } }, context);
  await settled(other.extra, harness, 'g');
  const forgetful = new Proxy(harness, {
    get(target, key) {
      if (key === 'conversation') return async () => undefined;
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await assert.rejects(
    other.extra.start(forgetful, { id: 'g', input: { file: FILE } }, context),
    /Dream g's conversation \d+ is gone/
  );
  await harness.close(context);
});

test('record keeps a conversation the host made before', async () => {
  const r = rig();
  const { extra } = dreamer({ now: () => r.time.now });
  const { harness, root } = await r.open([extra.extension]);
  const before = await harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: MODEL } },
    context
  );
  const recorded = await extra.record(
    harness,
    { id: 'old', conversationId: before.id, input: { file: FILE } },
    context
  );
  assert.deepEqual(recorded, {
    id: 'old',
    input: { file: FILE },
    conversationId: before.id,
    started: r.time.now,
  });
  r.time.now += MINUTE;
  assert.deepEqual(
    await extra.record(harness, { id: 'old', conversationId: before.id }, context),
    recorded
  );
  assert.deepEqual(await extra.state(harness, 'old', context), { state: 'unknown' });
  r.faux.setResponses([r.say('Adopted.')]);
  assert.deepEqual(await extra.start(harness, { id: 'old' }, context), {
    conversationId: before.id,
    accepted: true,
  });
  assert.equal((await settled(extra, harness, 'old')).note, 'Adopted.');
  await assert.rejects(
    extra.record(harness, { id: 'old', conversationId: root.id }, context),
    /Dream old is conversation \d+'s/
  );
  await assert.rejects(
    extra.record(harness, { id: 'new', conversationId: before.id }, context),
    /Conversation \d+ is dream old's/
  );
  await assert.rejects(
    extra.record(harness, { id: 'none', conversationId: 999 }, context),
    /There is no conversation 999/
  );
  const bare = await extra.record(harness, { id: 'bare', conversationId: root.id }, context);
  assert.deepEqual(bare.input, {});
  await harness.close(context);
});

test('dreams survive a restart', async () => {
  const r = rig();
  const w = writer();
  const first = dreamer();
  const opened = await r.open([w.extension, first.extra.extension]);
  r.faux.setResponses([r.say('Before.')]);
  const { conversationId } = await first.extra.start(
    opened.harness,
    { id: 's', input: { file: FILE } },
    context
  );
  await settled(first.extra, opened.harness, 's');
  await opened.harness.close(context);
  const second = dreamer();
  const { harness } = await r.open([w.extension, second.extra.extension]);
  assert.equal((await second.extra.state(harness, 's', context)).note, 'Before.');
  assert.equal((await second.extra.of(harness, conversationId, context)).id, 's');
  r.faux.appendResponses([writes(r, 'elsewhere.md'), r.say('Refused.')]);
  const conversation = await harness.conversation(conversationId, context);
  await (await conversation.submit({ type: 'input', content: 'again' }, context)).wait(context);
  const [refused] = await results(harness, conversationId);
  assert.match(refused, /Only MEMORY\.md can be written here\./);
  assert.deepEqual(w.writes, []);
  await harness.close(context);
});

test('a dream needs a string id', async () => {
  const r = rig();
  const { extra } = dreamer();
  const { harness } = await r.open([extra.extension]);
  await assert.rejects(extra.start(harness, { id: '' }, context), TypeError);
  await assert.rejects(extra.state(harness, 5, context), /non-empty string id/);
  await harness.close(context);
});

test('any non-empty string is an id, also one an object has', async () => {
  const r = rig();
  const { extra } = dreamer();
  const { harness } = await r.open([extra.extension]);
  r.faux.setResponses([r.say('First.')]);
  await extra.start(harness, { id: 'plain', input: { file: FILE } }, context);
  await settled(extra, harness, 'plain');
  for (const id of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    assert.deepEqual(await extra.state(harness, id, context), { state: 'unknown' });
    r.faux.appendResponses([r.say(`Dreamt ${id}.`)]);
    const { conversationId } = await extra.start(harness, { id, input: { file: FILE } }, context);
    assert.equal((await settled(extra, harness, id)).note, `Dreamt ${id}.`);
    assert.equal((await extra.of(harness, conversationId, context)).id, id);
  }
  assert.equal((await extra.state(harness, 'plain', context)).note, 'First.');
  await harness.close(context);
});

test('a recorded dream may have an id an object has, and keeps it across a restart', async () => {
  const r = rig();
  const w = writer();
  const first = dreamer({ now: () => r.time.now });
  const opened = await r.open([w.extension, first.extra.extension]);
  const made = () =>
    opened.harness.createConversation(
      { ownership: { kind: 'ownerless' }, agent: { model: MODEL } },
      context
    );
  const plain = await made();
  await first.extra.record(
    opened.harness,
    { id: 'plain', conversationId: plain.id, input: { file: FILE } },
    context
  );
  const ids = ['toString', '__proto__', 'constructor', 'hasOwnProperty'];
  const kept = new Map();
  for (const id of ids) {
    const conversation = await made();
    kept.set(id, conversation.id);
    assert.deepEqual(
      await first.extra.record(
        opened.harness,
        { id, conversationId: conversation.id, input: { file: id } },
        context
      ),
      { id, input: { file: id }, conversationId: conversation.id, started: r.time.now }
    );
    assert.deepEqual(await first.extra.state(opened.harness, id, context), { state: 'unknown' });
    await assert.rejects(
      first.extra.record(opened.harness, { id, conversationId: plain.id }, context),
      new RegExp(`Dream ${id} is conversation ${conversation.id}'s`)
    );
  }
  await opened.harness.close(context);
  const second = dreamer();
  const { harness } = await r.open([w.extension, second.extra.extension]);
  for (const id of ids) {
    assert.equal((await second.extra.of(harness, kept.get(id), context)).id, id);
    r.faux.appendResponses([writes(r, 'elsewhere.md'), r.say(`Dreamt ${id}.`)]);
    assert.deepEqual(await second.extra.start(harness, { id }, context), {
      conversationId: kept.get(id),
      accepted: true,
    });
    assert.equal((await settled(second.extra, harness, id)).note, `Dreamt ${id}.`);
    assert.deepEqual(second.prompts.at(-1), { id, input: { file: id } });
    const [refused] = await results(harness, kept.get(id));
    assert.match(refused, new RegExp(`Only ${id} can be written here\\.`));
  }
  assert.deepEqual(w.writes, []);
  assert.equal((await second.extra.of(harness, plain.id, context)).id, 'plain');
  await harness.close(context);
});

test('the prompt orients, finds overlap, consolidates and prunes', () => {
  assert.equal(
    dreamPrompt({
      opening: 'It is 2026-12-07, and nothing happened for eight hours: time to dream.',
      target: FILE,
      about: 'your memory',
    }),
    'It is 2026-12-07, and nothing happened for eight hours: time to dream. Review MEMORY.md, your memory, and make it a more concise picture of what we know, without losing anything that is known. MEMORY.md is the only thing you can write here; nobody waits for an answer.\n\n' +
      '1. Orient: read MEMORY.md whole.\n' +
      '2. Look for overlap: entries about the same thing (a person, a project, a decision) under different names or in different places; facts repeated across entries; entries that contradict each other; and entries filed in the wrong place. Read the candidates before you change them.\n' +
      '3. Consolidate: merge each set of duplicates into one entry, where it belongs, and remove the others. Keep every source and detail of what you merge. Where entries disagree, keep what the newest dated source says and note the older claim as superseded, with its date; where you cannot tell which is right, keep both and say so. Turn relative dates ("last week") into dates where the source shows when it was said. Split an entry that is about unrelated things.\n' +
      '4. Prune: say once what an entry says twice; leave out nothing that is said once.\n\n' +
      'Do not add anything MEMORY.md does not already say, and look nothing up elsewhere. If MEMORY.md is concise already, change nothing. End with one to three sentences: what you merged, moved and removed.'
  );
  const plural = (unit) =>
    /facts repeated across (\w+);/.exec(
      dreamPrompt({ opening: 'D.', target: 'T', about: 'A', unit })
    )[1];
  assert.deepEqual(['key', 'survey', 'story', 'entry'].map(plural), [
    'keys',
    'surveys',
    'stories',
    'entries',
  ]);
  const concept = dreamPrompt({
    opening: 'Dream.',
    target: 'kb',
    about: 'the base',
    unit: 'concept',
  });
  assert.match(concept, /facts repeated across concepts;/);
  assert.match(concept, /Split a concept that/);
  assert.match(concept, /say once what a concept says twice/);
  assert.equal(
    dreamPrompt({
      opening: 'O.',
      target: 'T',
      about: 'A',
      units: 'U',
      review: 'R.',
      only: 'N.',
      orient: 'o.',
      overlap: 'v.',
      consolidate: 'c.',
      prune: 'p.',
      rules: 'X.',
      close: 'E.',
    }),
    'O. R. N.\n\n1. Orient: o.\n2. Look for overlap: v.\n3. Consolidate: c.\n4. Prune: p.\n\nX. E.'
  );
});
