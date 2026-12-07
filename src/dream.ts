import {
  type AgentChange,
  type Conversation,
  type ConversationId,
  type ConversationInit,
  defineDoc,
  defineExtension,
  type EntryRecord,
  type Extension,
  type Harness,
  hook,
  type InputSubmissionDraft,
  type JsonObject,
  LiveDoc,
  type LiveState,
  type SessionDocToken,
  type ToolHookCall,
  ToolTask,
} from '@earendil-works/pi-durable';
import { busy } from './compact-on-idle.ts';
import type { Context } from './idle.ts';

export const DREAM = 'pi-durable-extras.dream';
export const NOTE_LENGTH = 2000;

export interface DreamRef<I extends JsonObject = JsonObject> {
  readonly id: string;
  readonly input: I;
}

export interface DreamRecord<I extends JsonObject = JsonObject> extends DreamRef<I> {
  readonly conversationId: ConversationId;
  readonly started: number;
}

export type DreamState =
  | { readonly state: 'unknown' }
  | {
      readonly state: 'queued' | 'running' | 'parked';
      readonly conversationId: ConversationId;
    }
  | {
      readonly state: 'settled';
      readonly conversationId: ConversationId;
      readonly status: 'done' | 'unanswered';
      readonly reason?: string;
      readonly note: string | null;
    };

export type DreamSubmission = InputSubmissionDraft & {
  readonly content: string;
  readonly requestId: string;
};

export type PinVerdict = boolean | string | undefined;

export interface DreamOptions<I extends JsonObject = JsonObject> {
  readonly name?: string;
  readonly prompt: (dream: DreamRef<I>, context: Context) => string | Promise<string>;
  readonly pin?: (
    call: ToolHookCall,
    dream: DreamRecord<I>,
    context: Context
  ) => PinVerdict | Promise<PinVerdict>;
  readonly agent?: (
    dream: DreamRef<I>,
    context: Context
  ) => AgentChange | undefined | Promise<AgentChange | undefined>;
  readonly create?: (
    init: ConversationInit,
    dream: DreamRef<I>,
    context: Context
  ) => Promise<ConversationId>;
  readonly submit?: (
    conversation: Conversation,
    submission: DreamSubmission,
    context: Context
  ) => Promise<unknown>;
  readonly noteLength?: number;
  readonly now?: () => number;
}

export interface DreamStart {
  readonly conversationId: ConversationId;
  readonly accepted: boolean;
}

export interface Dreams<I extends JsonObject = JsonObject> {
  readonly name: string;
  readonly extension: Extension;
  readonly doc: SessionDocToken<DreamDocState>;
  start(
    harness: Harness,
    dream: { readonly id: string; readonly input?: I },
    context: Context
  ): Promise<DreamStart>;
  record(
    harness: Harness,
    dream: { readonly id: string; readonly input?: I; readonly conversationId: ConversationId },
    context: Context
  ): Promise<DreamRecord<I>>;
  state(harness: Harness, id: string, context: Context): Promise<DreamState>;
  of(
    harness: Harness,
    conversationId: ConversationId,
    context: Context
  ): Promise<DreamRecord<I> | undefined>;
}

type Kept = { conversationId: ConversationId; input: JsonObject; started: number };

export type DreamDocState = {
  dreams: Record<string, Kept>;
  of: Record<string, string>;
};

export function dreamRequest(id: string): string {
  return `dream:${id}`;
}

function slotOf(id: string): string {
  return `#${id}`;
}

function keyOf(id: string): string {
  if (typeof id !== 'string' || id.length === 0)
    throw new TypeError('A dream needs a non-empty string id');
  return id;
}

type Said = { readonly content: readonly { readonly type: string; readonly text: string }[] };

function noteOf(entry: EntryRecord | undefined, length: number): string | null {
  if (!entry) return null;
  const text = ((entry.model as readonly Said[])[0] as Said).content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
    .trim();
  return text ? text.slice(0, length) : null;
}

