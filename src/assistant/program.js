// Starts the AI program when somebody writes, passes questions to it, and stops it when it is idle.
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { AppError } = require('../errors');

const FILE = path.join(__dirname, 'agent-program.js');
const DAY_MS = 24 * 60 * 60_000;

const away = (code) => new AppError('The AI is not available right now', 503, code);

function createAssistantProgram({
  apiKey, models, dailyLimit, logger, file = FILE, now = Date.now, startMs = 60_000, answerMs = 30_000, idleMs = 10 * 60_000, atOnce = 4,
  perVisitor = 30, // typed messages an hour, so one visitor cannot use up the free limit for everybody
}) {
  let child = null;
  let ready = null;
  let idle = null;
  let count = 0;
  let day = null;
  let nextId = 0;
  const open = new Map(); // question -> { resolve, reject, onTool }

  function stop() {
    clearTimeout(idle);
    const old = child;
    child = null;
    ready = null;
    if (old) old.kill();
    for (const { reject } of open.values()) reject(away('assistant_stopped'));
  }

  function start() {
    // The database, the other keys and the settings stay out of reach of the AI program.
    const env = { GEMINI_API_KEY: apiKey, ASSISTANT_MODELS: models.join(','), NODE_ENV: process.env.NODE_ENV || '', PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '' };
    const started = fork(file, [], { env, execArgv: ['--max-old-space-size=160'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child = started;
    // Pages go first when the processor is busy.
    try { os.setPriority(started.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it already ended */ }
    ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(away('assistant_slow_start')); if (child === started) stop(); }, startMs);
      started.on('message', (message) => { if (message.type === 'ready') { clearTimeout(timer); resolve(); } });
      started.once('exit', () => { clearTimeout(timer); reject(away('assistant_crashed')); });
    });
    ready.catch(() => {});
    started.on('error', () => {});
    started.on('message', async (message) => {
      const question = open.get(message.id);
      if (!question) return;
      if (message.type === 'answer') question.resolve(String(message.text));
      if (message.type === 'failed') question.reject(away(`model_${message.code}`));
      if (message.type === 'tool') {
        const result = await question.onTool(message.name, message.args);
        if (started.connected) started.send({ type: 'result', call: message.call, result });
      }
    });
    started.once('exit', (code) => {
      if (child !== started) return;
      logger.warn({ component: 'assistant', code }, 'the AI program ended; the next message starts it again');
      stop();
    });
  }

  function leftToday() {
    const today = Math.floor(now() / DAY_MS);
    if (today !== day) { day = today; count = 0; }
    return Math.max(0, dailyLimit - count);
  }

  function stopWhenIdle() {
    clearTimeout(idle);
    if (open.size || !child) return;
    idle = setTimeout(stop, idleMs);
    idle.unref();
  }

  const visitors = new Map(); // address -> { count, until }
  function mayWrite(visitor) {
    for (const [address, { until }] of visitors) if (until <= now()) visitors.delete(address);
    const known = visitors.get(visitor) ?? { count: 0, until: now() + 60 * 60_000 };
    known.count += 1;
    visitors.set(visitor, known);
    return known.count <= perVisitor;
  }

  return {
    mayWrite,
    // Loading takes a while, so it begins when somebody opens the chat, not when they press Send.
    warmUp() {
      if (!apiKey) return;
      if (!child) start();
      stopWhenIdle();
    },
    available: () => Boolean(apiKey) && leftToday() > 0,
    // onTool(name, args) is called for everything the AI wants to do, and returns the result.
    async ask(question, onTool) {
      if (!apiKey) throw away('assistant_off');
      if (!leftToday()) throw away('assistant_daily_limit');
      if (open.size >= atOnce) throw away('assistant_busy');
      count += 1;
      clearTimeout(idle);
      nextId += 1;
      const id = nextId;
      let timer;
      try {
        const answer = new Promise((resolve, reject) => { open.set(id, { resolve, reject, onTool }); });
        answer.catch(() => {});
        if (!child) start();
        const mine = child;
        await ready;
        timer = setTimeout(() => open.get(id)?.reject(away('assistant_timeout')), answerMs);
        if (!mine.connected) throw away('assistant_crashed');
        mine.send({ type: 'ask', id, ...question });
        return await answer;
      } catch (error) {
        logger.warn({ component: 'assistant', code: error.code }, 'the AI could not answer');
        throw error;
      } finally {
        clearTimeout(timer);
        open.delete(id);
        stopWhenIdle();
      }
    },
    close: stop,
  };
}

module.exports = { createAssistantProgram };
