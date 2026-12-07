import {
  CompactionEntry,
  type CompactionInput,
  type CompactionResult,
  CompactionTask,
  type ContextView,
  type ConversationId,
  defineDoc,
  defineTask,
  type Harness,
  type JsonObject,
  LiveDoc,
  type LiveState,
  type Task,
  type TaskId,
  type Tx,
} from '@earendil-works/pi-durable';

export type Context = Parameters<Harness['close']>[0];

export type IdleState = { phase: 'watch'; tail: number; since: number; last?: number };

export type IdleDocState = {
  tasks: Record<string, number>;
  watches?: Record<string, Omit<IdleState, 'phase'>>;
};

export interface IdleTarget {
  readonly conversationId: ConversationId;
  readonly input: JsonObject;
}

export interface IdleWake extends IdleTarget {
  readonly view: ContextView;
  readonly since: number;
  readonly now: number;
  readonly first: boolean;
  live(context: Context): Promise<Readonly<LiveState> | undefined>;
  compact(instructions: string | undefined, context: Context): Promise<TaskId<CompactionResult>>;
}

export interface IdleOptions {
  readonly name: string;
  readonly idleMs: (
    target: IdleTarget,
    context: Context
  ) => number | undefined | Promise<number | undefined>;
  readonly onIdle: (wake: IdleWake, context: Context) => void | Promise<void>;
  readonly now?: () => number;
}

export type IdleFire =
  | { readonly status: 'stopped' }
  | { readonly status: 'early'; readonly due: number }
  | { readonly status: 'fired'; readonly first: boolean; readonly due: number };

export interface IdleWatcher {
  readonly name: string;
  readonly task: Task<JsonObject, IdleState, null, object>;
  readonly doc: ReturnType<typeof idleDoc>;
  watch(tx: Tx, conversationId: ConversationId, input?: JsonObject): Promise<TaskId>;
  arm(
    harness: Harness,
    conversationId: ConversationId,
    context: Context,
    input?: JsonObject
  ): Promise<number | undefined>;
  fire(
    harness: Harness,
    conversationId: ConversationId,
    context: Context,
    input?: JsonObject
  ): Promise<IdleFire>;
}

type Claim = { readonly due: number } | { readonly since: number; readonly first: boolean };

const START: Omit<IdleState, 'phase'> = { tail: -1, since: 0 };

function idleDoc(kind: string) {
  return defineDoc<IdleDocState>({
    kind,
    checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
    version: 1,
    scope: 'session',
    initial: () => ({ tasks: {} }),
  });
}

function changedAt(
  entries: ContextView['entries'],
  seen: Omit<IdleState, 'phase'>,
  now: number
): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (Number(entry.id) <= seen.tail || entry.kind === CompactionEntry.kind) continue;
    for (const message of (entry.model ?? []) as readonly { timestamp?: unknown }[])
      if (typeof message.timestamp === 'number')
        newest = Math.max(newest, Math.min(message.timestamp, now));
  }
  if (newest === Number.NEGATIVE_INFINITY) return seen.tail < 0 ? now : seen.since;
  return Math.max(seen.since, newest);
}

export function advance<S extends Omit<IdleState, 'phase'>>(
  view: ContextView,
  seen: S,
  now: number
): S {
  const tail = view.entries.reduce((max, entry) => Math.max(max, Number(entry.id)), 0);
  if (tail <= seen.tail) return seen;
  const since = changedAt(view.entries, seen, now);
  if (since === seen.since) return { ...seen, tail };
  const { last: _last, ...rest } = seen;
  return { ...rest, tail, since } as S;
}

export function dueAt(state: Omit<IdleState, 'phase'>, idleMs: number): number {
  return Math.max(state.since, state.last ?? state.since) + idleMs;
}

function valid(idleMs: number | undefined): idleMs is number {
  return typeof idleMs === 'number' && Number.isFinite(idleMs) && idleMs > 0;
}