export function dreams<I extends JsonObject = JsonObject>(options: DreamOptions<I>): Dreams<I> {
  const name = options.name ?? DREAM;
  const clock = options.now ?? Date.now;
  const noteLength = options.noteLength ?? NOTE_LENGTH;
  const doc = defineDoc<DreamDocState>({
    kind: name,
    checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
    version: 1,
    scope: 'session',
    initial: () => ({ dreams: {}, of: {} }),
  });
  const known = async (harness: Harness, key: string, context: Context) =>
    (await harness.snapshot(doc, context))?.dreams[slotOf(key)];
  const recordOf = (state: Readonly<DreamDocState> | undefined, conversationId: ConversationId) => {
    const id = state?.of[String(conversationId)];
    if (id === undefined) return undefined;
    const kept = (state as Readonly<DreamDocState>).dreams[slotOf(id)] as Kept;
    return {
      id,
      input: kept.input as I,
      conversationId,
      started: kept.started,
    } satisfies DreamRecord<I>;
  };
  const write = async (
    tx: Parameters<ConversationInit>[0],
    key: string,
    conversationId: ConversationId,
    input: JsonObject,
    started: number
  ) => {
    const state = await tx.doc(doc);
    const kept = state.dreams[slotOf(key)];
    const of = state.of[String(conversationId)];
    if (kept && kept.conversationId !== conversationId)
      throw new Error(`Dream ${key} is conversation ${kept.conversationId}'s`);
    if (of !== undefined && of !== key)
      throw new Error(`Conversation ${conversationId} is dream ${of}'s`);
    if (kept) return;
    state.dreams[slotOf(key)] = { conversationId, input, started };
    state.of[String(conversationId)] = key;
  };
  const make = async (harness: Harness, dream: DreamRef<I>, context: Context) => {
    const started = clock();
    const init: ConversationInit = (tx, conversationId) =>
      write(tx, dream.id, conversationId, dream.input, started);
    try {
      if (options.create) await options.create(init, dream, context);
      else
        await harness.createConversation(
          {
            ownership: { kind: 'ownerless' },
            agent: await options.agent?.(dream, context),
            init,
          },
          context
        );
    } catch (error) {
      const won = await known(harness, dream.id, context);
      if (won) return won;
      throw error;
    }
    return (await known(harness, dream.id, context)) as Readonly<Kept>;
  };
  const pin = options.pin;
  const extension = defineExtension({
    name,
    hooks: pin
      ? [
          hook(ToolTask, {
            async beforeTool(call, api, context) {
              const dream = recordOf(await api.snapshot(doc, context), api.conversationId);
              if (!dream) return undefined;
              const verdict = await pin(call, dream, context);
              if (verdict === true || verdict === undefined) return undefined;
              return {
                block:
                  typeof verdict === 'string'
                    ? verdict
                    : `${call.name} cannot run in this dream: it writes only what the dream is about.`,
              };
            },
          }),
        ]
      : [],
  });
  return {
    name,
    extension,
    doc,
    async start(harness, { id, input }, context) {
      const key = keyOf(id);
      const kept =
        (await known(harness, key, context)) ??
        (await make(harness, { id: key, input: (input ?? {}) as I }, context));
      const conversation = await harness.conversation(kept.conversationId, context);
      if (!conversation)
        throw new Error(`Dream ${key}'s conversation ${kept.conversationId} is gone`);
      const requestId = dreamRequest(key);
      const before = await harness.commit(
        (tx) => tx.submissionByRequest(conversation.id, requestId),
        context
      );
      if (before === undefined) {
        const content = await options.prompt({ id: key, input: kept.input as I }, context);
        const submission: DreamSubmission = { type: 'input', content, requestId };
        if (options.submit) await options.submit(conversation, submission, context);
        else await conversation.submit(submission, context);
      }
      return { conversationId: conversation.id, accepted: before === undefined };
    },
    async record(harness, { id, input, conversationId }, context) {
      const key = keyOf(id);
      const started = clock();
      await harness.commit(async (tx) => {
        if (!(await tx.conversation(conversationId)))
          throw new Error(`There is no conversation ${conversationId}`);
        await write(tx, key, conversationId, input ?? {}, started);
      }, context);
      return recordOf(await harness.snapshot(doc, context), conversationId) as DreamRecord<I>;
    },
    async state(harness, id, context) {
      const key = keyOf(id);
      const kept = await known(harness, key, context);
      if (!kept) return { state: 'unknown' };
      const { conversationId } = kept;
      const { record, answer } = await harness.commit(async (tx) => {
        const found = await tx.submissionByRequest(conversationId, dreamRequest(key));
        return {
          record: found,
          answer:
            found?.type === 'input' && found.status === 'done'
              ? await tx.entry(found.answer)
              : undefined,
        };
      }, context);
      if (!record) return { state: 'unknown' };
      if (record.status === 'queued') return { state: 'queued', conversationId };
      if (record.status === 'placed') {
        const live = (await harness.snapshot(LiveDoc, conversationId, context)) as LiveState;
        return { state: busy(live) ? 'running' : 'parked', conversationId };
      }
      return {
        state: 'settled',
        conversationId,
        status: record.status,
        ...(record.status === 'unanswered' ? { reason: record.reason } : {}),
        note: noteOf(answer, noteLength),
      };
    },
    async of(harness, conversationId, context) {
      return recordOf(await harness.snapshot(doc, context), conversationId);
    },
  };
}

