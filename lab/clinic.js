// A small clinic in memory, with invented people. Tests and the repair lab use it to try the
// real booking code without a server, a browser or a database file.
const path = require('node:path');

const root = process.env.LAB_APP_ROOT || path.join(__dirname, '..');
const { openDatabase } = require(path.join(root, 'src/db'));
const { createAppointmentService } = require(path.join(root, 'src/services/appointment-service'));
const { clinicDateParts } = require(path.join(root, 'src/domain/clinic-time'));

const CLINIC_TIME_ZONE = 'Asia/Kolkata';

function createClinic() {
  const db = openDatabase(':memory:');
  const appointments = createAppointmentService(db, { clinicTimeZone: CLINIC_TIME_ZONE, slotMinutes: 15 });

  function addUser(name, role) {
    const email = `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.test`;
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO users (email, name, role, password_hash, created_at) VALUES (?, ?, ?, 'not-a-real-hash', ?)
    `).run(email, name, role, new Date().toISOString());
    return { id: Number(lastInsertRowid), email, name, role };
  }

  function addDoctor(name) {
    const user = addUser(name, 'doctor');
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO doctors (user_id, qualification, specialization, available_days, start_time, end_time)
      VALUES (?, 'MBBS', 'General medicine', 'Monday-Friday', '09:00', '17:00')
    `).run(user.id);
    return { ...user, doctorId: Number(lastInsertRowid) };
  }

  let requests = 0;
  const clinic = {
    db,
    appointments,
    admin: addUser('Front Desk', 'admin'),
    doctor: addDoctor('Dr Meera Rao'),
    otherDoctor: addDoctor('Dr Arjun Sen'),
    patient: addUser('Asha Verma', 'patient'),
    otherPatient: addUser('Rohan Das', 'patient'),

    // A patient asks for a visit. Returns the appointment.
    request(patient = clinic.patient, symptoms = 'Sore throat and mild fever') {
      requests += 1;
      const form = { phone: '9000000000', age: 21, symptoms, daysWithSymptoms: 2 };
      return appointments.createAppointment(patient, form, `request-${requests}`).appointment;
    },

    // The administrator books a requested visit. `time` is clinic time, such as '2030-01-07T10:30'.
    schedule(appointment, time, doctor = clinic.doctor) {
      return appointments.scheduleAppointment(clinic.admin, appointment.id, doctor.doctorId, time);
    },

    cancel(appointment, actor = clinic.patient) {
      return appointments.transitionAppointment(actor, appointment.id, 'cancelled');
    },

    // What the patient's slip shows, for example '2030-01-07 10:30'.
    timeOnSlip(appointment) {
      const { scheduledFor } = appointments.getAppointment(db, appointment.id);
      if (!scheduledFor) return null;
      const parts = clinicDateParts(scheduledFor, CLINIC_TIME_ZONE);
      const month = new Date(`${parts.month} 1, 2000`).getMonth() + 1;
      return `${parts.year}-${String(month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')} ${parts.time}`;
    },

    // Runs the notification worker with a pretend clock. Sending takes `sendingMs`.
    // Returns the id of every notification that was sent, in order.
    async sendNotifications({ sendingMs = 2_000, rounds = 20, startMs = Date.now() + 1_000 } = {}) {
      const sent = [];
      let clock = startMs;
      for (let round = 0; round < rounds; round += 1) {
        await appointments.processOutboxOnce({
          now: () => clock,
          adapter: async (event) => {
            sent.push(event.eventId);
            clock += sendingMs;
          },
        });
        clock += 1_000;
      }
      return sent;
    },

    close: () => db.close(),
  };
  return clinic;
}

module.exports = { createClinic };
