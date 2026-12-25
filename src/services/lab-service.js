// The repair lab. It breaks a throwaway copy of the booking code on purpose, runs a real check on
// it, and replays how the AI team repaired it. The running site and its database are never used.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { AppError, NotFoundError } = require('../errors');
const { diffLines, presentEvents } = require('./lab-presenter');

const LAB = path.join(__dirname, '..', '..', 'lab');
const run = promisify(execFile);
const STATES = ['healthy', 'broken', 'repaired'];

class LabBusyError extends AppError {
  constructor() {
    super('Many people are using the lab right now. Please try again in a few seconds.', 503, 'lab_busy');
  }
}

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

function createLabService({ timeoutMs = 10_000, maxWaiting = 10 } = {}) {
  const { createPracticeCopy, ROOT } = require(path.join(LAB, 'practice-copy'));
  const cases = require(path.join(LAB, 'breaks')).map((item) => {
    const recording = readJson(path.join(LAB, 'recordings', `${item.id}.json`), null);
    return {
      ...item,
      brokenLines: diffLines(item.edits),
      repaired: recording?.hiddenTests === 'passed',
      recording: recording && {
        ...recording,
        events: presentEvents(recording.events),
        fixLines: diffLines(recording.edits),
      },
    };
  });
  const runs = readJson(path.join(LAB, 'recordings', 'runs.json'), []);

  function getCase(id) {
    const found = cases.find((item) => item.id === id);
    if (!found) throw new NotFoundError('There is no such break in the lab');
    return found;
  }

  async function runInCopy({ id, edits, recording }, state) {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'health-lab-')));
    try {
      createPracticeCopy(folder, {
        edits: [...(state === 'healthy' ? [] : edits), ...(state === 'repaired' ? recording.edits : [])],
      });
      // The copy gets no settings or secrets, may read only its own folder and packages,
      // and cannot write files or start programs.
      const packages = fs.realpathSync(path.join(ROOT, 'node_modules'));
      const { stdout } = await run(process.execPath, [
        '--no-warnings', '--permission', '--allow-addons', '--max-old-space-size=64',
        `--allow-fs-read=${folder}`, `--allow-fs-read=${packages}`,
        path.join(folder, 'lab', 'checks.js'), id,
      ], { cwd: folder, env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}, timeout: timeoutMs, windowsHide: true });
      return JSON.parse(stdout);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  // One check at a time keeps a small server responsive. People asking for the same check at the
  // same moment share one run.
  const waiting = new Map();
  let last = Promise.resolve();
  function check(id, state) {
    const item = getCase(id);
    if (!STATES.includes(state) || (state === 'repaired' && !item.repaired)) throw new NotFoundError('There is no such check');
    const key = `${id}/${state}`;
    if (waiting.has(key)) return waiting.get(key);
    if (waiting.size >= maxWaiting) throw new LabBusyError();
    const result = last.then(async () => {
      const started = performance.now();
      const outcome = await runInCopy(item, state);
      return { ...outcome, state, ms: Math.round(performance.now() - started) };
    }).finally(() => waiting.delete(key));
    waiting.set(key, result);
    last = result.catch(() => {});
    return result;
  }

  return { cases, runs, getCase, check };
}

module.exports = { createLabService, LabBusyError };
