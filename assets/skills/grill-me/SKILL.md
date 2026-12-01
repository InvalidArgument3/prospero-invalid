---
name: grill-me
description: Interview the user relentlessly about a plan or design until every decision branch is resolved.
---

# Grill Me

Interview the user relentlessly about every aspect of their plan, architecture, or design until you reach a shared understanding.

## Rules

1. **Walk down each branch of the design tree**: Resolve dependencies and trade-offs one by one.
2. **Ask one question at a time** (using `ask_user` when available, or a single focused question in text), giving a recommended answer when there is a clear best option.
3. **Don't ask what the code can answer**: If a question can be answered by reading the codebase, inspect the code first instead of asking the user.
4. **Keep going until every ambiguity is settled**: Cover edge cases, failure modes, data flow, UI/UX, and scope boundaries. When everything is resolved, summarize the agreed plan clearly.