export interface DreamPrompt {
  readonly opening: string;
  readonly target: string;
  readonly about: string;
  readonly unit?: string;
  readonly units?: string;
  readonly review?: string;
  readonly only?: string;
  readonly orient?: string;
  readonly overlap?: string;
  readonly consolidate?: string;
  readonly prune?: string;
  readonly rules?: string;
  readonly close?: string;
}

function article(word: string): string {
  return `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`;
}

export function dreamPrompt(parts: DreamPrompt): string {
  const { target } = parts;
  const unit = parts.unit ?? 'entry';
  const units = parts.units ?? (/[^aeiou]y$/i.test(unit) ? `${unit.slice(0, -1)}ies` : `${unit}s`);
  const review =
    parts.review ??
    `Review ${target}, ${parts.about}, and make it a more concise picture of what we know, without losing anything that is known.`;
  const only =
    parts.only ?? `${target} is the only thing you can write here; nobody waits for an answer.`;
  const orient = parts.orient ?? `read ${target} whole.`;
  const overlap =
    parts.overlap ??
    `${units} about the same thing (a person, a project, a decision) under different names or in different places; facts repeated across ${units}; ${units} that contradict each other; and ${units} filed in the wrong place. Read the candidates before you change them.`;
  const consolidate =
    parts.consolidate ??
    `merge each set of duplicates into one ${unit}, where it belongs, and remove the others. Keep every source and detail of what you merge. Where ${units} disagree, keep what the newest dated source says and note the older claim as superseded, with its date; where you cannot tell which is right, keep both and say so. Turn relative dates ("last week") into dates where the source shows when it was said. Split ${article(unit)} that is about unrelated things.`;
  const prune =
    parts.prune ??
    `say once what ${article(unit)} says twice; leave out nothing that is said once.`;
  const rules =
    parts.rules ??
    `Do not add anything ${target} does not already say, and look nothing up elsewhere. If ${target} is concise already, change nothing.`;
  const close =
    parts.close ?? 'End with one to three sentences: what you merged, moved and removed.';
  return `${parts.opening} ${review} ${only}\n\n1. Orient: ${orient}\n2. Look for overlap: ${overlap}\n3. Consolidate: ${consolidate}\n4. Prune: ${prune}\n\n${rules} ${close}`;
}
