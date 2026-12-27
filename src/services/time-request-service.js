// The time a patient would like, for a new visit or instead of the one they have.
// Nothing is booked until an administrator accepts it. See docs/receptionist.md.
const crypto = require('node:crypto');
const { AuthorizationError, ConflictError, NotFoundError, ValidationError } = require('../errors');
const { parseScheduleInput, assertBookableSlot } = require('../domain/clinic-time');
const { mapAppointment, notificationPayload } = require('./appointment-service');

const MAX_OPEN_WISHES = 3;
const DAYS_AHEAD = 14;

function createTimeRequestService(db, { appointments, insights, clinicTimeZone = 'Asia/Kolkata', slotMinutes = 15, now = () => Date.now() }) {
  // A wish counts only while its visit is still waiting for it, so nothing has to be cleaned up
  // when a visit is scheduled in another way or cancelled.
  const OPEN = `((time_requests.kind = 'book' AND appointments.status = 'requested')
    OR (time_requests.kind = 'move' AND appointments.status = 'confirmed')) AND time_requests.wanted_for > ?`;
  const select = `SELECT time_requests.*, appointments.patient_id, users.name AS doctor_name
    FROM time_requests JOIN appointments ON appointments.id = time_requests.appointment_id
    JOIN doctors ON doctors.id = time_requests.doctor_id JOIN users ON users.id = doctors.user_id WHERE ${OPEN}`;
  const nowIso = () => new Date(now()).toISOString();
  const map = (row) => row && {
    appointmentId: row.appointment_id, kind: row.kind, doctorId: row.doctor_id, doctorName: row.doctor_name, wantedFor: row.wanted_for,
  };

  function find(appointmentId) {
    return map(db.prepare(`${select} AND time_requests.appointment_id = ?`).get(nowIso(), appointmentId)) || null;
  }

  // For lists of visits: the open wishes by visit.
  function all(patientId = null) {
    const rows = patientId === null
      ? db.prepare(select).all(nowIso())
      : db.prepare(`${select} AND appointments.patient_id = ?`).all(nowIso(), patientId);
    return new Map(rows.map((row) => [row.appointment_id, map(row)]));
  }

  // Free times as clinic days. A time that somebody already asked for is not offered again.
  function freeTimes({ doctorId = null, date = null, days = DAYS_AHEAD } = {}) {
    const wished = new Set([...all().values()].map((wish) => `${wish.doctorId}|${wish.wantedFor}`));
    return insights.slotBoard(DAYS_AHEAD)
      .filter((doctor) => doctorId === null || doctor.id === doctorId)
      .map((doctor) => ({
        doctorId: doctor.id,
        doctorName: doctor.name,
        days: doctor.days.filter((day) => !date || day.date >= date).slice(0, days).map((day) => ({
          date: day.date,
          label: day.label,
          times: day.slots.filter((slot) => !slot.taken && !wished.has(`${doctor.id}|${parseScheduleInput(slot.value, clinicTimeZone).toISOString()}`)).map((slot) => slot.label),
        })).filter((day) => day.times.length),
      }))
      .filter((doctor) => doctor.days.length);
  }

  // Throws unless this doctor can see somebody at this time. Returns the exact moment.
  function checkTime(doctorId, wantedFor) {
    const date = parseScheduleInput(wantedFor, clinicTimeZone);
    if (date.getTime() <= now()) throw new ValidationError('That time is in the past');
    if (date.getTime() > now() + (DAYS_AHEAD + 1) * 24 * 60 * 60_000) throw new ValidationError(`Choose a time in the next ${DAYS_AHEAD} days`);
    const doctor = db.prepare('SELECT doctors.*, users.account_status FROM doctors JOIN users ON users.id = doctors.user_id WHERE doctors.id = ?').get(Number(doctorId));
    if (!doctor || doctor.account_status !== 'active') throw new NotFoundError('Doctor not found');
    assertBookableSlot(date, { timeZone: clinicTimeZone, slotMinutes, doctor });
    const iso = date.toISOString();
    const taken = db.prepare('SELECT 1 FROM appointments WHERE doctor_id = ? AND scheduled_for = ? AND status IN (\'confirmed\', \'completed\')').get(doctor.id, iso)
      || [...all().values()].some((wish) => wish.doctorId === doctor.id && wish.wantedFor === iso);
    if (taken) throw new ConflictError('That time is no longer free. Please choose another one');
    return iso;
  }

  function saveWish(actor, appointmentId, kind, doctorId, wantedFor) {
    const others = [...all(actor.id).values()].filter((wish) => wish.appointmentId !== appointmentId);
    if (others.length >= MAX_OPEN_WISHES) throw new ConflictError(`You already asked for ${MAX_OPEN_WISHES} times. Please wait until an administrator has answered`);
    db.prepare(`INSERT INTO time_requests (appointment_id, kind, doctor_id, wanted_for, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(appointment_id) DO UPDATE SET kind = excluded.kind, doctor_id = excluded.doctor_id, wanted_for = excluded.wanted_for, created_at = excluded.created_at`)
      .run(appointmentId, kind, doctorId, wantedFor, nowIso());
  }

  function record(actor, action, appointment, details) {
    const at = nowIso();
    db.prepare('INSERT INTO outbox_events (event_id, event_type, aggregate_id, payload_json, available_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), `appointment.${action}`, appointment.id, JSON.stringify(notificationPayload(appointment, actor.id)), at, at);
    db.prepare('INSERT INTO audit_log (actor_user_id, action, aggregate_type, aggregate_id, metadata_json, created_at) VALUES (?, ?, \'appointment\', ?, ?, ?)')
      .run(actor.id, `appointment.${action}`, appointment.id, JSON.stringify(details), at);
  }
  const visit = (id) => {
    const found = mapAppointment(db.prepare('SELECT * FROM appointments WHERE id = ?').get(id));
    if (!found) throw new NotFoundError('Appointment not found');
    return found;
  };

  const askForVisit = db.transaction((actor, { doctorId, wantedFor, ...booking }, key) => {
    const result = appointments.createAppointment(actor, booking, key);
    if (result.replayed) return result;
    saveWish(actor, result.appointment.id, 'book', Number(doctorId), checkTime(doctorId, wantedFor));
    return result;
  }).immediate;

  // The visit keeps its old time until an administrator accepts the new one.
  const askToMove = db.transaction((actor, appointmentId, wantedFor) => {
    const current = visit(appointmentId);
    if (actor?.role !== 'patient' || current.patientId !== actor.id) throw new AuthorizationError();
    if (current.status !== 'confirmed') throw new ConflictError('Only a scheduled visit can be moved');
    if (Date.parse(current.scheduledFor) <= now()) throw new ConflictError('That visit is already over');
    const iso = checkTime(current.doctorId, wantedFor);
    saveWish(actor, appointmentId, 'move', current.doctorId, iso);
    record(actor, 'move_requested', current, { wantedFor: iso });
    return current;
  }).immediate;

  function wishFor(actor, appointmentId, seenTime) {
    if (actor?.role !== 'admin') throw new AuthorizationError('Only administrators can answer this');
    const wish = find(appointmentId);
    if (!wish) throw new ConflictError('This request is no longer open');
    if (seenTime !== wish.wantedFor) throw new ConflictError('The patient has asked for another time meanwhile. Please look again');
    return wish;
  }
  const forget = (id) => db.prepare('DELETE FROM time_requests WHERE appointment_id = ?').run(id);

  const accept = db.transaction((actor, appointmentId, seenTime) => {
    const wish = wishFor(actor, appointmentId, seenTime);
    forget(appointmentId);
    if (wish.kind === 'book') return appointments.scheduleAppointment(actor, appointmentId, wish.doctorId, wish.wantedFor);
    const before = visit(appointmentId);
    try {
      db.prepare('UPDATE appointments SET scheduled_for = ?, version = version + 1 WHERE id = ?').run(wish.wantedFor, appointmentId);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new ConflictError('That doctor is already booked for the requested time');
      throw error;
    }
    const moved = visit(appointmentId);
    record(actor, 'moved', moved, { from: before.scheduledFor, to: moved.scheduledFor });
    return moved;
  }).immediate;

  // Only for moves: a new request that does not fit gets another time from the scheduling desk.
  const declineMove = db.transaction((actor, appointmentId, seenTime) => {
    const wish = wishFor(actor, appointmentId, seenTime);
    if (wish.kind !== 'move') throw new ConflictError('Choose another time for this request instead');
    forget(appointmentId);
    const kept = visit(appointmentId);
    record(actor, 'move_declined', kept, { wantedFor: wish.wantedFor });
    return kept;
  }).immediate;

  return { find, all, freeTimes, checkTime, askForVisit, askToMove, accept, declineMove };
}

module.exports = { createTimeRequestService, DAYS_AHEAD };
