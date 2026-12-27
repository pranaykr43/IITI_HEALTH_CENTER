// Turns clicks and the AI's wishes into cards, and a click on Confirm into a change.
// The AI and the buttons go through the same checks, always as the patient who is signed in.
const crypto = require('node:crypto');
const { z } = require('zod');
const { AppError, NotFoundError, ValidationError } = require('../errors');
const { formatClinicDateTime, wallClock } = require('../domain/clinic-time');
const { DAYS_AHEAD } = require('../services/time-request-service');

// Checked before the AI is asked, so this answer never depends on it.
const EMERGENCY = /chest pain|heart attack|can(?:'|no|’)?t breathe|cannot breathe|not breathing|unconscious|severe bleeding|bleeding (?:a lot|heavily)|overdose|suicid|kill myself|stroke\b|seizure|seene (?:me|mein) dard|saans nahi/i;
const EMERGENCY_TEXT = 'This could be an emergency. Please call 112 now, or go to the nearest hospital. Do not wait for an appointment here.';

const ref = z.string().trim().min(8).max(36);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const wanted = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
const doctorId = z.coerce.number().int().positive();
const part = z.enum(['morning', 'afternoon']);
const reason = z.string().trim().max(2000);
const sickDays = z.coerce.number().int().min(0).max(3650);

const showSchema = z.discriminatedUnion('show', [
  z.object({ show: z.literal('visits') }),
  z.object({ show: z.literal('times'), doctorId: doctorId.optional(), date: date.optional(), part: part.optional(), visit: ref.optional(), reason: reason.optional(), days: sickDays.optional() }),
  z.object({ show: z.literal('book'), doctorId, time: wanted, reason: reason.optional(), days: sickDays.optional() }),
  z.object({ show: z.literal('move'), visit: ref, time: wanted }),
  z.object({ show: z.literal('cancel'), visit: ref }),
]);
const confirmSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('book'), doctorId, time: wanted, key: z.string().uuid(),
    phone: z.string().max(24), age: z.coerce.number(), symptoms: z.string().max(2000), daysWithSymptoms: z.coerce.number(),
  }),
  z.object({ action: z.literal('move'), visit: ref, time: wanted }),
  z.object({ action: z.literal('cancel'), visit: ref }),
]);

function check(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError('That request was not understood');
  return result.data;
}

