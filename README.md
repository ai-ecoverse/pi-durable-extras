# @ai-ecoverse/pi-durable-extras

Durable-native extensions for [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), shared by [slicc-agent](https://github.com/ai-ecoverse/slicc-agent) and helix-opspile.

| Subpath | What it does |
|---|---|
| `/idle` | `idleWatch`: notices when a conversation has been quiet for a while, durably or on the host's own timer |
| `/compact-on-idle` | `compactOnIdle`: compacts a large conversation once it went quiet; `contextTokens` |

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

## Development

`npm run build` emits `dist/`; `npm test` builds and runs the integration tests in `test/integration/` against `dist/` with pi's faux provider; `npm run lint` runs `slicc-lint`. CI runs them on pi-durable 1.6.1 and the latest release.

## Publishing

Releases are not enabled yet: CI does not run on pushes to `main`, so semantic-release never publishes, and npm trusted publishing is not set up. Enabling them takes `push: branches: [main]` in `.github/workflows/ci.yml` and `npm run trust`.

## License

Apache-2.0
