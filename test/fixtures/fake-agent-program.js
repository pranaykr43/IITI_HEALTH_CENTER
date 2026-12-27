// Stands in for src/assistant/agent-program.js in tests. What it does depends on the message.
process.on('message', (message) => {
  if (message.type === 'result') return process.send({ type: 'answer', id: message.result.id, text: `the app said ${message.result.value}` });
  if (message.type !== 'ask') return undefined;
  if (message.text === 'crash') return process.exit(3);
  if (message.text === 'silence') return undefined;
  if (message.text === 'fail') return process.send({ type: 'failed', id: message.id, code: '429' });
  if (message.text === 'environment') return process.send({ type: 'answer', id: message.id, text: Object.keys(process.env).join(' ') });
  if (message.text === 'tool') return process.send({ type: 'tool', id: message.id, call: 1, name: 'anything', args: {} });
  return process.send({ type: 'answer', id: message.id, text: `heard ${message.text}` });
});
// "npm test" also starts this file by itself, without a parent to talk to. Then there is nothing to do.
if (process.send) process.send({ type: 'ready' });
