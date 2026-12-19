import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  CompactionEntry,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  LiveDoc,
  MemoryStorage,
} from '@earendil-works/pi-durable';

export const context = BACKGROUND_CONTEXT;
export const MINUTE = 60_000;
const MODEL = { provider: 'faux', modelId: 'faux-1' };

export function gate() {
  let open = () => undefined;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

export function rig(options = {}) {
  const time = { now: options.start ?? 1_000_000_000 };
  const storage = options.storage ?? new MemoryStorage();
  const durable = new Proxy(storage, {
    get(target, key) {
      if (key === 'close') return async () => undefined;
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const hold = { tool: undefined, summary: undefined };
  const reports = [];
  const block = defineTool({
    name: 'block',
    description: 'Runs until the test lets it finish',
    parameters: { type: 'object', properties: {} },
    async execute() {
      await hold.tool?.opened;
      return { output: [{ type: 'text', text: 'done' }] };
    },
  });
  const park = defineTool({
    name: 'park',
    description: 'Parks until a far deadline',
    parameters: { type: 'object', properties: {} },
    async execute(_args, api) {
      if (api.checkpoint === undefined)
        return { kind: 'sleep', until: time.now + 1000 * MINUTE, checkpoint: 1 };
      return { output: [{ type: 'text', text: 'woke' }] };
    },
  });
  const tools = defineExtension({ name: 'test-tools', tools: [block, park] });
  const say = (text) => () => fauxAssistantMessage(text, { timestamp: time.now });
  const summary = async () => {
    await hold.summary?.opened;
    return fauxAssistantMessage('summary of the earlier conversation', { timestamp: time.now });
  };
  const call = (name) => () =>
    fauxAssistantMessage([fauxToolCall(name, {})], { stopReason: 'toolUse', timestamp: time.now });
  return {
    time,
    storage,
    faux,
    hold,
    reports,
    say,
    summary,
    call,
    async open(extensions) {
      const registry = createRegistry();
      registry.install(tools);
      for (const extension of extensions) registry.install(extension);
      const harness = await Harness.open(
        durable,
        {
          models,
          registry,
          settings: { compaction: { keepRecentTokens: 100 } },
          now: () => time.now,
          onWake: () => undefined,
          onReport: (report) => reports.push(report),
          ...(options.env ? { env: options.env } : {}),
        },
        context
      );
      const root = await harness.root(context, { agent: { model: MODEL } });
      return { harness, root };
    },
  };
}

export async function ask(root, text, context_ = context) {
  const submission = await root.submit({ type: 'input', content: text }, context_);
  return submission.wait(context_);
}

export async function advance(rigged, harness, ms) {
  rigged.time.now += ms;
  harness.resume();
  await settle(harness);
}

export async function settle(harness) {
  for (let round = 0; round < 200; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (!harness.wake().active) return;
  }
  throw new Error('the harness did not settle');
}

export async function until(check) {
  for (let round = 0; round < 200; round += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out');
}

export async function compactions(root) {
  const view = await root.context(context);
  return view.entries.filter((entry) => entry.kind === CompactionEntry.kind).length;
}

export async function live(harness, root) {
  return harness.snapshot(LiveDoc, root.id, context);
}

export const big = 'lorem ipsum dolor sit amet '.repeat(400);
