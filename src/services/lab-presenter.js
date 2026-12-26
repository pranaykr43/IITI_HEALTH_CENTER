// Turns the AI team's raw log into sentences a visitor can follow.

const TEAM = [
  { id: 'triage', name: 'Triage', job: 'reads the complaint' },
  { id: 'reproducer', name: 'Tester', job: 'proves the bug with a test' },
  { id: 'master', name: 'Lead', job: 'decides if it is a real bug' },
  { id: 'fixer', name: 'Fixer', job: 'finds the cause and changes the code' },
  { id: 'bar_raiser', name: 'Bar raiser', job: 'tries to break the fix' },
  { id: 'acceptance', name: 'Acceptance', job: 'checks every promise was kept' },
];
const NAMES = {
  ...Object.fromEntries(TEAM.map(({ id, name }) => [id, name])), code: 'Rules', watcher: 'Watcher',
  graph_reader: 'Graph', log_reader: 'Log', change_reader: 'Changes', detective: 'Detective', repairer: 'Repairer',
};

const PHRASES = [
  [/^new feedback:.*/, () => 'The complaint arrives.'],
  [/^read (.+)$/, (files) => {
    const count = files.split(', ').length;
    return count === 1 ? `Reads ${files}.` : `Reads ${count} files.`;
  }],
  [/^change (.+?) -> refused: .*/, (file) => `Tries to change ${file}. The edit does not apply.`],
  [/^change (.+)$/, (file) => `Changes ${file}.`],
  [/^look at (.+)$/, (which) => `Looks at the code of ${which}.`],
  [/^ask how the database runs ([\s\S]+)$/, (sql) => `Asks the database how it runs \`${sql}\`.`],
  [/^run tests: passed$/, () => 'Runs all tests. They pass.', 'good'],
  [/^run tests: (.+)$/, () => 'Runs all tests. Some fail.', 'bad'],
  [/^try a test: passed$/, () => 'Writes a test to attack the fix. The fix holds.', 'good'],
  [/^try a test: failed$/, () => 'Writes a test to attack the fix. It fails.', 'bad'],
  [/^try a test: could not run$/, () => 'Writes a test that does not run.'],
  [/^try a test -> refused: .*/, () => 'Writes a test that the safety filter refuses.'],
  [/^test FAILS on the current code.*/, () => 'Runs the new test on the broken app. It fails, so the bug is real.', 'bad'],
  [/^test passes: asking once.*/, () => 'Runs the new test. It passes, so the tester is asked once if it really recreates the complaint.'],
  [/^test passes: no problem shown$/, () => 'Runs the new test. It passes, so no bug is shown.'],
  [/^reproduction unusable: (.+)$/, (why) => `Sends the test back: ${why}`, 'bad'],
  [/^bug: ([\s\S]+)$/, (why) => `It is a real bug. ${why}`],
  [/^created (.+)$/, (ticket) => `Opens ticket ${ticket}.`],
  [/^round (\d+) done: ([\s\S]+)$/, (round, cause) => `Found the cause. ${cause}`],
  [/^all tests pass$/, () => 'Every test passes. The fix goes to review.', 'good'],
  [/^tests still fail$/, () => 'Tests still fail. The work goes back to the fixer.', 'bad'],
  [/^approved: ([\s\S]+)$/, (why) => `Approves the fix. ${why}`, 'good'],
  [/^REJECTED with proof: ([\s\S]+)$/, (why) => `Rejects the fix, with a failing test as proof. ${why}`, 'bad'],
  [/^rejection ignored, no proof: (.+)$/, (why) => `The bar raiser objected but had no proof (${why}). No proof, no block.`],
  [/^every criterion is met$/, () => 'Every promise in the ticket is kept.', 'good'],
  [/^not met: (.+)$/, (which) => `Not kept yet: ${which}. Back to the fixer.`, 'bad'],
  [/^(\S+) is busy \(.+\), switching to (.+)$/, (from, to) => `The free AI model ${from} is busy, so ${to} takes over.`],
  [/^(\S+) is busy \(.+\), waiting.*/, (from) => `The free AI model ${from} is busy. The team waits a minute.`],
];

// The acceptance agent uses the same tool as the bar raiser, but to check, not to attack.
const ACCEPTANCE_PHRASES = [
  [/^try a test: passed$/, () => 'Checks the promises with a test of its own. It passes.', 'good'],
  [/^try a test: failed$/, () => 'Checks the promises with a test of its own. It fails, so it looks closer.', 'bad'],
];

function presentEvents(events) {
  return events.filter(({ what }) => what !== 'list files').map(({ at, who, what, code, tone: given }) => {
    let text = what;
    let tone = given || 'plain';
    const phrases = who === 'acceptance' ? [...ACCEPTANCE_PHRASES, ...PHRASES] : PHRASES;
    for (const [pattern, phrase, phraseTone = 'plain'] of phrases) {
      const match = pattern.exec(what);
      if (!match) continue;
      text = phrase(...match.slice(1));
      tone = phraseTone;
      break;
    }
    return { at, who, name: NAMES[who] || who, text, tone, code };
  });
}

// Shows edits the way developers know them: '-' for removed lines, '+' for added ones.
function diffLines(edits) {
  return edits.map(([file, before, after]) => {
    const [a, b] = [before, after].map((text) => text.replace(/\n$/, '').split('\n'));
    const common = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
      }
    }
    const lines = [];
    let [i, j] = [0, 0];
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        lines.push({ sign: ' ', text: a[i] });
        i += 1;
        j += 1;
      } else if (i < a.length && (j === b.length || common[i + 1][j] >= common[i][j + 1])) {
        lines.push({ sign: '-', text: a[i] });
        i += 1;
      } else {
        lines.push({ sign: '+', text: b[j] });
        j += 1;
      }
    }
    return { file, lines };
  });
}

module.exports = { TEAM, presentEvents, diffLines };
