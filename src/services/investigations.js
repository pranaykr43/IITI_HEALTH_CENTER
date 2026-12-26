// The recorded investigations of the practice outages, ready for the page. The AI team writes the
// recordings. Nothing here runs an AI.
const fs = require('node:fs');
const path = require('node:path');
const { diffLines, presentEvents } = require('./lab-presenter');

const FOLDER = path.join(__dirname, '..', '..', 'lab', 'recordings', 'outages');
const STORIES = [
  { id: 'change-counts', title: 'Slow right after a release', summary: 'Three changes went live together, and two of them look alike. Which one makes everybody wait?' },
  { id: 'last-change', title: 'Slow, but not in the database', summary: 'The page is slow, and yet most of its time is not spent on queries. The answer is in the code.' },
  { id: 'report-program', title: 'The release that did nothing wrong', summary: 'The trouble starts seconds after a release that looks guilty. It is not.' },
];
const READERS = [
  { id: 'graph_reader', name: 'Graph reader', sees: 'Sees only how long visitors waited' },
  { id: 'log_reader', name: 'Log reader', sees: 'Sees only the log and the alarm’s numbers' },
  { id: 'change_reader', name: 'Change reader', sees: 'Sees only the code that went live' },
];
const WIDTH = 320;
const HEIGHT = 170;
const TOP = 22; // room for the labels
const SLOW_MS = 500;

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const round = (value) => Math.round(value * 10) / 10;

// One small chart for each time the outage was played. All of them share their axes, so they can be compared.
function drawExperiments(experiments) {
  const end = Math.max(...experiments.flatMap((item) => [item.alarmAt ?? 0, ...item.dots.map(([at]) => at)]));
  const highest = Math.max(1000, ...experiments.flatMap((item) => item.dots.map(([, ms]) => ms))) * 1.08;
  const x = (at) => round(6 + (at / end) * (WIDTH - 12));
  const y = (ms) => round(HEIGHT - 6 - (ms / highest) * (HEIGHT - 6 - TOP));
  return experiments.map((item) => ({
    ...item,
    rang: item.alarmAt !== null,
    alarmAfter: item.alarmAt === null ? null : seconds(item.alarmAt - item.releasedAt),
    longest: item.longestMs < 1000 ? `${item.longestMs} ms` : seconds(item.longestMs),
    chart: {
      width: WIDTH, height: HEIGHT, top: TOP, limitY: y(SLOW_MS), releaseX: x(item.releasedAt), alarmX: item.alarmAt === null ? null : x(item.alarmAt),
      dots: item.dots.map(([at, ms]) => ({ x: x(at), y: y(ms), slow: ms > SLOW_MS })),
    },
  }));
}

function present(story, recording) {
  // Ideas that the experiment proved wrong, in the detective's own words.
  const wrong = new Map(recording.experiments.filter((test) => test.kind === 'without' && test.alarmAt !== null).map(({ without }) => {
    const said = recording.events.find(({ who, what }) => who === 'detective' && what.startsWith('Suspects') && what.includes(without));
    return [without, said?.what.replace(/^Suspects (?:the program [^ ]+\.|[^"]*"[^"]*"\.) /, '') ?? ''];
  }));
  const suspects = [...recording.changes, ...recording.programs.map((name) => ({ id: name, title: 'A program that signs in as the desk' }))];
  return {
    ...story,
    ...recording,
    minutes: Math.max(1, Math.round(recording.seconds / 60)),
    readers: READERS.map((reader) => ({ ...reader, facts: recording.facts[reader.id] })),
    suspects: suspects.map((item) => ({ ...item, guilty: item.id === recording.suspect, why: recording.ruledOut.find((other) => other.suspect === item.id)?.why, wrongIdea: wrong.get(item.id) })),
    experiments: drawExperiments(recording.experiments),
    fixLines: diffLines(recording.edits),
    events: presentEvents(recording.events),
  };
}

function loadInvestigations(folder = FOLDER) {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
  const has = (name) => fs.existsSync(path.join(folder, name));
  return {
    items: STORIES.filter(({ id }) => has(`${id}.json`)).map((story) => present(story, read(`${story.id}.json`))),
    runs: has('runs.json') ? read('runs.json') : [],
  };
}

// The same story in a few lines, for a visitor who is on call and in a hurry.
function shorten(item) {
  const guilty = item.suspects.find((suspect) => suspect.guilty);
  const first = (id) => item.readers.find((reader) => reader.id === id).facts[0]?.text;
  const about = item.readers.find((reader) => reader.id === 'change_reader').facts.find((fact) => fact.sources.includes(guilty.id))?.text;
  const test = (kind) => item.experiments.findLast((experiment) => experiment.kind === kind);
  const result = (kind) => (test(kind).rang ? 'the alarm rings' : 'no alarm');
  return [
    { name: 'Graph', text: first('graph_reader') },
    { name: 'Log', text: first('log_reader') },
    { name: 'Changes', text: about ?? first('change_reader') },
    { name: 'Detective', text: `Suspects ${guilty.id}: ${guilty.title}.` },
    { name: 'Rules', text: `Plays the outage again without ${guilty.id}: ${result('without')}. The cause is proven.`, tone: 'good' },
    { name: 'Repairer', text: item.repair },
    { name: 'Rules', text: `Plays it again with the repair: ${result('repair')}. Every page shows the same as before.`, tone: 'good' },
  ].filter((step) => step.text);
}

module.exports = { loadInvestigations, shorten };
