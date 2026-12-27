// Runs the AI in a program of its own: loading ADK takes seconds and would hold up the website.
// Started by program.js. All it gets is the key for Gemini, and all it can do is send messages.
const { createAgent } = require('./agent');

const waiting = new Map(); // tool call -> resolve
let calls = 0;

const agent = createAgent({
  createModels: (adk) => process.env.ASSISTANT_MODELS.split(',').map((model) => new adk.Gemini({ model, apiKey: process.env.GEMINI_API_KEY })),
});
agent.then(() => process.send({ type: 'ready' }), (error) => { console.error('the AI could not be loaded:', error.message); process.exit(1); });

async function answer({ id, ...question }) {
  const callTool = (name, args) => new Promise((resolve) => {
    calls += 1;
    waiting.set(calls, resolve);
    process.send({ type: 'tool', id, call: calls, name, args });
  });
  try {
    process.send({ type: 'answer', id, text: await (await agent).ask(question, callTool) });
  } catch (error) {
    // Only the kind of error: its text can repeat what the patient wrote.
    process.send({ type: 'failed', id, code: String(error.status || error.code || error.name).slice(0, 60) });
  }
}

process.on('message', (message) => {
  if (message.type === 'ask') answer(message);
  if (message.type === 'result') { waiting.get(message.call)?.(message.result); waiting.delete(message.call); }
});
process.on('disconnect', () => process.exit(0));
