// Makes a throwaway copy of the booking code, so a break never touches the real app.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// Only what the checks need. Pages, accounts, sign-in and settings are never copied.
const PARTS = [
  'src/db', 'src/domain', 'src/notifications/console-adapter.js',
  'src/services/appointment-service.js', 'src/errors.js', 'lab/clinic.js', 'lab/checks.js',
];

function replaceOnce(text, before, after, file) {
  const count = text.split(before).length - 1;
  if (count !== 1) throw new Error(`Expected one match in ${file}, found ${count}`);
  return text.replace(before, () => after);
}

function createPracticeCopy(folder, { edits = [], files = {} } = {}) {
  for (const part of PARTS) fs.cpSync(path.join(ROOT, part), path.join(folder, part), { recursive: true });
  // Its own package.json, so Node never looks outside this folder.
  fs.writeFileSync(path.join(folder, 'package.json'), '{"private":true,"type":"commonjs"}\n');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(folder, 'node_modules'), 'junction');
  for (const [file, before, after] of edits) {
    const target = path.join(folder, file);
    const text = fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    fs.writeFileSync(target, replaceOnce(text, before, after, file));
  }
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), text);
  return folder;
}

// The whole app instead of only the booking code, for the practice outage. This one does not hold
// up the website while it copies. `from` is another folder with the app, instead of today's code.
async function createAppCopy(folder, edits = [], from = ROOT) {
  await fs.promises.cp(path.join(from, 'src'), path.join(folder, 'src'), { recursive: true });
  for (const [file, before, after] of edits) {
    const target = path.join(folder, file);
    const text = (await fs.promises.readFile(target, 'utf8')).replace(/\r\n/g, '\n');
    await fs.promises.writeFile(target, replaceOnce(text, before, after, file));
  }
}

module.exports = { ROOT, PARTS, createPracticeCopy, createAppCopy };
