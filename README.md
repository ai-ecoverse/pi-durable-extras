# @ai-ecoverse/pi-durable-extras

Durable-native extensions for [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), shared by [slicc-agent](https://github.com/ai-ecoverse/slicc-agent) and helix-opspile.

| Subpath | What it does |
|---|---|
| `/idle` | `idleWatch`: notices when a conversation has been quiet for a while, durably or on the host's own timer |
| `/compact-on-idle` | `compactOnIdle`: compacts a large conversation once it went quiet; `contextTokens` |
| `/dream` | `dreams`: runs a consolidation of a knowledge base in a conversation of its own, once per dream; `dreamPrompt`, and `okfDreamPrompt` for OKF bundles |

Everything is also exported from the package root.

## Install

```sh
npm install @ai-ecoverse/pi-durable-extras @earendil-works/pi-durable
```

`@earendil-works/pi-durable` is a peer dependency (`^1.6.1`): task classes, doc kinds and hooks only work with a single copy of it. The package uses nothing but pi-durable, no Node, Cloudflare or browser APIs, and ships unbundled ESM per file plus `.d.ts`, so it loads as is in a browser and bundles into a Worker.

## `/idle`

```ts
import { idleWatch } from '@ai-ecoverse/pi-durable-extras/idle';

const watcher = idleWatch({
  name: 'my-app.idle',
  idleMs: ({ conversationId, input }, context) => 30 * 60_000,
  async onIdle(wake, context) {
    if (wake.first) await doSomething(wake.conversationId, wake.view);
  },
});
```

A conversation is quiet from the timestamp of its newest model message (user, assistant, tool result). Entries without model messages and compaction summaries are not activity, so a compaction doesn't restart the clock. Once it has been quiet for `idleMs`, `onIdle` runs; while it stays quiet, `onIdle` runs again every `idleMs` with `first: false`. A new message restarts the clock, and the next `onIdle` is `first` again.

`idleMs` is read on every check. A value that is not a positive finite number stops watching that conversation.

`onIdle(wake, context)` gets:

| Field | |
|---|---|
| `conversationId`, `input` | the watched conversation and the input it was watched with |
| `view` | the conversation's `ContextView` at the check |
| `since` | when the conversation went quiet |
| `now` | the time of the check |
| `first` | `true` on the first wake since `since` |
| `live(context)` | the conversation's `LiveDoc` snapshot |
| `compact(instructions, context)` | starts a manual compaction, as `Conversation.compact()` does, and returns its task id |

The watcher has two modes. One watcher can serve both, and several watchers with different names and idle times can watch the same conversation, for example compaction after an hour and a dream after eight.

### Durable mode

`watcher.task` is a durable task named `name`; install it in an extension. `watcher.watch(tx, conversationId, input?)` starts it for a conversation, at most one per conversation (it returns the running task's id when there is one). The task sleeps with `sleepUntil` until the conversation is due, checks it, and sleeps again, so it survives restarts and costs nothing while it sleeps. It is a background task owned by the conversation. When `idleMs` stops it or it is aborted, it ends and `watch` starts a new one next time. `onIdle` failures are reported through the harness's `onReport`, and the watch goes on.

```ts
const extension = defineExtension({ name: 'my-app', tasks: [watcher.task] });
await harness.commit((tx) => watcher.watch(tx, conversation.id, { owner: 'me' }), context);
```

### External mode

For hosts that already own a timer, such as a Durable Object alarm. Pass `now` if the host's clock is not `Date.now`.

- `await watcher.arm(harness, conversationId, context, input?)` records what the conversation has seen and returns when it is due, or `undefined` once `idleMs` stops it. Call it after each turn and set the host timer to the result.
- `await watcher.fire(harness, conversationId, context, input?)` checks the conversation when the timer fires and returns `{ status: 'early', due }`, `{ status: 'fired', first, due }` (the next check, if the conversation stays quiet) or `{ status: 'stopped' }`.

`fire` is safe to call at any time: early it changes nothing but the record and returns the due time; late it runs `onIdle` once with the time of the check; a second call for the same quiet period is early. The claim is committed before `onIdle` runs, so concurrent or repeated fires run it at most once. `fire` needs no `arm` before it, and `onIdle` errors propagate to the caller.

The state lives in the session doc `name` (`{ tasks, watches }`), shared by both modes.

## `/compact-on-idle`

```ts
import { compactOnIdle } from '@ai-ecoverse/pi-durable-extras/compact-on-idle';

const compaction = compactOnIdle({
  enabled: true,
  idleMs: 65 * 60_000,
  minTokens: 100_000,
  instructions: 'Keep names, decisions and open questions.',
  onOutcome: (outcome, context) => console.log(outcome),
});
registry.install(compaction.extension);
await harness.commit((tx) => compaction.watch(tx, conversation.id), context);
```

An `idleWatch` named `pi-durable-extras.compact-on-idle` (or `name`) whose `extension` installs its task. On the first wake of a quiet period, it checks in order and reports through `onOutcome`:

1. `enabled` is false: `{ status: 'skipped', reason: 'disabled' }`;
2. the conversation is busy: `{ status: 'skipped', reason: 'busy' }`. Busy is a run in progress or a compaction pending; a run parked on its tools (each sleeping, waiting or done) is not busy;
3. `contextTokens(view.entries) < minTokens`: `{ status: 'skipped', reason: 'small', tokens }`;
4. otherwise it starts `compact(instructions)` and reports `{ status: 'compacted', tokens, taskId }` without waiting for the summary. pi-durable places the summary at once, or at the next turn boundary if a turn started meanwhile.

Every outcome carries `conversationId`. Later wakes of the same quiet period do nothing: a skip ends when the conversation changes, which restarts the clock. `enabled`, `idleMs`, `minTokens` and `instructions` are values or functions of `(conversationId, context)`, read at each check, so a host can read them from its settings. An `idleMs` of `0` or `undefined` turns the watch off. `compaction.arm` and `compaction.fire` drive it from a host timer as in [External mode](#external-mode).

`contextTokens(entries)` is the context size the model last reported: the `totalTokens` of the newest assistant answer with usage, or `0` when there is none or it is older than a leading compaction summary.

## `/dream`

```ts
import { dreamPrompt, dreams } from '@ai-ecoverse/pi-durable-extras/dream';

const dreaming = dreams({
  agent: () => ({ model: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' } }),
  prompt: ({ input }) =>
    dreamPrompt({
      opening: `It is ${input.day}, and this cone has been quiet for eight hours: time to dream.`,
      target: 'MEMORY.md',
      about: "the cone's memory",
    }),
  pin: (call, dream) => call.name !== 'write' || call.arguments.path === dream.input.path,
});
registry.install(dreaming.extension);
await dreaming.start(harness, { id: '42', input: { day: '2026-12-07', path: 'MEMORY.md' } }, context);
const state = await dreaming.state(harness, '42', context);
```

A dream is one consolidation pass, named by the host's `id` (a non-empty string). When and how often to dream is the host's: a cron, an idle watch, a command.

`dreaming.start(harness, { id, input? }, context)` starts dream `id`:

1. The first time, it makes a fresh conversation for it, owned by nobody, with `agent(dream, context)` as its agent, and records the dream (`id`, `input`, the conversation, when it started) in the session doc `name`, in the commit that creates the conversation. A host with its own way to make a conversation passes `create(init, dream, context)`, which must run `init` in the commit that creates it and return its id. Two starts at once make one conversation.
2. It submits `prompt(dream, context)` to the dream's conversation as input with the request ID `dream:<id>` (`dreamRequest(id)`), unless that conversation has a submission with that ID already. A host with its own way to submit passes `submit(conversation, submission, context)`, where `submission` is `{ type: 'input', content, requestId }`.

It returns `{ conversationId, accepted }`. `accepted` is false when the dream's submission was there before. Starting a dream again uses its conversation and the `input` it started with, so a host that does not know whether a start went through starts it again. Two starts at once can both submit, and both say `accepted`: the request ID keeps it one run, so a host's `submit` must treat a request ID it was given before as the same submission, as pi does.

`dreaming.state(harness, id, context)` says where dream `id` stands:

| `state` | |
|---|---|
| `unknown` | never started, or recorded with nothing submitted: start it (again) |
| `queued` | its input waits in its conversation's inbox |
| `running` | its run works |
| `parked` | its run waits on its tools, each sleeping, waiting or done |
| `settled` | it ended: `status` `done` or `unanswered` (with pi's `reason`), and `note`, the text of its answer, trimmed, up to `noteLength` (2000) characters, or `null` |

Every state but `unknown` carries `conversationId`.

`dreaming.of(harness, conversationId, context)` is the dream a conversation is (`{ id, input, conversationId, started }`), or `undefined`. `dreaming.record(harness, { id, input?, conversationId }, context)` records a conversation the host made before as dream `id`'s, for dreams started before the host used this package. Recording it again does nothing. It throws when the dream has another conversation, the conversation is another dream's, or there is no such conversation.

`dreaming.extension` is the pin: with `pin`, a `beforeTool` hook on every tool call in a dream's conversation, nested calls included. `pin(call, dream, context)` returning `true` or `undefined` lets the call run; `false` blocks it with a message saying the dream writes only what it is about; a string blocks it with that string as the message. Calls in other conversations are not asked about. Install the extension in the registry the harness opens with. Without `pin` it has no hooks.

`name` (default `pi-durable-extras.dream`) is the extension's name and the session doc's kind. `now` is the clock for `started` (default `Date.now`).

`dreamPrompt(parts)` writes the consolidation prompt: `opening`, then a review of `target` (`about` says what it is), then four steps (orient, look for overlap, consolidate, prune), then the rules and how to close. The optional parts `file` (after orient) and `check` (after prune) add a step each, numbered in order. `unit` (default `entry`) and `units` (its plural; by default `unit` with `s`, or with `ies` for a `y` after a consonant) name what `target` holds. Every part has a default for a memory file, and each can be replaced as a whole:

| Part | Default |
|---|---|
| `review` | Review `target`, `about`, and make it a more concise picture of what we know, without losing anything that is known. |
| `only` | `target` is the only thing you can write here; nobody waits for an answer. |
| `orient` | read `target` whole. |
| `overlap` | `units` about the same thing (a person, a project, a decision) under different names or in different places; facts repeated across `units`; `units` that contradict each other; and `units` filed in the wrong place. Read the candidates before you change them. |
| `consolidate` | merge each set of duplicates into one `unit`, where it belongs, and remove the others; keep every source and detail; where they disagree, keep what the newest dated source says and note the older claim as superseded, with its date, or keep both and say so; turn relative dates into dates; split one that is about unrelated things. |
| `prune` | say once what a `unit` says twice; leave out nothing that is said once. |
| `rules` | Do not add anything `target` does not already say, and look nothing up elsewhere. If `target` is concise already, change nothing. |
| `close` | End with one to three sentences: what you merged, moved and removed. |

### OKF bundles

`okfDreamPrompt(parts)` is the prompt for a dream of an [Open Knowledge Format](https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/main/SPEC.md) bundle (OKF v0.2): a directory of concepts, one markdown file each, whose YAML frontmatter requires `type`, with `index.md` and `log.md` reserved. It is `dreamPrompt` with the concept as its unit and OKF's rules:

- every concept has a `type`, and a merge keeps every `sources` entry, footnote and alias of what it merges;
- the links that pointed at what moved are fixed, found through backlinks;
- where concepts disagree, the newest dated source wins and the older claim is noted as superseded, with its date, or both stay, each with its footnote, and each concept involved gets `> CONFLICT <date>: <what disagrees>`;
- orphans (concepts no other concept links to) are linked from where they belong, or merged, and a concept past its `stale_after` stays as it is and is named in the closing sentences;
- `verified` is never changed (least of all a `human:` one), and neither are raw sources or `references/`;
- `okf index` is never run over hand-written indexes, every change is logged in `log.md` in OKF's format (Creation, Update, Deprecation), `generated` is stamped on what the dream writes, and the bundle is validated at the end, with every ERROR fixed.

```ts
okfDreamPrompt({
  opening: 'It is 2026-12-07, and this cone has been quiet for eight hours: time to dream.',
  target: '~/kb',
  about: "the cone's knowledge base",
  mode: 'file',
  sources: "the cone's MEMORY.md and the digest of its turns since the last dream, below",
  untrusted: 'guest or event lines',
  actor: 'sliccy/claude-sonnet-4-5',
  tools: {
    list: '`wiki okf list`',
    read: '`wiki okf show <id>`',
    search: '`wiki okf search --text <name>`',
    backlinks: '`wiki okf backlinks <id>`',
    orphans: '`wiki okf graph`: no inbound edges',
    log: 'Log each change with `wiki log <Kind> <message>` (Creation, Update or Deprecation).',
    lint: '`wiki okf lint` reports missing recommended fields as warnings: fix those of the concepts you wrote.',
    validate: 'Run `wiki okf validate`, and fix every ERROR it reports.',
  },
});
```

`opening`, `target` and `about` are `dreamPrompt`'s. `mode` is `consolidate` (the default) or `file`:

- `consolidate` makes the bundle more concise, without adding anything that is not in `known` (default `target`) already.
- `file` first adds what `sources` (the host's words for them, default `the sources you are given`) say that the bundle lacks, as concepts whose `sources` point at where it was said, each claim with its footnote. It looks each thing up before it creates one, so it updates a concept rather than adding a duplicate. What came from `untrusted` (the host's words for it, for example `guest or event lines`) keeps its origin, as its source's `author`, and never becomes `verified`. Then it consolidates. Sources that are no files, such as a digest of turns, the host appends after the prompt, and says so in `sources` (`below`).

`tools` is the host's vocabulary. Each value is placed as below; an empty string leaves its sentence out:

| Tool | Where it goes | Default |
|---|---|---|
| `list` | Orient: list every concept (`list`). | required |
| `read` | how to read a concept, in File and in Look for overlap | required |
| `search` | `search` finds a name across concepts | required |
| `backlinks` | fix the links that pointed at what moved: `backlinks` finds them | required |
| `orphans` | a concept no other concept links to (`orphans`) | required |
| `write` | delete the others in the same `write` | `change` |
| `lint` | a sentence in Check, before `validate` | none |
| `validate` | the last sentence of Check | Validate the bundle, and fix every ERROR it reports. |
| `generated` | a rule | Stamp `generated: { by: <actor>, at: <now, ISO 8601 with its offset> }` on each concept you write. |
| `log` | a rule | Log each change in `log.md` in OKF's format: under a `## YYYY-MM-DD` heading, newest first, a line `* **Creation**:`, `* **Update**:` or `* **Deprecation**:` that says what changed, with links. |
| `index` | a rule | Never run `okf index` over hand-written `index.md` files. |

`actor` (default `<your name>/<your version>`) goes into the default `generated` rule. `layout` is the host's layout: `examples` lists what concepts are about (default `a person, a project, a decision`), `overlap` lists more kinds of overlap, in place of `concepts filed in the wrong directory`, and `rules` is a sentence or more of the host's own rules, after OKF's. `close` replaces the closing sentence, which by default asks what was filed (in `file` mode), merged, moved and deleted, and which concepts are stale.

## Development

`npm run build` emits `dist/`; `npm test` builds and runs the integration tests in `test/integration/` against `dist/` with pi's faux provider; `npm run lint` runs `slicc-lint`. CI runs them on pi-durable 1.6.1 and the latest release.

## Publishing

Every push to `main` runs CI, and semantic-release publishes a new version from the conventional commits since the last one (`feat:` a minor, `fix:` a patch), to npm with provenance through trusted publishing for `ci.yml`. Nothing is published by hand.

## License

Apache-2.0
