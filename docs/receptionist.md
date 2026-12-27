# The AI receptionist

A chat where a patient sees, books, moves and cancels visits. It opens from the round button at the bottom right of every patient page, and has a page of its own at `/assistant`. On the front page the same button starts a demo with the chat open.

The conversation stays in the browser tab while the patient moves between pages, and is removed when they sign out. Booking cards are never kept, because they hold a phone number.

```
patient types ──► web app ──► AI program (Google ADK + Gemini)
                    ▲              │ "show free times, Dr. Rao, tomorrow morning"
                    └── tool call ─┘
                    │ checks it as the signed-in patient, builds a card
patient ◄───────── card with buttons
patient clicks Confirm ──► web app checks again ──► administrator accepts the time
```

## Rules

1. **The AI cannot change anything.** Its five tools only show cards. A change needs a click on Confirm, which goes straight to the app and not through the AI.
2. **The app decides, not the prompt.** Every tool call runs as the signed-in patient and only looks among that patient's open visits. A tricked AI gets "not found".
3. **An administrator accepts every new time.** Until then a moved visit keeps its old time. Both sides see the exact time, and it is checked again when it is accepted.
4. **No medical advice.** Words such as "chest pain" are answered with the emergency number 112 before the AI is asked. That list is a safety net and cannot catch every wording.
5. **Little is shared.** Gemini gets the typed text, the doctors, the calendar, and the time and reference of the patient's open visits. It does not get names, phone numbers, symptoms from earlier visits, or anything about other patients. Messages are not saved and not logged. Google may use texts sent on its free plan to improve its products, so the page asks for invented information only.
6. **The chat works without the AI.** Buttons make the same cards. No key, a used-up limit or an outage only turns typing off.

## Why the AI is a separate program

Loading ADK takes seconds and about 90 MB, which would hold up every page of a small server. So the app starts [`agent-program.js`](../src/assistant/agent-program.js) when somebody opens the chat, with a lower priority than the pages, and stops it after ten quiet minutes. The program gets the Gemini key and nothing else: no database, no other secrets. If it crashes, one message fails and the next one starts it again.

## Limits

| What | Limit |
| --- | --- |
| Typed messages, whole site | `ASSISTANT_DAILY_LIMIT` a day (200) |
| Typed messages, one address | 30 an hour |
| Questions at the same time | 4 |
| Waiting for an answer | 30 seconds |
| Calls to Gemini for one message | 4, usually 1 |
| Open wishes for one patient | 3, up to 14 days ahead |

The daily count is kept in memory, so a restart begins a new one. Google's own free limit still applies.

## Code

| File | What it does |
| --- | --- |
| [`src/assistant/agent.js`](../src/assistant/agent.js) | The ADK agent: instruction, tools, fallback to a second model |
| [`src/assistant/program.js`](../src/assistant/program.js) | Starts and stops the AI program, limits, timeouts |
| [`src/assistant/receptionist.js`](../src/assistant/receptionist.js) | Checks, cards, and the Confirm step |
| [`src/services/time-request-service.js`](../src/services/time-request-service.js) | Free times, wished times, accepting them |
| [`test/assistant.test.js`](../test/assistant.test.js) | Tricks, outages, limits, and the real ADK with a scripted model |
