import {
  type CompactionResult,
  type ConversationId,
  defineExtension,
  type EntryRecord,
  type Extension,
  type LiveState,
  type TaskId,
} from '@earendil-works/pi-durable';
import { type Context, type IdleWatcher, idleWatch } from './idle.ts';

export type Setting<T> = T | ((conversationId: ConversationId, context: Context) => T | Promise<T>);

export type CompactOutcome =
  | {
      readonly status: 'skipped';
      readonly conversationId: ConversationId;
      readonly reason: 'disabled' | 'busy' | 'small';
      readonly tokens?: number;
    }
  | {
      readonly status: 'compacted';
      readonly conversationId: ConversationId;
      readonly tokens: number;
      readonly taskId: TaskId<CompactionResult>;
    };

export interface CompactOnIdleOptions {
  readonly name?: string;
  readonly enabled: Setting<boolean>;
  readonly idleMs: Setting<number | undefined>;
  readonly minTokens: Setting<number>;
  readonly instructions?: Setting<string | undefined>;
  readonly onOutcome?: (outcome: CompactOutcome, context: Context) => void | Promise<void>;
  readonly now?: () => number;
}

export interface CompactOnIdle extends IdleWatcher {
  readonly extension: Extension;
}

export const COMPACT_ON_IDLE = 'pi-durable-extras.compact-on-idle';

const PARKED = new Set(['sleeping', 'waiting']);

type Timed = { readonly timestamp?: unknown; readonly usage?: { readonly totalTokens?: unknown } };

function timeOf(entry: Pick<EntryRecord, 'model'> | undefined): number {
  const timestamp = (entry?.model?.[0] as Timed | undefined)?.timestamp;
  return typeof timestamp === 'number' || typeof timestamp === 'string'
    ? new Date(timestamp).getTime() || 0
    : 0;
}

export function contextTokens(entries: readonly Pick<EntryRecord, 'kind' | 'model'>[]): number {
  const head = entries[0]?.kind === 'pi.compaction' ? timeOf(entries[0]) : 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const usage = (entry.model?.[0] as Timed | undefined)?.usage;
    if (entry.kind === 'pi.assistant' && usage)
      return timeOf(entry) > head ? Number(usage.totalTokens) || 0 : 0;
  }
  return 0;
}

export function busy(live: Readonly<LiveState> | undefined): boolean {
  if (live?.compactions?.length) return true;
  if (!live?.run) return false;
  const tools = live.tools ?? [];
  const parked = tools.some((slot) => PARKED.has(slot.status));
  return !(parked && tools.every((slot) => slot.status === 'done' || PARKED.has(slot.status)));
}

function read<T>(
  setting: Setting<T>,
  conversationId: ConversationId,
  context: Context
): T | Promise<T> {
  return typeof setting === 'function'
    ? (setting as (conversationId: ConversationId, context: Context) => T | Promise<T>)(
        conversationId,
        context
      )
    : setting;
}

export function compactOnIdle(options: CompactOnIdleOptions): CompactOnIdle {
  const name = options.name ?? COMPACT_ON_IDLE;
  const report = async (outcome: CompactOutcome, context: Context) => {
    await options.onOutcome?.(outcome, context);
  };
  const watcher = idleWatch({
    name,
    now: options.now,
    idleMs: ({ conversationId }, context) => read(options.idleMs, conversationId, context),
    async onIdle(wake, context) {
      if (!wake.first) return;
      const { conversationId } = wake;
      if (!(await read(options.enabled, conversationId, context)))
        return report({ status: 'skipped', conversationId, reason: 'disabled' }, context);
      if (busy(await wake.live(context)))
        return report({ status: 'skipped', conversationId, reason: 'busy' }, context);
      const tokens = contextTokens(wake.view.entries);
      if (tokens < (await read(options.minTokens, conversationId, context)))
        return report({ status: 'skipped', conversationId, reason: 'small', tokens }, context);
      const instructions =
        options.instructions === undefined
          ? undefined
          : await read(options.instructions, conversationId, context);
      const taskId = await wake.compact(instructions, context);
      return report({ status: 'compacted', conversationId, tokens, taskId }, context);
    },
  });
  return { ...watcher, extension: defineExtension({ name, tasks: [watcher.task] }) };
}
