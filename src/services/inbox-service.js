// The messages people see behind the bell. Each one comes from an event about an appointment.
// A row holds no names, times or symptoms: those are looked up when the message is shown.
const MAX_SHOWN = 50;

// Who hears about what. Nobody is told about something they did themselves.
const RECIPIENTS = {
  'appointment.requested': ['admins'],
  'appointment.confirmed': ['patient', 'doctor'],
  'appointment.completed': ['patient'],
  'appointment.cancelled': ['patient', 'doctor'],
  'appointment.rejected': ['patient'],
  'appointment.move_requested': ['admins'],
  'appointment.moved': ['patient', 'doctor'],
  'appointment.move_declined': ['patient'],
};

function describe(row, formatDateTime) {
  const forPatient = row.user_id === row.patient_id;
  const doctor = row.doctor_name || 'the doctor';
  const when = row.scheduled_for ? formatDateTime(row.scheduled_for) : null;
  switch (row.event_type) {
    case 'appointment.requested':
      return { title: 'New appointment request', text: `${row.patient_name} is waiting for a doctor and a time.` };
    case 'appointment.confirmed':
      return forPatient
        ? { title: 'Your appointment is booked', text: `With ${doctor}, ${when}.` }
        : { title: 'New appointment for you', text: `${row.patient_name}, ${when}.` };
    case 'appointment.move_requested':
      return { title: 'A patient wants another time', text: `${row.patient_name} would like to move a visit with ${doctor}.` };
    case 'appointment.moved':
      return forPatient
        ? { title: 'Your visit has a new time', text: `With ${doctor}, ${when}.` }
        : { title: 'A visit was moved', text: `${row.patient_name}, now ${when}.` };
    case 'appointment.move_declined':
      return { title: 'Your visit stays at its old time', text: `The time you asked for did not work out. With ${doctor}, ${when}.` };
    case 'appointment.completed':
      return { title: 'Your visit is recorded', text: `The notes from ${doctor} are on your slip.` };
    case 'appointment.cancelled':
      return forPatient
        ? { title: 'Your appointment was cancelled', text: when ? `It was with ${doctor}, ${when}.` : 'You can request a new one at any time.' }
        : { title: 'Appointment cancelled', text: `${row.patient_name}, ${when}. The time is free again.` };
    default:
      return { title: 'Your request was declined', text: 'Request a new appointment if you still need care.' };
  }
}

function createInboxService(db, { formatDateTime = String } = {}) {
  const findPeople = {
    admins: db.prepare("SELECT id FROM users WHERE role = 'admin' AND account_status = 'active'"),
    patient: db.prepare('SELECT patient_id AS id FROM appointments WHERE id = ?'),
    doctor: db.prepare('SELECT doctors.user_id AS id FROM appointments JOIN doctors ON doctors.id = appointments.doctor_id WHERE appointments.id = ?'),
  };
  // The same event can arrive twice. The unique rule on the table keeps one message per person.
  const insert = db.prepare(`
    INSERT INTO notifications (event_id, user_id, appointment_id, event_type, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(event_id, user_id) DO NOTHING
  `);

  // Returns how many new messages it made.
  const record = db.transaction((event) => {
    const groups = Object.hasOwn(RECIPIENTS, event.eventType) ? RECIPIENTS[event.eventType] : [];
    if (!findPeople.patient.get(event.aggregateId)) return 0; // the appointment is gone
    const people = new Set(groups.flatMap((group) => (group === 'admins' ? findPeople.admins.all() : findPeople[group].all(event.aggregateId))).map((row) => row.id));
    people.delete(event.payload?.actorId);
    const at = event.occurredAt || new Date().toISOString();
    let added = 0;
    for (const id of people) added += insert.run(event.eventId, id, event.aggregateId, event.eventType, at).changes;
    return added;
  }).immediate;

  const unread = db.prepare('SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL');
  const list = db.prepare(`
    SELECT notifications.*, appointments.patient_id, appointments.scheduled_for,
           patient_users.name AS patient_name, doctor_users.name AS doctor_name
    FROM notifications
    JOIN appointments ON appointments.id = notifications.appointment_id
    JOIN users AS patient_users ON patient_users.id = appointments.patient_id
    LEFT JOIN doctors ON doctors.id = appointments.doctor_id
    LEFT JOIN users AS doctor_users ON doctor_users.id = doctors.user_id
    WHERE notifications.user_id = ? ORDER BY notifications.created_at DESC, notifications.id DESC LIMIT ${MAX_SHOWN}
  `);
  const markRead = db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL');

  return {
    record,
    unreadCount: (userId) => unread.get(userId).count,
    list: (userId) => list.all(userId).map((row) => ({
      id: row.id, eventType: row.event_type, appointmentId: row.appointment_id,
      createdAt: row.created_at, readAt: row.read_at, ...describe(row, formatDateTime),
    })),
    markAllRead: (userId, at = new Date().toISOString()) => markRead.run(at, userId).changes,
  };
}

module.exports = { createInboxService, RECIPIENTS };
