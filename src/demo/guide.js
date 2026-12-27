// The short guide in the bar above a demo: follow one visit from the request to the doctor's notes.
const ROLES = {
  patient: { label: 'Patient', does: 'asks for a visit' },
  admin: { label: 'Administrator', does: 'books the time' },
  doctor: { label: 'Doctor', does: 'writes the notes' },
};

const STEPS = [
  { role: 'patient', text: 'Ask for a visit. The form is already filled in for you.', button: 'Open the form', to: () => '/appointments/new' },
  { role: 'admin', text: 'Your request is on the desk. Accept its time, or pick a doctor and a free time.', button: 'Go to the request', to: (visit) => `/dashboard#slip-${visit.id}` },
  { role: 'doctor', text: 'The visit is booked. Write down what happened.', button: 'Go to the visit', to: (visit) => `/dashboard#slip-${visit.id}` },
  { role: 'patient', text: 'The visit is over. Read what the doctor wrote.', button: 'Go to your slip', to: (visit) => `/dashboard#slip-${visit.id}` },
];
const STEP_FOR = { requested: 1, confirmed: 2, completed: 3 };

const stepFor = (visit) => (visit ? STEP_FOR[visit.status] : 0);

// Where a visitor should land after choosing a role.
function landingPage(role, visit) {
  const step = STEPS[stepFor(visit)];
  return step.role === role && visit ? step.to(visit) : '/dashboard';
}

function describeDemo(copy, now = Date.now()) {
  const visit = copy.visit();
  const index = stepFor(visit);
  const step = STEPS[index];
  const mine = step.role === copy.role;
  return {
    role: copy.role,
    roles: Object.entries(ROLES).map(([id, role]) => ({ id, ...role, current: id === copy.role, next: id === step.role && !mine })),
    visitId: visit?.id ?? null,
    minutesLeft: Math.max(1, Math.ceil((copy.endsAt - now) / 60_000)),
    step: {
      number: index + 1, of: STEPS.length, text: step.text, mine, role: step.role, roleLabel: ROLES[step.role].label,
      button: step.button, href: mine ? step.to(visit) : null, finished: index === STEPS.length - 1 && mine,
    },
  };
}

module.exports = { ROLES, describeDemo, landingPage };
