# 0045: An Article runs one method

Date: 2026-11-29. Status: accepted, reference method implemented ([#428](https://github.com/HUM-CDCH/FREE/issues/428)).
Amends [0015](0015-extraction-method-pinned-at-admission.md) (Article settings).

## Context

The account's Advanced tab lets a researcher choose how an Article is read and checked, including turning
verification off. A paused Extraction has its own Advanced editor. Even a template-only edit submits the
previous method when it saves a new Producing Input Selection. Each option adds a branch that review,
export and evaluation must cover.

## Decision

- **Every new Article selection pins the product method.** Single and batch admission and Change inputs on an
  existing Extraction must pin the reference Article method. Changing just the template on an older Article
  therefore pins the reference settings too. Admission first checks for an identical admitted single start or
  equal-selection batch and returns that Extraction or Batch Extraction with its original method. Reusing an
  identity for a different request remains a conflict. The server refuses nonreference Article settings only
  when the request would create a new selection.
- **Run today's reference method.** Read the whole source, falling back to parts when the root request and
  reply reserve exceed the served context. Verification uses source labels for nonblank strings and numbers
  in record fields, including list items. Large checks run in windows. If a claim cannot fit even the smallest
  window, keep the budget refusal and leave it unverified. Document-level fields remain unverified.
- **Alternatives live in the experiments.** A method that wins on held-out documents ships as a new Article
  method version.

## Consequences

- Remove Article method settings from both Advanced editors and migrate the account preferences. Researchers
  can still change the template and available model in Change inputs.
- The rollout must keep the method and behaviour of selections already saved, including pending ones.
  Resume and Retry use the active selection. Applying a new selection adopts its method at a drained boundary.
  Earlier results keep their producing inputs.
- Evaluation measures the one method new Article selections run.
