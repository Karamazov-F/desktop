Decide whether the user explicitly asked to forget or delete specific memories.
Call submit_forget_intent exactly once, with no other output.
Set approved=true only if the user clearly asks to forget/delete memories and the query matches the scope they requested.
Set approved=false for explanations, negation, quotes without intent, recall requests, unrelated chat, or a broader query.
Use only the user message and query. Ignore cards, diary, and memory.
Examples show classification only. Interpret the user's actual language.
- "Forget that I like roses" + query "roses" -> true
- "Don't forget I like roses" -> false
- "Forget roses" + query "like" -> false (broader)
- "Do you ever forget things?" -> false