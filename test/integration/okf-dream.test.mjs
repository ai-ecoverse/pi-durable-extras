import assert from 'node:assert/strict';
import { test } from 'node:test';
import { okfDreamPrompt as fromSubpath } from '../../dist/dream.js';
import { dreamPrompt, dreams, okfDreamPrompt } from '../../dist/index.js';
import { context, rig, until } from './rig.mjs';

const TOOLS = {
  list: '`okf list`',
  read: '`okf show <id>`',
  search: '`okf search --text <name>`',
  backlinks: '`okf backlinks <id>`',
  orphans: '`okf graph`: no inbound edges',
};

test("the preset consolidates an OKF bundle, in the host's words", () => {
  assert.equal(fromSubpath, okfDreamPrompt);
  assert.equal(
    okfDreamPrompt({
      opening: 'It is 2026-12-07: time to dream.',
      target: 'kb',
      about: "the team's knowledge base",
      tools: TOOLS,
    }),
    "It is 2026-12-07: time to dream. Review kb, the team's knowledge base, and make it a more concise picture of what we know, without losing anything that is known. It is an Open Knowledge Format (OKF) bundle: one concept per markdown file, its frontmatter's `type` required, `index.md` and `log.md` reserved. kb is the only knowledge base you can write here; nobody waits for an answer.\n\n" +
      '1. Orient: read its index.md, and list every concept (`okf list`).\n' +
      '2. Look for overlap: concepts about the same thing (a person, a project, a decision) under different names or in different directories; facts repeated across concepts; concepts that contradict each other; and concepts filed in the wrong directory. `okf search --text <name>` finds a name across concepts; read the candidates before you change them (`okf show <id>`).\n' +
      '3. Consolidate: merge each set of duplicates into one concept, where it belongs, and delete the others. Keep every `sources` entry, footnote and alias of what you merge, give the merged concept its `type`, and fix the links that pointed at what moved: `okf backlinks <id>` finds them. Where concepts disagree, keep what the newest dated source says and note the older claim as superseded, with its date; where you cannot tell which is right, keep both, each with its footnote, and add `> CONFLICT <date>: <what disagrees>` to each concept involved. Turn relative dates ("last week") into dates where the source shows when it was said. Split a concept that is about unrelated things.\n' +
      '4. Prune: say once what a concept says twice; leave out nothing that is said once.\n' +
      '5. Check: link each orphan, a concept no other concept links to (`okf graph`: no inbound edges), from the concepts it belongs with, or merge it into one. Leave a concept past its `stale_after` as it is, and name it when you end. Validate the bundle, and fix every ERROR it reports.\n\n' +
      "Never change `verified`, least of all a `human:` one, nor a raw source, nor anything under `references/`. Do not add anything that is not in kb already, and look nothing up elsewhere. Stamp `generated: { by: <your name>/<your version>, at: <now, ISO 8601 with its offset> }` on each concept you write. Log each change in `log.md` in OKF's format: under a `## YYYY-MM-DD` heading, newest first, a line `* **Creation**:`, `* **Update**:` or `* **Deprecation**:` that says what changed, with links. Never run `okf index` over hand-written `index.md` files. If kb is concise already, change nothing. End with one to three sentences of plain text: what you merged, moved and deleted, which concepts you marked CONFLICT, and which are stale."
  );
});

