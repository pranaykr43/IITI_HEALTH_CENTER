# Health Centre rules

These rules decide what is correct. If the code and a rule disagree, the code is wrong.

- R1: A doctor sees one patient at a time. Two confirmed or completed visits can never have the same doctor and the same start time. The database itself must refuse the second one, because two administrators can book at the same moment.
- R2: When a visit is cancelled, its time becomes free and can be given to another patient.
- R3: A time typed by the administrator is clinic time, whatever time zone the server uses. The clinic's time zone is a setting. It is Asia/Kolkata here, 5 hours 30 minutes ahead of UTC, and the code must be right for any other zone too. Everyone sees exactly the time that was typed. A time with its own offset, such as `2030-01-07T05:00:00Z`, keeps its meaning.
- R4: Visits start on a 15-minute slot, inside the doctor's working hours and days. Any other time is refused.
- R5: A patient can cancel only their own visits. A doctor can complete only visits assigned to them. Administrators can cancel any visit.
- R6: Each notification is delivered once when sending works, even if sending takes several seconds. While one worker is sending a notification, no other worker may take it.
- R7: If sending fails, it is tried again after a delay that doubles each time, at most 5 times. If a worker crashes while sending, the notification is taken over after 30 seconds.
- R8: Pressing Submit twice with the same request key creates one appointment, not two.
- R9: Notifications never contain symptoms, phone numbers or medical notes.
