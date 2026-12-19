import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { ExecutionError, err, ok } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { aliased, TOOL_RESULTS, takes, toolResults } from '../../dist/index.js';
import { toolResults as fromSubpath } from '../../dist/tool-results.js';
import { ask, live, rig, until } from './rig.mjs';

const DOT =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const dir = await mkdtemp(join(tmpdir(), 'tool-results-'));
after(() => rm(dir, { recursive: true, force: true }));

const lines = (from, to) => {
  let text = '';
  for (let n = from; n <= to; n += 1) text += `${n}\n`;
  return text;
};

function scripted(scripts) {
  const calls = [];
  const files = new NodeExecutionEnv({ cwd: dir });
  const env = new Proxy(files, {
    get(target, key) {
      if (key === 'exec')
        return async (command, options, context) => {
          calls.push({ command, options });
          const say = (text, info = {}) =>
            options.onOutput?.(text, context, { stream: 'stdout', ...info });
          return scripts[command](say, options);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { env, calls };
}

async function session(scripts, options = {}) {
  const shell = scripted(scripts);
  const r = rig({ env: () => shell.env });
  const { tools: given, ...rest } = options;
  const tools = given ?? CodingTools.tools;
  const extension = given ? defineExtension({ name: 'small-tools', tools }) : CodingTools;
  const opened = await r.open([extension, toolResults(tools, rest)]);
  const seen = { results: [], tools: undefined };
  const step = (name, args) => {
    r.faux.appendResponses([
      (context) => {
        seen.tools = [
          ...(context.tools ?? []),
          ...context.messages.flatMap((message) => message.toolsAdded ?? []),
        ];
        return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });
      },
      (context) => {
        const message = context.messages.at(-1);
        seen.results.push({
          error: message.isError,
          text: message.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join(''),
          kinds: message.content.map((part) => part.type),
        });
        return fauxAssistantMessage('Done.');
      },
    ]);
  };
  const call = async (name, args) => {
    step(name, args);
    await ask(opened.root, `Use ${name}.`);
    return seen.results.at(-1);
  };
  return { ...opened, ...shell, r, seen, call };
}

test('the extension is exported from the root and its subpath', () => {
  assert.equal(fromSubpath, toolResults);
  assert.equal(toolResults(CodingTools.tools).name, TOOL_RESULTS);
  assert.deepEqual(aliased('bash', { cmd: 'ls', timeout_ms: 1500 }), {
    command: 'ls',
    timeout: 1.5,
  });
  assert.equal(
    takes('bash', { properties: { command: { type: 'string' } }, required: ['command'] }, {}),
    'bash takes: command (string, required); this call gave nothing.'
  );
});

test('a long output keeps its start and its end, with a note naming the omitted lines and the file', async () => {
  const { call, calls } = await session({
    'seq 1 3000': async (say) => {
      for (let n = 1; n <= 3000; n += 500) say(lines(n, n + 499));
      return ok({ exitCode: 0, spillPath: '/tmp/full output.log' });
    },
  });
  const long = await call('bash', { command: 'seq 1 3000' });
  assert.equal(calls[0].options.window, undefined);
  assert.match(
    long.text,
    /^1\n2\n3\n[\s\S]*\n666\n\[… lines 667–1667 of 3000 omitted \(\d+\.\dKB\); sed -n '667,1667p' '\/tmp\/full output\.log' prints them …\]\n1668\n[\s\S]*\n3000\n/
  );
  assert.match(long.text, /\[warn\] Output truncated to its start and end/);
  assert.match(long.text, /\[info\] Full output: \/tmp\/full output\.log/);
});

test('a small window keeps the note and the end inside it', async () => {
  const pi = CodingTools.tools.find((tool) => tool.name === 'bash');
  const bash = { ...pi, outputLimits: { retain: 'tail', maxBytes: 160, maxLines: 6 } };
  const { call } = await session(
    {
      wide: async (say) => {
        say(`${'x'.repeat(5000)}\n${lines(1, 20)}`);
        return ok({ exitCode: 0, spillPath: `/tmp/${'long-name-'.repeat(8)}.log` });
      },
    },
    { tools: [bash] }
  );
  const result = await call('bash', { command: 'wide' });
  const text = result.text.slice(0, result.text.indexOf('<harness>'));
  assert.ok(Buffer.byteLength(text) <= 160, text);
  assert.match(text, /^\[…\]\n16\n17\n18\n19\n20\n$/);
  assert.doesNotMatch(result.text, /Output truncated to its end/);
});

test('an environment that gives the start and the end with a skip between is shown with that gap', async () => {
  const { call } = await session({
    build: async (say) => {
      say(lines(1, 100));
      const tail = lines(9901, 10000);
      say(tail, { skipped: { bytes: 123456, newlines: 9800, endsWithNewline: true } });
      return ok({ exitCode: 2 });
    },
  });
  const result = await call('bash', { command: 'build' });
  assert.equal(result.error, true);
  assert.match(
    result.text,
    /^1\n[\s\S]*\n100\n\[… lines 101–9900 of 10000 omitted \(120\.6KB\); the full output was not saved …\]\n9901\n[\s\S]*\n10000\n/
  );
  assert.match(result.text, /Command exited with code 2/);
});

test('progress bars collapse to their last frame, and a quiet partial line shows live', async () => {
  const timers = [];
  const setTimer = (callback) => {
    timers.push(callback);
    return () => timers.splice(timers.indexOf(callback), 1);
  };
  const shown = [];
  let watch;
  const s = await session(
    {
      progress: async (say) => {
        say('10%\r50%\r100%\ndone\n');
        return ok({ exitCode: 0 });
      },
      download: async (say) => {
        say('Downloading...');
        for (const timer of timers.splice(0)) timer();
        shown.push(await watch('Downloading...'));
        say(' done\n');
        return ok({ exitCode: 0 });
      },
    },
    { setTimer }
  );
  watch = (text) =>
    until(async () => {
      s.r.time.now += 1000;
      const state = await live(s.harness, s.root);
      return state?.tools?.find((slot) => slot.output === text)?.output;
    });
  assert.equal((await s.call('bash', { command: 'progress' })).text, '100%\ndone\n');
  assert.equal((await s.call('bash', { command: 'download' })).text, 'Downloading... done\n');
  assert.deepEqual(shown, ['Downloading...']);
});

test('other harnesses’ argument names reach the tool, milliseconds as seconds', async () => {
  const { call, calls } = await session({
    'echo aliased': async (say) => {
      say('aliased\n');
      return ok({ exitCode: 0 });
    },
  });
  const result = await call('bash', { cmd: 'echo aliased', timeoutMs: 2500 });
  assert.equal(result.text, 'aliased\n');
  assert.equal(calls[0].command, 'echo aliased');
  assert.equal(calls[0].options.timeout, 2.5);
});

test('invalid arguments list what the tool takes and what the call gave', async () => {
  const { call, calls } = await session({});
  const result = await call('bash', { comand: 'echo typo' });
  assert.equal(result.error, true);
  assert.match(result.text, /Validation failed for tool "bash"/);
  assert.match(
    result.text,
    /\nbash takes: command \(string, required\), timeout \(number, optional\); this call gave comand\./
  );
  assert.equal(calls.length, 0);
});

test('a default timeout is named in the description and in the error of a command it stopped', async () => {
  const stopped = async (say) => {
    say('partial\n');
    return err(new ExecutionError('timeout', 'timed out'));
  };
  const { call, calls, seen } = await session({ slow: stopped }, { timeout: 300 });
  const byDefault = await call('bash', { command: 'slow' });
  assert.equal(calls[0].options.timeout, 300);
  assert.equal(byDefault.error, true);
  assert.match(
    byDefault.text,
    /^partial\n[\s\S]*Command timed out after 300 seconds \(the default\): give it a longer timeout if it needs one, or make it quicker\./
  );
  const bash = seen.tools.find((tool) => tool.name === 'bash');
  assert.match(bash.description, /timeout is in seconds, 300 by default\./);
  assert.equal(
    bash.parameters.properties.timeout.description,
    'Timeout in seconds (optional, 300 by default)'
  );
  const own = await call('bash', { command: 'slow', timeout: 5 });
  assert.equal(calls[1].options.timeout, 5);
  assert.match(own.text, /Command timed out after 5 seconds\n/);
  assert.doesNotMatch(own.text, /the default/);
});

test('without a default timeout, none is given and the description says so', async () => {
  const { call, calls, seen } = await session({
    quick: async () => ok({ exitCode: 0 }),
  });
  await call('bash', { command: 'quick' });
  assert.equal(calls[0].options.timeout, undefined);
  const bash = seen.tools.find((tool) => tool.name === 'bash');
  assert.match(
    bash.description,
    /keeps its start and end.*timeout is in seconds, none by default\./
  );
});

test('write says what it wrote, edit shows the changed lines, and an image read names its file', async () => {
  const { call } = await session({});
  const path = join(dir, 'notes.txt');
  const write = await call('write', { file_path: path, contents: 'one\ntwo\nthree\n' });
  assert.equal(write.text, `Wrote ${path} (3 lines, 14 bytes).`);
  const edit = await call('edit', { path, old_string: 'two', new_string: 'TWO' });
  assert.match(
    edit.text,
    /^Edited .*notes\.txt \(1 replacement\)\. Changed lines \(- old, \+ new\):\n[\s\S]*-2 two\n\+2 TWO/
  );
  assert.equal(await readFile(path, 'utf8'), 'one\nTWO\nthree\n');
  const image = join(dir, 'dot.png');
  await writeFile(image, Buffer.from(DOT, 'base64'));
  const read = await call('read', { path: image });
  assert.deepEqual(read.kinds.slice(0, 2), ['text', 'image']);
  assert.match(read.text, /^\S+dot\.png \(image\/png, 70 bytes\)/);
});
