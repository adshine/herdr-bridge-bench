/**
 * Runs the 42 contract checks of bench/run.mjs against both C++ binaries, with Node as reference.
 *
 *   node verify/contract.mjs
 *   node verify/contract.mjs speed --quick    one load pass per engine, a sanity check and not a result
 *
 * The checks are not copied here: bench/run.mjs is read, told about two more engines and pointed at
 * its own work folder, then run. Nothing in bench/ is written.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = import.meta.dirname;
const bench = resolve(here, '../../bench');
const build = resolve(process.env.BUILD ?? join(here, '../build'));
const work = mkdtempSync(join(tmpdir(), 'cpp-contract-'));

let source = readFileSync(join(bench, 'run.mjs'), 'utf8');
function change(from, to) {
  if (source.split(from).length !== 2) throw new Error(`bench/run.mjs has changed, expected once: ${from}`);
  source = source.replace(from, () => to);
}
change(`dirname(fileURLToPath(import.meta.url))`, JSON.stringify(bench));
change(`'./lib/net.mjs'`, JSON.stringify(join(bench, 'lib/net.mjs')));
change(`join(tmpdir(), 'bridge-bench')`, JSON.stringify(work));
change(`const ENGINES = {`, `const ENGINES = {
  'cpp-clang': { cmd: [${JSON.stringify(join(build, 'bridge-clang'))}] },
  'cpp-ftlc': { cmd: [${JSON.stringify(join(build, 'bridge-ftlc'))}] },`);
change(`Object.keys(ENGINES).filter((e) => !ONLY || e === ONLY)`, `['cpp-clang', 'cpp-ftlc', 'node']`);
change(`if (!QUICK && !ONLY) writeFileSync(FILE, `, `if (false) writeFileSync(FILE, `);
change(`log(\`contract \${e}:`, `for (const c of R[e].smoke.checks) console.log(c.pass ? '  ok  ' : '  FAIL', c.name);\n      log(\`contract \${e}:`);

const script = join(work, 'run.mjs');
writeFileSync(script, source);
const { status } = spawnSync(process.execPath, [script, ...(process.argv.length > 2 ? process.argv.slice(2) : ['contract'])], { stdio: 'inherit', env: { PORT: '18890', ...process.env } });
rmSync(work, { recursive: true, force: true });
process.exit(status ?? 1);
