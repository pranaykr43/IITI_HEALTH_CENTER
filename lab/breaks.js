// SPOILERS: how each bug is planted. The AI team never sees this file.
// `edits` are [file, healthy code, broken code]. `report` is all the team gets.
module.exports = [
  {
    id: 'double-booking',
    title: 'Two patients, one doctor, same time',
    summary: 'The desk can book two people with the same doctor at 10:30.',
    rule: 'A doctor sees one patient at a time.',
    severity: 'Critical',
    edits: [
      [
        'src/db/schema.sql',
        'ON appointments(doctor_id, scheduled_for)\n  WHERE doctor_id IS NOT NULL',
        'ON appointments(doctor_id, scheduled_for, patient_id)\n  WHERE doctor_id IS NOT NULL',
      ],
    ],
    report: `Watchdog alert and a call from the front desk.
We booked Asha Verma with Dr Meera Rao on Monday at 10:30. A minute later a colleague booked Rohan Das
with the same doctor on Monday at 10:30, and the system said yes. Both slips say "Scheduled".
Two patients are now going to turn up at the same time. It used to refuse this.`,
  },
  {
    id: 'half-hour-late',
    title: 'Every visit is 30 minutes late',
    summary: 'The desk picks 10:30, but the patient’s slip says 11:00.',
    rule: 'A patient’s slip shows exactly the time the desk picked.',
    severity: 'High',
    edits: [
      [
        'src/domain/clinic-time.js',
        '  const clock = wallClock(date, timeZone);\n  const months',
        "  const hours = Math.round(offsetMs(date, timeZone) / 3_600_000);\n  const clock = wallClock(new Date(date.getTime() + hours * 3_600_000), 'UTC');\n  const months",
      ],
    ],
    report: `Watchdog alert and a message from a patient.
The front desk picked Monday 10:30 for me, but my slip says 11:00. The desk checked again and they
really did pick 10:30. Another patient has the same problem: the desk picked 14:00 and the slip says
14:30. The doctor was waiting for me and I came half an hour late.`,
  },
  {
    id: 'reminder-spam',
    title: 'The same message, again and again',
    summary: 'A patient asks for one visit and gets the same message five times.',
    rule: 'Every message is sent once.',
    severity: 'High',
    edits: [
      [
        'src/services/appointment-service.js',
        '      const leaseExpiresAt = isoAt(nowMs + leaseMs);',
        '      const leaseExpiresAt = isoAt(nowMs + leaseMs / 1_000);',
      ],
    ],
    report: `Watchdog alert and a message from a patient.
I asked for one appointment and got the same "we received your request" message five times in a row.
The operations page is strange too: it says the message was never delivered, but I have it on my phone
five times. It started when the message service became slower. Sending now takes about 2 seconds.`,
  },
  {
    id: 'stranger-cancels',
    title: 'A stranger can cancel your visit',
    summary: 'Any signed-in patient can cancel somebody else’s appointment.',
    rule: 'Patients can cancel only their own visits.',
    severity: 'Critical',
    edits: [
      [
        'src/services/appointment-service.js',
        "    if (actor.role === 'patient' && current.patientId !== actor.id) throw new AuthorizationError();\n",
        "    if (actor.role === 'patient' && !current.patientId) throw new AuthorizationError();\n",
      ],
    ],
    report: `Watchdog alert and a message from a patient.
My visit with Dr Meera Rao on Monday at 10:30 was cancelled and I did not do it. The audit log says it
was cancelled by Rohan Das. I do not know this person. He is just another patient. How can he cancel
my appointment?`,
  },
];
