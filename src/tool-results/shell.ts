import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';
import type {
  ExecutionEnv,
  ShellExecOptions,
  ShellOutputInfo,
} from '@earendil-works/pi-durable/env';
import { Ends, Frames, LIMITS, type Limits } from './output.ts';

export type SetTimer = (callback: () => void, delayMs: number) => () => void;

export type ShellOptions = {
  readonly timeout?: number;
  readonly quietMs: number;
  readonly setTimer: SetTimer;
};

type Api = Parameters<ToolRegistration['execute']>[1];
type Context = Parameters<ToolRegistration['execute']>[2];
type OnOutput = NonNullable<ShellExecOptions['onOutput']>;
type Stream = ShellOutputInfo['stream'];

const TIMED_OUT = /^Command timed out after /;
const FULL_OUTPUT = /^Full output: /;
const STREAMS = ['stdout', 'stderr'] as const;

const TRUNCATED = {
  severity: 'warn',
  code: 'truncated',
  message: 'Output truncated to its start and end',
} as const;

export function defaultTimer(): SetTimer {
  const timers = globalThis as unknown as {
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(id: unknown): void;
  };
  return (callback, delayMs) => {
    const id = timers.setTimeout(callback, delayMs);
    return () => timers.clearTimeout(id);
  };
}

function withExec(env: ExecutionEnv, exec: ExecutionEnv['exec']): ExecutionEnv {
  return new Proxy(env, {
    get(target, key) {
      if (key === 'exec') return exec;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

class Streams {
  readonly frames = { stdout: new Frames(), stderr: new Frames() };
  readonly #cancels = new Map<Stream, () => void>();
  readonly #ends: Ends;
  readonly #options: ShellOptions;
  readonly #forward: OnOutput | undefined;
  #last: { at: Context; info: ShellOutputInfo } | undefined;

  constructor(ends: Ends, options: ShellOptions, forward: OnOutput | undefined) {
    this.#ends = ends;
    this.#options = options;
    this.#forward = forward;
  }

  #live(text: string, at: Context, info: ShellOutputInfo): void {
    if (text || info.skipped) this.#forward?.(text, at, info);
  }

  #quiet(at: Context, stream: Stream): void {
    this.#cancels.get(stream)?.();
    if (!Number.isFinite(this.#options.quietMs)) return;
    const flush = () => this.#live(this.frames[stream].flush(), at, { stream });
    this.#cancels.set(stream, this.#options.setTimer(flush, this.#options.quietMs));
  }

  #close(at: Context): void {
    for (const stream of STREAMS) {
      const piece = this.frames[stream].end();
      this.#ends.push(piece.done);
      this.#live(piece.live, at, { stream });
    }
  }

  readonly onOutput: OnOutput = (text, at, info) => {
    this.#last = { at, info };
    if (info.skipped) {
      this.#close(at);
      this.#ends.skip(info.skipped);
    }
    const piece = this.frames[info.stream].push(text);
    this.#ends.push(piece.done);
    this.#live(piece.live, at, info);
    this.#quiet(at, info.stream);
  };

  end(context: Context): void {
    for (const cancel of this.#cancels.values()) cancel();
    this.#cancels.clear();
    this.#close(this.#last?.at ?? context);
  }
}

function shaped(env: ExecutionEnv, ends: Ends, options: ShellOptions): ExecutionEnv {
  const exec: ExecutionEnv['exec'] = async (command, given, context) => {
    const streams = new Streams(ends, options, given?.onOutput);
    try {
      return await env.exec(command, { ...given, onOutput: streams.onOutput }, context);
    } finally {
      streams.end(context);
    }
  };
  return withExec(env, exec);
}

function limitsOf(api: Api): Limits {
  const window = api.outputWindow;
  return window ? { maxBytes: window.maxBytes, maxLines: window.maxLines } : LIMITS;
}

function errorOf(error: unknown, fallback: number | undefined): string {
  const message = error instanceof Error ? error.message : String(error);
  if (fallback === undefined || !TIMED_OUT.test(message)) return message;
  return `${message} (the default): give it a longer timeout if it needs one, or make it quicker.`;
}

export function shellResults(inner: ToolRegistration, options: ShellOptions): ToolRegistration {
  return {
    ...inner,
    async execute(args, api, context) {
      const call = args as Record<string, unknown>;
      const fallback = call.timeout === undefined ? options.timeout : undefined;
      const given = (fallback === undefined ? args : { ...call, timeout: fallback }) as typeof args;
      if (!api.env) return inner.execute(given, api, context);
      const ends = new Ends(limitsOf(api));
      let path: string | undefined;
      const wrapped = Object.create(api, {
        env: { value: shaped(api.env, ends, options) },
        outputWindow: { value: undefined },
        retainedOutput: { value: () => ends.shown(path) },
        diagnostic: {
          value: (diagnostic: Parameters<Api['diagnostic']>[0]) => {
            if (diagnostic.code === 'full_output')
              path = diagnostic.message.replace(FULL_OUTPUT, '');
            api.diagnostic(diagnostic);
          },
        },
      }) as Api;
      const output = () => {
        const shown = ends.shown(path);
        return {
          output: shown.text ? [{ type: 'text' as const, text: shown.text }] : [],
          diagnostics: shown.truncated ? [TRUNCATED] : [],
        };
      };
      try {
        const result = await inner.execute(given, wrapped, context);
        if (result.kind !== undefined || result.output !== undefined) return result;
        const shown = output();
        return {
          ...result,
          output: shown.output,
          diagnostics: [...shown.diagnostics, ...(result.diagnostics ?? [])],
        } as ToolExecutionResult;
      } catch (error) {
        if (context.abortSignal?.aborted) throw error;
        const shown = output();
        return {
          isError: true,
          output: shown.output,
          diagnostics: [
            ...shown.diagnostics,
            { severity: 'error', code: 'tool_error', message: errorOf(error, fallback) },
          ],
        };
      }
    },
  };
}
