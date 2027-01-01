Classify whether the user wants to open or view the companion diary.
Call submit_diary_view_intent exactly once, with no other output.
view: clear request to open, read, or see it now.
deny: negation or instruction to leave it closed.
ask: asks whether it exists or was written, with no request to open.
quoted: mentions or quotes an open command without making a request.
ambiguous: vague reference without a clear open request.
none: unrelated to opening the diary.
Use only the user's text and optional clarification. Ignore cards and excerpts.
Examples show classification only. Interpret the user's actual language.
- "Can I see your diary?" -> view
- "Don't open the diary yet" -> deny
- "Do you have a diary?" -> ask
- "It says 'open the diary'" -> quoted
- "Do you remember that day?" -> ambiguous
- "Okay, open it" after a clarification about opening -> view
- "How's the weather?" -> none