export type Alias = string | { readonly to: string; readonly divide: number };
type Aliases = Readonly<Record<string, Alias>>;
type Args = Record<string, unknown>;
type Schema = { properties?: Record<string, { type?: unknown }>; required?: readonly string[] };

const PATH: Aliases = {
  file_path: 'path',
  filePath: 'path',
  filename: 'path',
  file: 'path',
  absolute_path: 'path',
};

const REPLACE: Aliases = {
  old_string: 'oldText',
  new_string: 'newText',
  oldString: 'oldText',
  newString: 'newText',
  old_str: 'oldText',
  new_str: 'newText',
  old_text: 'oldText',
  new_text: 'newText',
};

export const ALIASES: Readonly<Record<string, Aliases>> = {
  bash: {
    cmd: 'command',
    script: 'command',
    timeoutSeconds: 'timeout',
    timeout_seconds: 'timeout',
    timeout_sec: 'timeout',
    timeout_s: 'timeout',
    timeoutMs: { to: 'timeout', divide: 1000 },
    timeout_ms: { to: 'timeout', divide: 1000 },
  },
  read: { ...PATH, start_line: 'offset', max_lines: 'limit' },
  edit: { ...PATH, ...REPLACE },
  write: { ...PATH, contents: 'content', file_text: 'content', text: 'content' },
};

function plain(value: unknown): value is Args {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scaled(value: unknown, divide: number): unknown {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number / divide : value;
}

function renamed(value: unknown, aliases: Aliases): unknown {
  if (!plain(value)) return value;
  const out: Args = { ...value };
  for (const [from, alias] of Object.entries(aliases)) {
    if (!Object.hasOwn(out, from)) continue;
    const { to, divide } = typeof alias === 'string' ? { to: alias, divide: 1 } : alias;
    if (!Object.hasOwn(out, to)) out[to] = divide === 1 ? out[from] : scaled(out[from], divide);
    delete out[from];
  }
  return out;
}

export function aliased(tool: string, args: unknown): unknown {
  const out = renamed(args, ALIASES[tool] ?? {});
  if (tool !== 'edit' || !plain(out)) return out;
  if (plain(out.edits)) return { ...out, edits: renamed(out.edits, REPLACE) };
  if (!Array.isArray(out.edits)) return out;
  return { ...out, edits: out.edits.map((edit) => renamed(edit, REPLACE)) };
}

function typeOf(property: { type?: unknown } | undefined): string {
  const type = property?.type;
  return typeof type === 'string' ? type : 'any';
}

function gave(args: unknown): string {
  if (!plain(args)) return '';
  const keys = Object.keys(args);
  return `; this call gave ${keys.length ? keys.join(', ') : 'nothing'}`;
}

export function takes(tool: string, schema: object, args?: unknown): string {
  const { properties = {}, required = [] } = schema as Schema;
  const listed = Object.entries(properties).map(
    ([key, property]) =>
      `${key} (${typeOf(property)}, ${required.includes(key) ? 'required' : 'optional'})`
  );
  return `${tool} takes: ${listed.join(', ')}${gave(args)}.`;
}