function createReceptionist({ appointments, timeRequests, program, clinicTimeZone, now = () => Date.now() }) {
  const show = (iso) => formatClinicDateTime(iso, clinicTimeZone);
  const shortRef = (id) => id.slice(0, 8).toUpperCase();

  // Visits that can still change. Everything below looks a visit up here, never in the whole clinic.
  function openVisits(patient) {
    const wishes = timeRequests.all(patient.id);
    return appointments.listForActor(patient)
      .filter((item) => item.status === 'requested' || (item.status === 'confirmed' && Date.parse(item.scheduledFor) > now()))
      .map((item) => ({ ...item, wish: wishes.get(item.id) ?? null }));
  }
  function findVisit(patient, wantedRef) {
    const found = openVisits(patient).filter((item) => item.id === wantedRef || shortRef(item.id) === wantedRef.toUpperCase());
    if (found.length !== 1) throw new NotFoundError('That visit was not found among your open visits');
    return found[0];
  }
  const describe = (item) => ({
    id: item.id, ref: shortRef(item.id), status: item.status,
    title: item.doctorName || (item.wish ? item.wish.doctorName : 'Doctor not chosen yet'),
    when: item.scheduledFor ? show(item.scheduledFor) : (item.wish ? show(item.wish.wantedFor) : 'No time yet'),
    note: item.status === 'requested'
      ? 'Waiting for an administrator'
      : (item.wish ? `You asked to move it to ${show(item.wish.wantedFor)}. An administrator still has to accept that.` : 'Scheduled'),
    canMove: item.status === 'confirmed',
  });

  const makers = {
    visits: (patient) => ({ type: 'visits', visits: openVisits(patient).map(describe) }),

    times(patient, input) {
      const visit = input.visit ? findVisit(patient, input.visit) : null;
      if (visit && visit.status !== 'confirmed') throw new ValidationError('This visit has no time yet, so it cannot be moved. You can cancel it and ask for a new one');
      const fits = (time) => !input.part || (input.part === 'morning') === (time < '12:00');
      const doctors = timeRequests.freeTimes({ doctorId: visit?.doctorId ?? input.doctorId ?? null })
        .map((doctor) => ({ ...doctor, days: doctor.days.map((day) => ({ ...day, times: day.times.filter(fits) })).filter((day) => day.times.length) }));
      // Whoever is free soonest on or after the wished day, and a general doctor before a specialist.
      const first = (doctor) => doctor.days.find((day) => !input.date || day.date >= input.date)?.date ?? '9999';
      const general = new Set(appointments.listDoctors().filter((doctor) => /general/i.test(doctor.specialization || '')).map((doctor) => doctor.id));
      const chosen = doctors.filter((doctor) => first(doctor) !== '9999')
        .sort((a, b) => first(a).localeCompare(first(b)) || general.has(b.doctorId) - general.has(a.doctorId))[0];
      if (!chosen) throw new NotFoundError(`There is no free time like that in the next ${DAYS_AHEAD} days`);
      return {
        type: 'times', visit: visit ? describe(visit) : null, doctorId: chosen.doctorId, doctorName: chosen.doctorName,
        doctors: visit ? [] : appointments.listDoctors().map(({ id, name, specialization }) => ({ id, name, specialization })),
        date: first(chosen), days: chosen.days, part: input.part ?? null, reason: input.reason ?? '', sickDays: input.days ?? null,
      };
    },

    book(patient, input) {
      const iso = timeRequests.checkTime(input.doctorId, input.time);
      const doctor = appointments.listDoctors().find((item) => item.id === input.doctorId);
      const last = appointments.listForActor(patient)[0];
      return {
        type: 'book', doctorId: doctor.id, doctorName: doctor.name, time: input.time, when: show(iso), key: crypto.randomUUID(),
        phone: last?.patientPhone ?? '', age: last?.patientAge ?? '', symptoms: input.reason ?? '', daysWithSymptoms: input.days ?? '',
      };
    },

    move(patient, input) {
      const visit = findVisit(patient, input.visit);
      if (visit.status !== 'confirmed') throw new ValidationError('This visit has no time yet, so it cannot be moved');
      return { type: 'move', visit: describe(visit), time: input.time, when: show(timeRequests.checkTime(visit.doctorId, input.time)) };
    },

    cancel: (patient, input) => ({ type: 'cancel', visit: describe(findVisit(patient, input.visit)) }),
  };
  const makeCard = (patient, input) => { const wish = check(showSchema, input); return makers[wish.show](patient, wish); };

  const INTRO = {
    visits: (card) => (card.visits.length ? 'These are your open visits.' : 'You have no open visits right now.'),
    times: (card) => (card.visit ? `Free times with ${card.doctorName}. Which one would you like instead?` : `Free times with ${card.doctorName}. Choose one, or another doctor.`),
    book: () => 'Please check this and confirm. An administrator then accepts the time.',
    move: () => 'Please confirm the new time. Your visit keeps the old one until an administrator accepts.',
    cancel: () => 'Do you really want to cancel this visit?',
  };
  const answerWith = (card) => ({ text: INTRO[card.type](card), cards: [card] });

  // What the AI may ask for. Its names for things are translated into the same input as a click.
  const TOOLS = {
    show_visits: () => ({ show: 'visits' }),
    show_free_times: (args) => ({ show: 'times', doctorId: args.doctor_id, date: args.date, part: args.part_of_day, visit: args.visit_ref, reason: args.reason, days: args.days_with_symptoms }),
    prepare_booking: (args) => ({ show: 'book', doctorId: args.doctor_id, time: `${args.date}T${args.time}`, reason: args.reason, days: args.days_with_symptoms }),
    prepare_move: (args) => ({ show: 'move', visit: args.visit_ref, time: `${args.date}T${args.time}` }),
    prepare_cancel: (args) => ({ show: 'cancel', visit: args.visit_ref }),
  };
  // What the AI gets back. Nothing here identifies the patient.
  function summary(card) {
    if (card.type !== 'times') return { shown: true };
    return { shown: true, doctor: card.doctorName, first_free: card.days.filter((day) => day.date >= card.date).slice(0, 3).map((day) => ({ date: day.date, times: day.times.slice(0, 8) })) };
  }
  function freeThatDay({ doctorId: id, time, visit }, patient) {
    const doctor = visit ? findVisit(patient, visit).doctorId : id;
    const day = time?.slice(0, 10);
    const times = timeRequests.freeTimes({ doctorId: doctor })[0]?.days.find((item) => item.date === day)?.times ?? [];
    return times.length ? `Free that day: ${times.slice(0, 8).join(', ')}.` : 'That doctor has no free time that day.';
  }

  function facts(patient) {
    const at = now();
    const clock = wallClock(new Date(at), clinicTimeZone);
    const calendar = Array.from({ length: DAYS_AHEAD + 1 }, (_, offset) => {
      const day = wallClock(new Date(at + offset * 24 * 60 * 60_000), clinicTimeZone);
      return `${day.weekday}${offset === 0 ? ' (today)' : ''}${offset === 1 ? ' (tomorrow)' : ''} = ${day.year}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`;
    });
    const visits = openVisits(patient).map(describe);
    return [
      `Clinic time now: ${clock.weekday}, ${show(new Date(at).toISOString())}`,
      `Calendar: ${calendar.join(', ')}`,
      'Doctors:', ...appointments.listDoctors().map((doctor) => `- id ${doctor.id}: ${doctor.name}, ${doctor.specialization || 'General'}, ${doctor.availableDays}, ${doctor.startTime}-${doctor.endTime}`),
      "The patient's open visits:", ...(visits.length ? visits.map((visit) => `- ref ${visit.ref}: ${visit.title}, ${visit.when}, ${visit.note}`) : ['- none']),
    ].join('\n');
  }

  async function write(patient, conversation, text) {
    if (EMERGENCY.test(text)) return { text: EMERGENCY_TEXT, cards: [], urgent: true };
    const cards = [];
    const answer = await program.ask({ conversation, text, facts: facts(patient) }, (name, args) => {
      let input = null;
      try {
        if (!Object.hasOwn(TOOLS, name)) throw new ValidationError('Unknown action');
        input = JSON.parse(JSON.stringify(TOOLS[name](args ?? {}))); // leaves out what was not given
        const card = makeCard(patient, input);
        cards.splice(0, cards.length, card); // the last one counts
        return summary(card);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        let hint = '';
        try { if (input?.time) hint = ` ${freeThatDay(input, patient)}`; } catch { /* the visit does not exist */ }
        return { problem: `${error.message}.${hint}` };
      }
    });
    if (answer) return { text: answer.slice(0, 1500), cards, byAi: true };
    return cards.length ? { ...answerWith(cards[0]), byAi: true } : { text: 'I did not understand that. You can ask for your visits or for a free time, or use the buttons.', cards: [] };
  }

  // The only place where something changes. It is reached by a click, never by the AI.
  function confirm(patient, input) {
    const wish = check(confirmSchema, input);
    let text;
    if (wish.action === 'book') {
      const { doctorId: doctor, phone, age, symptoms, daysWithSymptoms } = wish;
      timeRequests.askForVisit(patient, { doctorId: doctor, phone, age, symptoms, daysWithSymptoms, wantedFor: wish.time }, wish.key);
      text = 'Done. An administrator now has to accept the time. You get a message behind the bell.';
    } else if (wish.action === 'move') {
      timeRequests.askToMove(patient, findVisit(patient, wish.visit).id, wish.time);
      text = 'Done. Your visit keeps the old time until an administrator accepts the new one.';
    } else {
      appointments.transitionAppointment(patient, findVisit(patient, wish.visit).id, 'cancelled');
      text = 'Your visit is cancelled.';
    }
    return { text, cards: [makeCard(patient, { show: 'visits' })] };
  }

  return {
    // The practice clinic of the outage page has no AI program, and shows no chat.
    enabled: Boolean(program),
    typingWorks: () => program.available(),
    warmUp: () => program.warmUp(),
    mayWrite: (visitor) => program.mayWrite(visitor),
    show: (patient, input) => answerWith(makeCard(patient, input)),
    write, confirm,
  };
}

module.exports = { createReceptionist };
