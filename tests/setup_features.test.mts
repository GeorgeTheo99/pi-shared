import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import setupExtension from '../extensions/setup/index.ts';
import { parseFeatures, runFeaturesBackend } from '../extensions/setup/backend.ts';
import { CAPABILITIES } from '../extensions/setup/capabilities.ts';

const jobs = { id: 'pi-jobs', label: 'Pi Jobs', description: 'Schedule Pi tasks', status: 'Available', isNew: true };
const catalog = { schemaVersion: 1, features: [
  { ...jobs, command: 'must-not-run' },
  { ...jobs, id: 'search', label: 'Web search', status: 'Connected', isNew: false },
  { ...jobs, id: 'models', label: 'Native providers', status: 'Configured', isNew: false },
  { ...jobs, id: 'future', label: 'Unknown feature' },
] };

test('feature inventory accepts only bounded display fields and safe identifiers', () => {
  assert.deepEqual(parseFeatures(JSON.stringify(catalog))[0], { id: 'pi-jobs', label: 'Pi Jobs', status: 'Available', isNew: true });
  const rejects = (bad: unknown) => assert.throws(() => parseFeatures(JSON.stringify(bad)), /malformed/);
  rejects(null);
  rejects({ ...catalog, schemaVersion: 2 });
  for (const features of [{}, [null], [jobs, jobs], [jobs, { ...jobs, id: 'models' }], Array(51).fill({ id: 'future' })]) {
    rejects({ schemaVersion: 1, features });
  }
  for (const fields of [{ id: 'a;exit' }, { id: '--help' }, { label: 'x\nReset' }, { status: '\x1b[31m' }, { label: 'a\u202eb' }, { status: 'a'.repeat(49) },
    { description: 42 }, { isNew: 'false' }]) {
    rejects({ schemaVersion: 1, features: [{ ...jobs, ...fields }] });
  }
  assert.throws(() => parseFeatures('é'.repeat(32769)), /size limit/);
});

const printCatalog = `console.log(JSON.stringify(${JSON.stringify(catalog)}));`;
function fixture(t: TestContext, body = printCatalog) {
  const dir = mkdtempSync(join(tmpdir(), 'setup features-'));
  const backend = join(dir, 'backend');
  const marker = join(dir, 'calls');
  const prior = { PI_SHARED_SETUP_BIN: process.env.PI_SHARED_SETUP_BIN, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(backend, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2))+'\\n');\n${body}`, { mode: 0o700 });
  process.env.PI_SHARED_SETUP_BIN = backend;
  process.env.PI_CODING_AGENT_DIR = dir;
  const menus: string[][] = [], notices: string[] = [];
  let command: any, shutdown: any;
  setupExtension({ on(name: string, fn: any) { if (name === 'session_shutdown') shutdown = fn; },
    registerCommand(_name: string, cmd: any) { command = cmd; } } as any);
  const run = (args: string, selection?: string, onLoader?: (loader: any) => void) => command.handler(args, {
    mode: 'tui', isIdle: () => true, cwd: dir,
    ui: { notify: (text: string) => notices.push(text),
      select: async (_title: string, options: string[]) => { menus.push(options); return menus.length === 1 ? selection : undefined; },
      custom: (factory: any) => new Promise(resolve => { const loader = factory({}, {}, {}, resolve); onLoader?.(loader); }),
    },
  });
  const calls = () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { dir, backend, menus, notices, run, calls, shutdown };
}

test('only opening /setup reads the current profile inventory; no duplicate rows', async t => {
  const f = fixture(t);
  assert.deepEqual(f.calls(), []);
  await f.run('', '[New] Pi Jobs · Available');
  assert.deepEqual(f.menus, [['[New] Pi Jobs · Available', 'Web search · Connected', 'Native providers · Configured', '[New] Unknown feature · Available',
    ...CAPABILITIES.filter(item => !['search', 'models'].includes(item.id)).map(item => item.label), 'Cancel']]);
  assert.deepEqual(f.notices, ['Run in a separate terminal:\npi-shared features pi-jobs']);
  for (const id of ['pi-jobs', 'model-gateway', 'omlx']) {
    await f.run(id);
    assert.equal(f.notices.at(-1), `Run in a separate terminal:\npi-shared features ${id}`);
  }
  await f.run('omlx --yes');
  assert.match(f.notices.at(-1)!, /Usage/);
  assert.deepEqual(f.calls(), [['features', '--json', '--agent-dir', f.dir]]);
});

test('a future feature uses only the fixed manager handoff, not backend text', async t => {
  const f = fixture(t);
  await f.run('', '[New] Unknown feature · Available');
  assert.deepEqual(f.notices, ['Open Manage features in a separate terminal:\npi-shared features']);
  assert.equal(f.calls().length, 1);
});

test('a catalog selection opens the existing search wizard; cancel does not probe further', async t => {
  const f = fixture(t);
  await f.run('', 'Web search · Connected');
  assert.ok(f.menus[1].includes('Local Brave-backed search'));
  assert.equal(f.calls().length, 1);
  assert.deepEqual(f.notices, []);
});

test('unsupported commands, invalid reports and nonzero exits fall back without printing output', async t => {
  const f = fixture(t, `console.log('old usage');process.exitCode=2;`);
  await assert.rejects(runFeaturesBackend(f.backend, 'relative', new AbortController().signal), /absolute/);
  assert.deepEqual(f.calls(), []);
  await f.run('');
  for (const body of [`console.log('not json')`, `${printCatalog}process.exitCode=1;`]) {
    writeFileSync(f.backend, `#!${process.execPath}\n${body}`);
    await f.run('');
  }
  assert.equal(f.menus.length, 3);
  for (const menu of f.menus) assert.ok(menu.includes('Web search & research'));
  assert.deepEqual(f.notices, []);
});

for (const reason of ['Esc', 'shutdown']) {
  test(`${reason} during feature discovery cancels instead of opening the fallback menu`, async t => {
    const f = fixture(t, 'setInterval(() => {}, 1000);');
    let cleanup: Promise<void> | undefined;
    await f.run('', undefined, loader => {
      if (reason === 'Esc') loader.controller.abort();
      else cleanup = f.shutdown();
    });
    await cleanup;
    assert.deepEqual(f.menus, []);
    assert.deepEqual(f.notices, []);
  });
}