export function idleWatch(options: IdleOptions): IdleWatcher {
  const { name, idleMs, onIdle } = options;
  const clock = options.now ?? Date.now;
  const doc = idleDoc(name);
  const terminal = async (tx: Tx, conversationId: ConversationId, id: TaskId) => {
    const state = await tx.doc(doc);
    const key = String(conversationId);
    if (state.tasks[key] === Number(id)) delete state.tasks[key];
  };
  const task = defineTask<JsonObject, IdleState, null>({
    name,
    version: 1,
    initial: () => ({ phase: 'watch', ...START }),
    phases: {
      async watch(record, runtime, context) {
        const conversationId = runtime.conversationId;
        const input = record.input;
        const ms = await idleMs({ conversationId, input }, context);
        if (!valid(ms))
          return runtime.commit(async (tx) => {
            await terminal(tx, conversationId, record.id);
            return { status: 'terminal', outcome: { status: 'completed', result: null } };
          }, context);
        const now = runtime.now();
        const view = await runtime.context(conversationId, context);
        const next = advance(view, record.state.checkpoint, now);
        const due = dueAt(next, ms);
        if (now < due) return runtime.sleepUntil(due, next, context);
        try {
          await onIdle(
            {
              conversationId,
              input,
              view,
              since: next.since,
              now,
              first: next.last === undefined,
              live: (ctx) => runtime.snapshot(LiveDoc, conversationId, ctx),
              async compact(instructions, ctx) {
                let id: TaskId<CompactionResult> | undefined;
                const request: CompactionInput =
                  instructions === undefined
                    ? { reason: 'manual' }
                    : { reason: 'manual', instructions };
                await runtime.commit(async (tx) => {
                  id = await tx.createTask(CompactionTask, request, {
                    ownership: { kind: 'conversation' },
                    conversationId,
                    background: false,
                  });
                  const live = await tx.doc(LiveDoc, conversationId);
                  live.compactions ??= [];
                  live.compactions.push({
                    taskId: id,
                    trigger: 'manual',
                    blocking: false,
                    attempt: 1,
                  });
                }, ctx);
                return id as TaskId<CompactionResult>;
              },
            },
            context
          );
        } catch (error) {
          if (runtime.signal.aborted) throw error;
          runtime.report(error);
        }
        return runtime.sleepUntil(now + ms, { ...next, last: now }, context);
      },
    },
    abort: (record, runtime, context) =>
      runtime.commit(async (tx) => {
        await terminal(tx, runtime.conversationId, record.id);
        return { status: 'terminal', outcome: { status: 'aborted' } };
      }, context),
  });

  const external = async (
    harness: Harness,
    conversationId: ConversationId,
    context: Context,
    input: JsonObject
  ) => {
    const ms = await idleMs({ conversationId, input }, context);
    const conversation = valid(ms)
      ? await harness.conversation(conversationId, context)
      : undefined;
    if (!valid(ms) || !conversation) {
      await harness.commit(async (tx) => {
        const state = await tx.doc(doc);
        if (state.watches) delete state.watches[String(conversationId)];
      }, context);
      return undefined;
    }
    return { ms, conversation, view: await conversation.context(context), now: clock() };
  };

  return {
    name,
    task,
    doc,
    async watch(tx, conversationId, input = {}) {
      const state = await tx.doc(doc);
      const key = String(conversationId);
      const known = state.tasks[key];
      const record = known === undefined ? undefined : await tx.task(known as TaskId);
      if (record && record.state.status !== 'terminal') return record.id;
      const id = await tx.createTask(task, input, {
        ownership: { kind: 'conversation' },
        conversationId,
        background: true,
      });
      state.tasks[key] = Number(id);
      return id;
    },
    async arm(harness, conversationId, context, input = {}) {
      const read = await external(harness, conversationId, context, input);
      if (!read) return undefined;
      return harness.commit(async (tx) => {
        const state = await tx.doc(doc);
        state.watches ??= {};
        const watches = state.watches;
        const key = String(conversationId);
        const next = advance(read.view, watches[key] ?? START, read.now);
        watches[key] = next;
        return dueAt(next, read.ms);
      }, context);
    },
    async fire(harness, conversationId, context, input = {}) {
      const read = await external(harness, conversationId, context, input);
      if (!read) return { status: 'stopped' };
      const { ms, view, now } = read;
      const claim = await harness.commit(async (tx): Promise<Claim> => {
        const state = await tx.doc(doc);
        state.watches ??= {};
        const watches = state.watches;
        const key = String(conversationId);
        const next = advance(view, watches[key] ?? START, now);
        const due = dueAt(next, ms);
        if (now < due) {
          watches[key] = next;
          return { due };
        }
        watches[key] = { ...next, last: now };
        return { since: next.since, first: next.last === undefined };
      }, context);
      if ('due' in claim) return { status: 'early', due: claim.due };
      await onIdle(
        {
          conversationId,
          input,
          view,
          since: claim.since,
          now,
          first: claim.first,
          live: (ctx) => harness.snapshot(LiveDoc, conversationId, ctx),
          compact: (instructions, ctx) => read.conversation.compact(instructions, ctx),
        },
        context
      );
      return { status: 'fired', first: claim.first, due: now + ms };
    },
  };
}
