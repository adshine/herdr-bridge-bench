/** `/v1/exec`: runs an allowlisted program and streams its output lines as events. */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { HttpError } from './http-error.mjs';

const TIMEOUT_MS = 10_000;
const MAX_ECHO_BYTES = 8 * 1024;
const MAX_SEQ_LINES = 10_000;
const MAX_SEQ_VALUE = 1_000_000;

let nextId = 1;

/** The absolute program path for an allowed request. No shell is involved. */
function allowedProgram(cmd, args) {
  if (cmd === 'echo') {
    const bytes = args.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0);
    if (bytes > MAX_ECHO_BYTES) throw new HttpError(400, `echo is limited to ${MAX_ECHO_BYTES} bytes`);
    if (args.some((arg) => arg.includes('\0'))) throw new HttpError(400, 'arguments must not contain NUL');
    return '/bin/echo';
  }
  if (cmd === 'seq') {
    checkSeq(args);
    return '/usr/bin/seq';
  }
  throw new HttpError(400, 'command not allowed (use echo or seq)');
}

function checkSeq(args) {
  if (args.length < 1 || args.length > 3) throw new HttpError(400, 'seq takes 1 to 3 arguments');
  const numbers = args.map((arg) => (/^[+-]?\d+$/.test(arg) ? Number(arg) : NaN));
  if (!numbers.every((n) => Math.abs(n) <= MAX_SEQ_VALUE)) {
    throw new HttpError(400, `seq takes whole numbers up to ${MAX_SEQ_VALUE}`);
  }
  const last = numbers.at(-1);
  const first = numbers.length > 1 ? numbers[0] : 1;
  const step = numbers.length === 3 ? numbers[1] : 1;
  if (step === 0) throw new HttpError(400, 'seq step must not be 0');
  if (Math.floor(Math.abs(last - first) / Math.abs(step)) + 1 > MAX_SEQ_LINES) {
    throw new HttpError(400, `seq is limited to ${MAX_SEQ_LINES} lines`);
  }
}

/** Resolves to `{ lines, bytes }` once the program has ended and every line was published. */
export function run({ cmd, args }, hub) {
  const program = allowedProgram(cmd, args);
  const execId = nextId++;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env: {},
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const decoder = new StringDecoder('utf8');
    let rest = '';
    let lines = 0;
    let bytes = 0;
    const publish = (line) => hub.publish({ type: 'exec_chunk', execId, seq: lines++, line });

    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      const parts = (rest + decoder.write(chunk)).split('\n');
      rest = parts.pop();
      parts.forEach(publish);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      rest += decoder.end();
      if (rest) publish(rest);
      if (child.killed) reject(new HttpError(504, 'command timed out'));
      else if (code !== 0) reject(new Error(`${program} ended with ${code}`));
      else resolve({ lines, bytes });
    });
  });
}
