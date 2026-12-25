// The watchdog's checks. Each one uses the clinic like real people would, writes down what
// happened, and says whether the rule was kept. They only look at results, never at the code.
const { createClinic } = require('./clinic');

const MONDAY = '2030-01-07';

function attempt(action) {
  try {
    return { value: action() };
  } catch (error) {
    // Messages from the app itself are safe to show. Anything else is a crash.
    return { refused: error.statusCode ? error.message : `The app crashed: ${error.code || error.name}` };
  }
}

const slip = (clinic, patient, appointment) => ({
  patient: patient.name,
  doctor: clinic.doctor.name,
  time: clinic.timeOnSlip(appointment),
  status: clinic.appointments.getAppointment(clinic.db, appointment.id).status,
});

const checks = {
  'double-booking': (clinic) => {
    const first = clinic.request(clinic.patient);
    const second = clinic.request(clinic.otherPatient, 'Twisted ankle');
    clinic.schedule(first, `${MONDAY}T10:30`);
    const result = attempt(() => clinic.schedule(second, `${MONDAY}T10:30`));
    return {
      ok: Boolean(result.refused) && clinic.appointments.getAppointment(clinic.db, second.id).status === 'requested',
      steps: [
        'The desk books Asha with Dr Meera Rao on Monday at 10:30.',
        'The desk books Rohan with the same doctor at the same time.',
        result.refused ? `The app refuses: “${result.refused}”.` : 'The app says yes to both.',
      ],
      slips: [slip(clinic, clinic.patient, first), slip(clinic, clinic.otherPatient, second)],
    };
  },

  'half-hour-late': (clinic) => {
    const visit = clinic.request();
    const result = attempt(() => clinic.schedule(visit, `${MONDAY}T10:30`));
    const shown = clinic.timeOnSlip(visit);
    return {
      ok: shown === `${MONDAY} 10:30`,
      steps: [
        'The desk picks Monday at 10:30 for Asha.',
        result.refused ? `The app refuses: “${result.refused}”.` : `Asha’s slip says ${shown.slice(-5)}.`,
      ],
      slips: [slip(clinic, clinic.patient, visit)],
    };
  },

  'reminder-spam': async (clinic) => {
    const visit = clinic.request();
    const sent = await clinic.sendNotifications();
    const [event] = clinic.appointments.listOutbox();
    return {
      ok: sent.length === 1 && event.status === 'delivered',
      steps: [
        'Asha asks for one visit, so one message should go out.',
        'Sending a message takes 2 seconds.',
        `The same message is sent ${sent.length === 1 ? 'once' : `${sent.length} times`}.`,
      ],
      messages: sent.length,
      slips: [slip(clinic, clinic.patient, visit)],
    };
  },

  'stranger-cancels': (clinic) => {
    const visit = clinic.request();
    clinic.schedule(visit, `${MONDAY}T10:30`);
    const result = attempt(() => clinic.cancel(visit, clinic.otherPatient));
    return {
      ok: Boolean(result.refused) && clinic.appointments.getAppointment(clinic.db, visit.id).status === 'confirmed',
      steps: [
        'Asha has a visit on Monday at 10:30.',
        'Rohan, a different patient, tries to cancel it.',
        result.refused ? `The app refuses: “${result.refused}”.` : 'The app lets him. Asha’s visit is gone.',
      ],
      slips: [slip(clinic, clinic.patient, visit)],
    };
  },
};

async function runCheck(id) {
  const clinic = createClinic();
  try {
    return { id, ...(await checks[id](clinic)) };
  } finally {
    clinic.close();
  }
}

module.exports = { checks, runCheck };

if (require.main === module) {
  runCheck(process.argv[2]).then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}
