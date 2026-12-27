// What "working well" means, and when to raise an alarm. Change the numbers here.

const PAGE_LIMIT_MS = 500;
// Slow by design, so they get their own limit. Sign-in hashes passwords slowly to stop guessing,
// a lab check starts a separate program, Google sign-in waits for Google, and a chat message for the AI.
const OWN_LIMITS_MS = [
  [/^(GET|POST) \/lab\//, 5000],
  [/^POST .*(login|register|password|accounts|mfa)/, 2000],
  [/^GET \/auth\/google/, 2000],
  [/^POST \/api\/assistant\/messages$/, 100_000], // the AI has its own time limits
];

const WINDOW_MS = 2 * 60_000;
const MIN_REQUESTS = 10; // fewer visits than this say too little
const MIN_BAD = 3; // one unlucky visitor is not an outage
const MAX_SLOW_SHARE = 0.05;
const MAX_FAILED_SHARE = 0.01;
const MAX_WAIT_SECONDS = 120;
const MAX_WORKER_SILENCE_SECONDS = 60;
const MAX_MEMORY_MB = 300;

// The app is checked every ten seconds.
const BAD_CHECKS_TO_RAISE = 3;
const GOOD_CHECKS_TO_END = 6;

function limitFor(route) {
  const own = OWN_LIMITS_MS.find(([pattern]) => pattern.test(route));
  return own ? { limitMs: own[1], usual: false } : { limitMs: PAGE_LIMIT_MS, usual: true };
}

const percent = (part, whole) => `${Math.round((part / whole) * 1000) / 10}%`;
const count = (number, word) => `${number} ${word}${number === 1 ? '' : 's'}`;

function judgeShare(bad, total, maxShare, badText) {
  if (total < MIN_REQUESTS) return { state: 'unknown', text: 'Too few visits to judge right now' };
  const state = bad >= MIN_BAD && bad / total > maxShare ? 'bad' : 'ok';
  return { state, text: bad ? `${bad} of ${total} ${badText} (${percent(bad, total)})` : `None of ${total} ${badText}` };
}

const TARGETS = [
  {
    id: 'speed',
    name: 'Pages are fast',
    problem: 'Pages are slow',
    goal: '95 of 100 pages are ready within half a second',
    judge: ({ requests }) => judgeShare(requests.slow, requests.judged, MAX_SLOW_SHARE, 'pages were too slow'),
  },
  {
    id: 'errors',
    name: 'Pages work',
    problem: 'Pages are failing',
    goal: '99 of 100 pages open without a server error',
    judge: ({ requests }) => judgeShare(requests.failed, requests.judged, MAX_FAILED_SHARE, 'pages failed'),
  },
  {
    id: 'messages',
    name: 'Messages go out',
    problem: 'Messages are stuck',
    goal: 'No message waits longer than 2 minutes',
    judge: ({ queue }) => {
      if (!queue) return { state: 'bad', text: 'The message queue could not be read' };
      if (queue.oldestSeconds > MAX_WAIT_SECONDS) {
        return { state: 'bad', text: `The oldest of ${count(queue.waiting, 'message')} has waited ${Math.floor(queue.oldestSeconds / 60)} min` };
      }
      if (queue.workerSilentSeconds === null) return { state: 'unknown', text: 'The sender has not started yet' };
      if (queue.workerSilentSeconds > MAX_WORKER_SILENCE_SECONDS) {
        return { state: 'bad', text: `The sender has been silent for ${count(Math.floor(queue.workerSilentSeconds / 60), 'minute')}` };
      }
      return { state: 'ok', text: queue.waiting ? `${count(queue.waiting, 'message')} waiting` : 'Nothing is waiting' };
    },
  },
  {
    id: 'memory',
    name: 'Memory stays low',
    problem: 'Memory is running out',
    goal: `The app uses less than ${MAX_MEMORY_MB} MB`,
    judge: ({ memoryMb }) => (memoryMb === null
      ? { state: 'unknown', text: 'Not measured yet' }
      : { state: memoryMb > MAX_MEMORY_MB ? 'bad' : 'ok', text: `Using ${Math.round(memoryMb)} MB` }),
  },
];

// Waits for a few bad checks before raising an alarm, and for more good ones before ending it, so
// a single hiccup does not ring and a flickering problem does not ring twice.
function createAlarm({ active = false } = {}) {
  let bad = 0;
  let calm = 0;
  let isActive = active;
  return {
    get active() { return isActive; },
    next(state) {
      bad = state === 'bad' ? bad + 1 : 0;
      calm = state === 'bad' ? 0 : calm + 1;
      if (!isActive && bad >= BAD_CHECKS_TO_RAISE) {
        isActive = true;
        return 'raise';
      }
      if (isActive && calm >= GOOD_CHECKS_TO_END) {
        isActive = false;
        return 'end';
      }
      return null;
    },
  };
}

module.exports = { TARGETS, WINDOW_MS, PAGE_LIMIT_MS, BAD_CHECKS_TO_RAISE, GOOD_CHECKS_TO_END, limitFor, createAlarm };