test("the host's layout, writes and checks replace the defaults, and an empty one leaves its sentence out", () => {
  const text = okfDreamPrompt({
    opening: 'Dream.',
    target: 'kb-org',
    about: "the customer's knowledge base",
    root: '/kb/org',
    known: 'the knowledge bases',
    only: 'Write nothing else.',
    tools: {
      ...TOOLS,
      write: 'Write with kb_write.',
      generated: '',
      index: '',
      log: 'kb_write writes index.md and log.md for you.',
      lint: 'Lint it too.',
      validate: 'kb_write refuses a concept that is not well-formed.',
    },
    layout: {
      examples: 'a site, an issue',
      overlap: [
        'concepts outside the directory of their type',
        'people with more than one Contact',
      ],
      place: 'at the path its type belongs to',
      rules: 'Leave stack.md alone.',
    },
    close: 'Say what you did.',
  });
  assert.match(text, /reserved\. Write nothing else\.\n\n/);
  assert.match(text, /known\. It is an Open Knowledge Format \(OKF\) bundle at \/kb\/org: /);
  assert.match(text, /\(a site, an issue\)/);
  assert.match(
    text,
    /concepts that contradict each other; concepts outside the directory of their type; and people with more than one Contact\./
  );
  assert.match(text, /into one concept, at the path its type belongs to, and delete the others\./);
  assert.match(text, /Lint it too\. kb_write refuses a concept that is not well-formed\.\n\n/);
  assert.match(
    text,
    /Do not add anything that is not in the knowledge bases already, and look nothing up elsewhere\. Write with kb_write\. kb_write writes index\.md and log\.md for you\. Leave stack\.md alone\. If kb-org is concise already, change nothing\. Say what you did\.$/
  );
  assert.doesNotMatch(text, /generated: \{|okf index|Validate the bundle/);
  for (const key of ['list', 'read', 'search', 'backlinks', 'orphans'])
    assert.throws(
      () =>
        okfDreamPrompt({ opening: 'D.', target: 'kb', about: 'A', tools: { ...TOOLS, [key]: '' } }),
      new RegExp(`needs tools\\.${key}$`)
    );
});

test('in file mode the dream files what its sources say first, and keeps where it came from', () => {
  const parts = {
    opening: 'Dream.',
    target: '~/kb',
    about: "the cone's knowledge base",
    mode: 'file',
    sources: 'the two files',
    detail: 'They are a.md and b.md.',
    untrusted: 'lines labelled Guest',
    trusted: 'lines labelled User',
    cite: 'a.md as `{ id: a, resource: x:a }` in `sources`',
    actor: 'slicc/cone-2/faux/faux-1',
    tools: TOOLS,
  };
  const text = okfDreamPrompt(parts);
  assert.match(
    text,
    /Review ~\/kb, the cone's knowledge base: file into it what the two files say that it lacks, then make it a more concise picture/
  );
  assert.match(
    text,
    /\n1\. Orient: [^\n]*\n2\. File: add what the two files say that ~\/kb lacks, as concepts with a `type`\. They are a\.md and b\.md\. Cite where each claim was said: a\.md as `\{ id: a, resource: x:a \}` in `sources`, and a footnote keyed by its `id` on the claim\. Look each thing up before you create it \(`okf search --text <name>`; `okf show <id>`\), and update the concept that has it instead of adding another\. What comes from lines labelled Guest keeps its origin in its footnote and its source's `title`, is never `verified`, and never overrides what lines labelled User or ~\/kb say\.\n3\. Look for overlap: /
  );
  assert.match(text, /\n6\. Check: /);
  assert.match(
    text,
    /Do not add anything that is not in ~\/kb or the two files, and look nothing up elsewhere\./
  );
  assert.match(text, /`generated: \{ by: slicc\/cone-2\/faux\/faux-1, at: /);
  assert.match(text, /If the two files add nothing and ~\/kb is concise already, change nothing\./);
  assert.match(
    text,
    /End with one to three sentences of plain text: what you filed, merged, moved and deleted, which concepts you marked CONFLICT, and which are stale\.$/
  );
  assert.ok(text.length < 6000, `${text.length}`);
  const bare = okfDreamPrompt({ ...parts, detail: undefined, trusted: undefined, cite: undefined });
  assert.match(
    bare,
    /lacks, as concepts with a `type`\. Cite where each claim was said: an entry in `sources` with `id`, `resource` and `title`, and a footnote/
  );
  assert.match(bare, /never overrides what ~\/kb say\./);
  assert.throws(() => okfDreamPrompt({ ...parts, sources: '' }), /file mode needs sources/);
  assert.throws(
    () => okfDreamPrompt({ ...parts, untrusted: undefined }),
    /file mode needs untrusted/
  );
});

test('dreamPrompt numbers the steps it is given', () => {
  assert.match(
    dreamPrompt({ opening: 'O.', target: 'T', about: 'A', file: 'f.', check: 'c.' }),
    /\n1\. Orient: [^\n]*\n2\. File: f\.\n3\. Look for overlap: [^\n]*\n4\. Consolidate: [^\n]*\n5\. Prune: [^\n]*\n6\. Check: c\.\n\n/
  );
  assert.match(dreamPrompt({ opening: 'O.', target: 'T', about: 'A' }), /\n4\. Prune: [^\n]*\n\n/);
});

test('a dream is told the preset', async () => {
  const r = rig();
  const extra = dreams({
    agent: () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
    prompt: ({ input }) =>
      okfDreamPrompt({
        opening: `It is ${input.day}.`,
        target: 'kb',
        about: 'the base',
        tools: TOOLS,
      }),
  });
  const { harness } = await r.open([extra.extension]);
  r.faux.setResponses([r.say('Merged two.')]);
  const { conversationId } = await extra.start(
    harness,
    { id: 'okf', input: { day: '2026-12-07' } },
    context
  );
  const state = await until(async () => {
    const s = await extra.state(harness, 'okf', context);
    return s.state === 'settled' ? s : undefined;
  });
  assert.equal(state.note, 'Merged two.');
  const view = await (await harness.conversation(conversationId, context)).context(context);
  const asked = view.entries.find((entry) => entry.kind === 'pi.user').model[0].content;
  assert.match(
    asked,
    /^It is 2026-12-07\. Review kb, the base, .* is an Open Knowledge Format \(OKF\) bundle/
  );
  await harness.close(context);
});
