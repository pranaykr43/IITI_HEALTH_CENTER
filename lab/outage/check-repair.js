// The judge of a pull request with a repair. GitHub runs it on its own computer, so nobody has to
// believe the AI team's numbers. It plays the outage with the code before and after the repair.
//
//   node lab/outage/check-repair.js practice/change-counts-20261226-1510 before after
//
// Run it from the main branch: a pull request must not be able to change its own judge.
const fs = require('node:fs');
const path = require('node:path');
const { CASES } = require('./cases');
const { play } = require('./play');

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const alarmText = (test) => (test.alarmAt === null ? 'quiet' : `rang after ${seconds(test.alarmAt - test.releasedAt)}`);

// The branch says which outage it is: practice/<outage>-<date>-<time>
function outageOf(branch) {
  const id = /^practice\/([a-z-]+)-\d{8}-\d{6}$/.exec(branch)?.[1];
  if (!id || !Object.hasOwn(CASES, id)) throw new Error(`"${branch}" does not belong to an outage`);
  return id;
}

async function checkRepair({ outage, before, after }, replay = play) {
  const tests = [];
  const add = (title, wanted, result) => {
    tests.push({ title, wanted, ...result, ok: (result.alarmAt !== null) === (wanted === 'rings') });
    return tests.at(-1);
  };
  // Not every try on a busy computer brings the outage back, and without it nothing is proven.
  let broken = await replay({ case: outage, versions: { before } });
  if (broken.alarmAt === null) broken = await replay({ case: outage, versions: { before } });
  if (!add('Before the repair', 'rings', broken).ok) return { ok: false, tests, problems: ['The outage did not happen without the repair, so this shows nothing.'] };

  const { history } = broken;
  let repaired;
  let later;
  try {
    repaired = add('With the repair', 'quiet', await replay({ case: outage, versions: { before, after }, history }));
    later = add('With the repair and twice the history', 'quiet', await replay({ case: outage, versions: { before, after }, history: history * 2 }));
  } catch (error) {
    return { ok: false, tests, problems: [`The repair does not work: ${error.message}.`] };
  }
  const problems = [repaired, later].filter((test) => !test.ok).map((test) => `${test.title}: the alarm still rings.`);
  const other = [repaired, later].flatMap((test) => test.pages ?? []).filter((page) => !page.same).map((page) => `${page.address} for ${page.role}`);
  if (other.length) problems.push(`The repair changes what people see: ${[...new Set(other)].join(', ')}.`);
  return { ok: problems.length === 0, tests, problems };
}

function report({ ok, tests, problems }) {
  return [
    `## ${ok ? 'The repair ends the outage' : 'This repair is not proven'}`, '',
    'GitHub played the same outage on its own computer, with invented visitors.', '',
    '| | Alarm | Too slow | Longest wait |', '|---|---|---|---|',
    ...tests.map((test) => `| ${test.title} | ${alarmText(test)} | ${test.slow} of ${test.visits} visits | ${test.longestMs} ms |`), '',
    ...problems.map((problem) => `- ${problem}`),
    ...(ok ? ['Every page shows the same as before the repair.'] : []), '',
  ].join('\n');
}

// GitHub shows the report only to people who are signed in. Notes like this one can be read by everybody.
function note({ ok, tests, problems }) {
  const lines = [...tests.map((test) => `${test.title}: ${alarmText(test)}, ${test.slow} of ${test.visits} visits too slow, longest wait ${test.longestMs} ms`), ...problems];
  const text = lines.join('\n').replace(/%/g, '%25').replace(/\r?\n/g, '%0A');
  return `::${ok ? 'notice' : 'error'} title=${ok ? 'The repair ends the outage' : 'This repair is not proven'}::${text}`;
}

async function main([branch, before, after]) {
  const result = await checkRepair({ outage: outageOf(branch), before: path.resolve(before), after: path.resolve(after) });
  const text = report(result);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  console.log(note(result));
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => { console.error(error.message); process.exit(1); });
}

module.exports = { checkRepair, note, outageOf, report };
