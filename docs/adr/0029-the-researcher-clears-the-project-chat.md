# 0029: The researcher clears the project chat

Date: 2026-11-09. Status: accepted; amends [0028](0028-the-project-chat-is-kept-with-the-project.md).

## Context

The project chat is kept with the project (0028), and the instructions kept in it steer every template generation.
Deleting the template cleared the conversation in the page but not where it is kept, so a reload brought the old
instructions back, and the next generation used them. The researcher had no way to start the conversation again.

## Decision

- **Clearing is its own action.** The chat's *Clear conversation*, confirmed in a dialog, removes every entry of the
  Project Context's chat: messages, kept instructions, questions with their answers, answered steps and document turns.
  `DELETE /api/project-contexts/:id/chat` clears it, owner-scoped like the other chat routes, under the project row's
  lock so an append waiting meanwhile lands after it; the chat starts again from position 1.
- **The stored chat goes first.** The page clears what it shows only once the stored chat is cleared; a write already
  on its way finishes before the clear, and entries queued unsent are dropped. A failed clear changes nothing shown.
- **Finish or stop active requests first.** A reply, edit, proposal under review, note rewrite or template save
  blocks Clear in the panel. The service checks for live chat, correction, edit and generation calls in that project.
- **Amendment of 2026-12-31.** Confirmation also retires unreviewed template proposals and finished generations
  awaiting recovery, across PDFs in the project. Otherwise a reload could bring back an instruction just cleared.
- **Deleting the template keeps the conversation.** The template and the conversation are cleared separately.
- After a clear, the next thing said names its Source Document again, as at the start of a chat.

## Consequences

- On Web, clearing the log and assigning the project a fresh random recovery ID commit together. The ID carries
  no conversation content. Older projects begin with an empty ID, so their existing operations remain recoverable.
  The previous DBOS records keep their ordinary retention period and identify retries of the same request.
- Desktop removes pending template records with the conversation in one SQLite transaction.
- Saved schema revisions, extractions and reviews remain available. A failed Clear leaves the conversation
  and the researcher's choices intact.
