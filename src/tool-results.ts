import {
  defineExtension,
  type Extension,
  hook,
  type ToolExecutionResult,
  type ToolRegistration,
  ToolTask,
  wrapTool,
} from '@earendil-works/pi-durable';
import { aliased, takes } from './tool-results/args.ts';
import { bytesOf, LIMITS, rowsOf } from './tool-results/output.ts';
import { type SetTimer, shellResults } from './tool-results/shell.ts';

export { ALIASES, type Alias, aliased, takes } from './tool-results/args.ts';
export type { SetTimer } from './tool-results/shell.ts';

export const TOOL_RESULTS = 'pi-durable-extras.tool-results';
const QUIET_MS = 300;
const DIFF_MAX = 3000;

export interface ToolResultsOptions {
  readonly name?: string;
  readonly timeout?: number;
  readonly quietMs?: number;
  readonly setTimer?: SetTimer;
  readonly descriptions?: boolean;
}

type Tool = ToolRegistration;
type Result = ToolExecutionResult;
type Block = { type: string; data?: string; mimeType?: string };
type Checked = { readonly diagnostics?: readonly { code?: string; message: string }[] };
type Schema = { properties?: Record<string, object> };

function count(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}

function sized(limits: Tool['outputLimits']): string {
  const maxLines = limits?.maxLines ?? LIMITS.maxLines;
  const maxBytes = limits?.maxBytes ?? LIMITS.maxBytes;
  return `${maxLines} lines or ${Math.round(maxBytes / 1024)}KB`;
}

function described(tool: Tool, timeout: number | undefined): string | undefined {
  if (tool.name === 'bash')
    return `Run a bash command in the working directory and return its stdout and stderr. Output over ${sized(tool.outputLimits)} keeps its start and end, and the full output is saved to a file. timeout is in seconds, ${timeout ?? 'none'} by default.`;
  if (tool.name === 'read')
    return `Read a text file (${sized(undefined)} per call; offset and limit for more) or an image, which comes with its path.`;
  if (tool.name === 'edit')
    return 'Edit one file by exact text replacement. Each edits[].oldText must match once in the original file and not overlap another; merge nearby changes into one edit, and put all changes to a file in one call. The result shows the changed lines.';
  return undefined;
}

function timed(parameters: object, timeout: number): object {
  const { properties } = parameters as Schema;
  const property = properties?.timeout;
  if (!property) return parameters;
  const description = `Timeout in seconds (optional, ${timeout} by default)`;
  return { ...parameters, properties: { ...properties, timeout: { ...property, description } } };
}

function diffShown(diff: string): string {
  if (diff.length <= DIFF_MAX) return diff;
  const cut = diff.lastIndexOf('\n', DIFF_MAX);
  return `${diff.slice(0, cut > 0 ? cut : DIFF_MAX)}\n[… diff cut; read the file for the rest …]`;
}

function summarized(inner: Tool, text: (args: Record<string, unknown>, result: Result) => string) {
  return {
    ...inner,
    async execute(args, api, context) {
      const result = await inner.execute(args, api, context);
      if (result.kind !== undefined || result.isError) return result;
      return { ...result, output: [{ type: 'text', text: text(args as never, result) }] };
    },
  } as Tool;
}

function editText(args: Record<string, unknown>, result: Result): string {
  const edits = args.edits as readonly unknown[];
  const diff = (result.details as { diff?: unknown } | undefined)?.diff;
  const head = `Edited ${String(args.path)} (${count(edits.length, 'replacement')}).`;
  return typeof diff === 'string' && diff
    ? `${head} Changed lines (- old, + new):\n${diffShown(diff)}`
    : head;
}

function writeText(args: Record<string, unknown>): string {
  const content = String(args.content);
  return `Wrote ${String(args.path)} (${count(rowsOf(content), 'line')}, ${count(bytesOf(content), 'byte')}).`;
}

function decodedBytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

export function labeled<R extends Result>(result: R, path: string): R {
  const output = result.output as readonly Block[] | undefined;
  if (!output?.length || output.some((block) => block.type === 'text')) return result;
  return {
    ...result,
    output: output.flatMap((block) =>
      block.type === 'image'
        ? [
            {
              type: 'text',
              text: `${path} (${block.mimeType}, ${decodedBytes(block.data ?? '')} bytes)`,
            },
            block,
          ]
        : [block]
    ),
  } as R;
}

function readResults(inner: Tool): Tool {
  return {
    ...inner,
    async execute(args, api, context) {
      const result = await inner.execute(args, api, context);
      if (result.kind !== undefined) return result;
      return labeled(result, String((args as { path?: unknown }).path));
    },
  } as Tool;
}

function explained<R extends Checked>(result: R, tool: string, schema: object, args: unknown): R {
  const diagnostics = result.diagnostics ?? [];
  if (!diagnostics.some((diagnostic) => diagnostic.code === 'invalid_arguments')) return result;
  return {
    ...result,
    diagnostics: diagnostics.map((diagnostic) =>
      diagnostic.code === 'invalid_arguments'
        ? { ...diagnostic, message: `${diagnostic.message}\n${takes(tool, schema, args)}` }
        : diagnostic
    ),
  };
}

function checkedTimeout(timeout: number | undefined): number | undefined {
  if (timeout === undefined || (Number.isFinite(timeout) && timeout > 0)) return timeout;
  throw new TypeError('toolResults: timeout must be a positive number of seconds');
}

export function toolResults(
  tools: readonly ToolRegistration[],
  options: ToolResultsOptions = {}
): Extension {
  const timeout = checkedTimeout(options.timeout);
  const shell = {
    timeout,
    quietMs: options.quietMs ?? QUIET_MS,
    ...(options.setTimer ? { setTimer: options.setTimer } : {}),
  };
  const results: Readonly<Record<string, (inner: Tool) => Tool>> = {
    bash: (inner) => shellResults(inner, shell),
    edit: (inner) => summarized(inner, editText),
    write: (inner) => summarized(inner, writeText),
    read: readResults,
  };
  const wraps = tools.map((tool) => {
    const result = results[tool.name];
    const description = options.descriptions === false ? undefined : described(tool, timeout);
    return wrapTool(tool, (inner) => {
      const out = result ? result(inner) : inner;
      return {
        ...out,
        ...(description === undefined ? {} : { description }),
        ...(tool.name === 'bash' && timeout !== undefined
          ? { parameters: timed(out.parameters, timeout) }
          : {}),
        prepareArguments(args: unknown) {
          const once = aliased(tool.name, args);
          return aliased(tool.name, out.prepareArguments ? out.prepareArguments(once) : once);
        },
      } as Tool;
    });
  });
  const schemas = new Map(tools.map((tool) => [tool.name, tool.parameters]));
  return defineExtension({
    name: options.name ?? TOOL_RESULTS,
    wraps,
    hooks: [
      hook(ToolTask, {
        afterTool: (call, result) => {
          const schema = schemas.get(call.name);
          return schema ? explained(result, call.name, schema, call.arguments) : result;
        },
      }),
    ],
  });
}
