# FREE Design System

## 1. Atmosphere & Identity

FREE feels like a quiet research desk: paper-forward, compact, and evidence-minded. The signature is warm document surfaces paired with restrained terracotta accents, so the source document remains the primary visual object.

## 2. Color

### Palette

| Role | Token | Value | Usage |
|------|-------|-------|-------|
| Canvas | `--color-canvas` | `#f3efec` | App backdrop and source document area |
| Surface | `--color-surface` | `#ffffff` | Sidebars, toolbar, panels |
| Surface muted | `--color-surface-muted` | `#f7f2ef` | Pills and subtle fills |
| Ink | `--color-ink` | `#28221f` | Primary text |
| Ink muted | `--color-ink-muted` | `#514843` | Secondary text |
| Ink faint | `--color-ink-faint` | `#70645e` | Tertiary labels |
| Line | `--color-line` | `#e9e1db` | Hairline borders |
| Line strong | `--color-line-strong` | `#d9ccc2` | Emphasised borders |
| Accent | `--color-accent` | `#92472d` | Brand, the active tab, selection and drag states, focus |
| Accent soft | `--color-accent-soft` | `#f3e3da` | Accent fills |
| Accent ghost | `--color-accent-ghost` | `#fbf2ec` | Hover wash |
| Evidence | `--color-ev` | `#4f8aa8` | Evidence-related marks only; a top-level field's colour overrides it on its marks and rows |
| Record block | `--color-record` | `#4a90e2` | A running Catalog's record blocks only: drawn as Evidence marks are, never Evidence |
| Success | `--color-green` | `#285b34` | Positive commands (run, apply, accept, save, finalize) and success state |
| Warning | `--color-stale` | `#b8860b` | Stale state (golden amber, held off the terracotta hue) |
| Error | `--color-danger` | `#9e2b33` | Destructive commands (delete a field, clear the schema, discard a proposal, cancel) and errors |

`index.css` holds the full token set, including the `-soft` and `-ghost` tints, `--color-stale-ink`, `--radius-card` and `--shadow-lift`.

### Rules

- Terracotta (accent) is a **rest** colour: primary navigation actions, brand, the active tab, the selected or current item, drag, and focus. It is never a hover-only transition on an otherwise-neutral control.
- Neutral controls rest in ink/line and hover to ink (`text-ink`, `bg-surface-muted`, `border-line-strong`) — a muted button, tab, icon button, menu item or text action never turns terracotta on hover. Selectable rows keep the faint `accent-ghost` wash that previews their selected state.
- Green (`--color-green`) fills positive and commit commands: run, apply, accept, save, finalize, create, add. An inline confirm/save icon button takes green, not terracotta.
- Red (`--color-danger`) fills destructive commands: delete a field, clear the schema, discard a proposal, cancel. It is deeper and cooler than the terracotta accent so the two never read as one colour.
- Amber (`--color-stale`) is a distinct golden hue from the terracotta accent, so "stale / re-run" and "brand / current" never blur together.
- Every coloured action keeps an icon or a label; colour is never the only signal.
- Preserve the warm paper palette; avoid decorative gradients.
- Do not introduce raw colors outside this file and `index.css`.

## 3. Typography

### Scale

| Level | Size | Weight | Line Height | Tracking | Usage |
|-------|------|--------|-------------|----------|-------|
| Panel body | 14px | 400-700 | 1.5 | 0 | Side panels |
| Secondary | 13px | 400-600 | 1.5 | 0 | Hints and metadata |
| Compact | 12px | 500-700 | 1.3 | 0 | Pills, buttons, dense controls |
| Overline | 11.5px | 700 | 1.3 | 0.12em | Panel labels |
| Code | 11-12.5px | 400-600 | 1.6 | 0 | JSON and field names |

In the right rail only four sizes are used, as the tokens `--text-content` (14), `--text-secondary` (13), `--text-compact` (12) and `--text-overline` (11.5) in `index.css`, plus one display size, `--text-display` (20px, weight 700, line-height 1.25), for the To check count and the one-by-one value. At 352px and below, the Template editor uses 13px body, 12px secondary and 11px compact text to keep field controls usable.

### Font Stack

- Primary: `Albert Sans`, system sans.
- Serif: `Source Serif 4`, Georgia, for document-adjacent flourishes only.
- Mono: `IBM Plex Mono`, system mono.

### Rules

- Keep panel typography compact and scannable.
- Use mono for schema fields, JSON, and machine-readable values; in Results a field's name reads as words in the sans face.
- Long text never runs out of its box. Where the whole text matters it wraps and shows in full (`min-w-0` with `[overflow-wrap:anywhere]`, since file and field names run unspaced): a page's subject heading, dialog and toast text, errors and notices, chat messages, values and evidence under review, definition values, a field's name in the Template editor, and the rail's project and document names. Elsewhere — compact chrome such as header lines, tab and chip labels, list rows, menu items, buttons, table headers and status lines — it keeps one line and ends in an ellipsis (`truncate`, with `min-w-0` up its flex chain), its full text in the `title`. A control beside the text keeps its size (`shrink-0`); the text gives way.

## 4. Spacing & Layout

### Base Unit

Spacing uses Tailwind's default scale, in steps of 0.25rem (4px); FREE defines no spacing tokens of its own.

### Grid

- Layout is a three-pane work surface: project nav, source document, right rail.
- Navigation starts at approximately 15% of a wide viewport. The chat rail starts at 28% of the viewport, bounded between 368 and 560 px. Both panes are resizable. Dragging the chat rail allows widths from 264 to 560 px. The PDF opens with thumbnails folded and the page fitted to the pane width. The toolbar wraps within the document pane.
- Right rail remains dense and resizable; avoid landing-page spacing.

### Rules

- Keep fixed-format controls stable with explicit min widths or flex shrink rules.
- Avoid nested page-section cards; cards are for repeated values and error blocks.

## 5. Components

The shared primitives are exported from [`src/ui/index.ts`](src/ui/index.ts).

### Segmented Control
- **Structure**: bordered flex group with button segments.
- **Variants**: active uses `bg-selected text-white`; inactive uses surface and muted ink.
- **States**: hover, focus-visible, `aria-pressed`.

### Document tabs
- **Structure**: a strip of chips after the project chip; each holds the document's name and a close button, and the open one its review ring.
- **Variants**: the open tab uses `bg-accent-soft text-accent` with a fine `accent/25` edge; the others rest on `bg-surface-muted` in muted ink. Both share one weight, so choosing a tab moves no neighbour.
- **States**: hover darkens the fill and turns the text to ink. The open tab always shows its close; the others show it on hover or focus, in space they already hold. Tabs narrow to a minimum width before the strip scrolls.

### Document toolbar
- **Placement**: a card floating over the top of the document area, as far below the header as from the pane's sides, never touching the header. The header ends in a hairline. The PDF and the Markdown scroll under the card and fade out behind it. At the top of the document the first page starts below the card, and a page jump or a focused Evidence lands clear of it (the scrollers' `scroll-padding-top`). The thumbnail rail is a second card under it.
- **Structure**: page controls (thumbnails, pager), a hairline, view controls (zoom, fit width), then the "Highlight everything" switch and the document view at the far end, which wrap together in a narrow pane. Every control is 32px tall.
- **Variants**: icon buttons share `tool-button` (`index.css`): no border at rest, `bg-surface-muted` and ink on hover, the same fill while pressed. Values sit in hairline fields: the page number, and the zoom percentage with its presets caret, where the percentage resets the zoom.
- **States**: glyphs are SVG from `src/ui/icons.tsx`, never text characters, so they centre in their buttons.

### Action Button
- **Structure**: compact rounded button with border.
- **Variants**: green positive, danger, surface secondary, rounded pill; `outline-positive` (green text and icon, `border-green/40`, `--color-green-soft` on hover) and `outline-danger` (the same in danger) for the rail's positive and destructive actions; `ghost` (muted text, no border, surface-muted on hover) for quiet text actions; disabled is a line fill. Secondary and pill hover to ink on `line-strong`/`surface-muted`, never to terracotta; only their focus ring is terracotta.
- **States**: hover brightness or color shift, global dual-color focus indicator.
- Each action group has one filled primary. Terracotta opens Results and green confirms workflow actions. The chat’s Run extraction command is positive. While the latest Extraction can still continue, it gives way to "❚❚ Pause extraction" (secondary), "▶ Resume extraction" or "↻ Retry extraction" (positive), or a disabled "Pausing…" or "Stopping…", with an outline-danger "■ Stop" beside it until stopping begins.

### Results rail
- One header in both phases: the status line (a mark, a bold word and a muted rest) and a compact "n of m checked" count (labelled `n of m values checked` when composite values expand into parts in one-by-one review) occupy the rail header beside ⓘ Run details and ⋯ More result actions. The Results body starts with the review bar, then filter chips (To check · Not exact · Can't be checked · All) beside "Review one by one" and "Mark as reviewed" ("List" in one-by-one). Filters become a labelled select when the header content width is below 280px for two filters, 400px for three, or 492px for four; the actions wrap when needed. A completed run's status line says only "Completed": the list shows its records. A filter with no value behind it is not offered, unless it is the one in use. What the researcher rarely needs lives under ⋯: the open value's history, the Template revision the results used, "Open latest reviewed".
- The list of records with flat value rows (glyph · name over value · chip); the selected row's expansion is one tinted surface with a 2px accent edge, no inner card, with one joined Approve | Edit | Reject group. Colour is never the only signal: every state has a glyph and a text equivalent. In Results and on a mark a field's name reads as words in the sans face (`site_name` as "Site name", `fieldWords`); the Template keeps the name as written, in mono. A row shows nothing in a tooltip: the open row shows its name and value whole. The linked page, Evidence chip and an uncertain passage remain visible; the removed "Source details" disclosure has no replacement in the row or one-by-one card.
- One by one is the same rail as a card for one value: where the review is and the switch between its two orders, why this value comes now, its Evidence's page, 44px actions with their keys, Up next. The card has no strip of its record's values and no position in it: it counts what is left, and Up next's three values are buttons that go straight to them. "Review one by one" opens on the value already open, else on the first one to check.
- Review order: values with a reason to look come first, strongest reason first (no source, not an exact match, different readings, then an automatic check's doubt and two checks that disagree), each kind in document order; a historical support check that failed, did not run or supports the value moves nothing. A completed assessment can also surface an uncertain model reading or a value unusual among others in its field. Either reason puts the scalar first, and each learns independently. When every assessed technique abstains and there is no support verdict, the open value and card say “No automatic signal available” (`no signal` pill). When the token and field checks both abstain and a support verdict is present, they say “Model and field checks unavailable” (`checks unavailable` pill). Pending assessments leave the current order in place. New assessment results update the list and card even at the same results and decision versions, preserving an open edit. The list leads with them as one "Check first" sheet ("Show in their place" / "Show them first", reading `n to check first, plus k from the rest` when early samples sit in the sheet, or `First n parts checked · m values left in the document` when composites expand); the card says "Check first · n left in all" (or `n values left (k parts)` / `k cells left` when parts expand; "Follow the document instead") or "In the document · n left" ("Start with the n to check first", which waits for an open edit and starts on the strongest reason). Once the run has settled, one value of the rest follows every third priority value that was still to check when the review began. The sampled values are chosen once. When a reason returns to document order, the remaining priority values determine which samples still come early. The sheet shows each early sample where one by one meets it, and both the open value and its card say "From the rest of the document." The order learns from this review alone: after three whole values with one soft reason (not an exact match, an automatic check's) were approved as they were, none of that kind or of the rest edited or rejected, the rest of that kind returns to its place, and an edit or a rejection brings it first again. A table with a cell still to check, an approval saved before the review opened, and an approval saved while a run is still saving values are no approval to learn from, also one that replaces an approval undone during that run; no source and different readings never return to their place. Each such move is said in the list and once on the next card shown, with "Show them first again"; a saved decision moves the card on by the order it makes. What the review learns moves nothing under a row open in the list or while a decision is saving in one by one, and the early samples wait too when the run settles; a newer snapshot can still shift an open row, which keeps its draft and focus. A saved or read-only cut shows its order as built, from when its page replaces the live one. The rail's own toast docks at its bottom. Run details expand inline above the review, in the same scrollable area as errors and notices.
- While an Extraction runs, the list shows the records in the order the Parsing Service reads them under "Reading records · k of n"; a record read is reviewable at once; once settled (and on saved cuts) the list follows document order, holding reading order while a row stays open in the list until it closes. The Results tab's badge names the run's status; Run, Pause, Resume and Retry share one fixed width and carry no count, and Stop sits beside them.
- The rail and the run button follow one reader per Extraction shown. It reads again 1.5 s after each read while the Extraction is queued, running, pausing or stopping or has a Resume pending, and every 30 s and on window focus once settled. It reads nothing while the tab is hidden and once as it shows again, so a completion toast waits for it.
- A successful correction carries its server revision into Results, including Undo to To check. Until both the latest read and any shown snapshot with live decisions observe that revision and decision version, forward navigation and Up next exclude the value. An explicit historical decision cut takes its review policy only when its accepted response replaces the shown page; loading or failure keeps the previous page's protections. Previous keeps the full review order. An open draft stays on its own value, with the keyboard, while polling updates the surrounding list.
- A status read cut by the network, a timeout, a rate limit or a server error keeps what is shown, says so and tries again, backing off to 30 s. Any other refusal of the status stops reading until Reconnect (in the rail's banner for the latest Extraction, beside the error for an inspected one) or the researcher's next command. A values read that fails keeps the status current and the last values shown, and says so. The run button's Pause, Resume, Retry and Stop answers only move the shown status forward, and a read follows each of them.
- Collapsing the rail keeps all its work: the selection, one-by-one, drafts, the rail chat, an input edit, an opened cut and an export. Collapsed, it paints no marks or dimming (on the PDF explicitly located Evidence keeps its outline), scrolls nothing and starts no read of the latest values, so the document tab's ring keeps its last progress; work already started finishes, such as a values read in flight, an opened cut's load and its retries, a chat request, an export or a save. History's saved versions are read only while History shows. Expanding in one-by-one scrolls back to its value. Each collapse or expand, also by "Review now", focuses the toggle now shown.
- A value link (`?value=`) selects its value once per arrival, on load or Back onto it, never again on a snapshot switch, and only in its own Extraction. One that arrives while the rail is collapsed waits; expanding then shows it as a click would, and in one-by-one its heading takes the focus, as moving to a value does. When the results shown hold the value and its Evidence, a link scrolls the document to it once: in one-by-one the follow does, except for the value already open or one with only a correction's Evidence. A mark selects its value without scrolling. Marks and dimming are the shown Extraction's only.
- Evidence marks on the page and their Results rows take their top-level field's colour (schema order, cycling eight; the Evidence colour when the field is unknown), never the only signal: a mark's name says the field, and a linked row carries a swatch of the colour beside its name. A block mark that supports values of several fields takes a neutral ink instead of one field's colour. A mark's underline says how its value is linked: solid, dotted for a rule link, dashed for an uncertain passage; the mark's accessible name says the same in words. Review decisions preserve a value's mark colour, fill and underline in both PDF and Markdown; the Results row and mark's accessible name communicate the decision. An accent outline when selected, and only then: the outlined mark shows that one edge and no underline, and the selected value's page draws no second focus border. Every value whose printing is placed also gets a value mark, a fill in its field's colour over the lines where it prints (`valueBoxes`, drawn only when each box lies inside its passage), inside the block mark and never a button; the selected or hovered value's is stronger. Clicking a value mark selects that one value and reveals its row in Results, where a block mark picks among all the values its passage supports; hovering it lights only that row. A block whose every value has a value mark takes no pointer: each value has one pointer target and never a second one under it. It stays a pointer shortcut, not announced: the block mark and the value's Results row are the keyboard's way. A value mark carries its own value's underline, and a block whose every value has one recedes to a faint fill with no underline.
- Review wording is plain and short, with no explanation of how FREE linked a value: "matched by rule", "Source not found · Please check it in the document.", "Different readings · Pick one, or edit.", "Original: ~~value~~" under an edit. The one-by-one card says why its value comes now as the reason and what to do about it: "Source not found. Look for it in the document before approving.", "Different readings in the source. Pick one below, or edit."; an automatic check's reason says how far to trust it ("The source may not support it. From an automatic check. Often wrong on real documents."). The export keeps its own column words.
- **Why a value comes first.** A closed row never spells the reason out. Its left edge shows what kind of reason it is: a solid amber edge on an amber ground is a fact about the source, a dashed amber edge is an automatic check, and no edge is an ordinary sample. The chip already names a fact about the source (`no source`, `different readings`, `p.3 · not exact`). Where the chip cannot, one compact pill sits under it (or below the value when the rail is narrow). An amber pill marks a check that doubts the value: `auto-check`, `checks differ`, `uncertain reading`, or `unusual value`. A neutral pill marks where nothing could be checked: `no signal` or `checks unavailable`. One pill at most, and none on the selected row or on ordinary samples. The full sentence, its advice, and "From the rest of the document." appear on the open value and on the card; the closed row's accessible name still carries the whole reason.
- An uncertain passage is a link where FREE did not find the value printed as such in its Evidence. Repetition elsewhere and saved alternative locations do not create this hint. The open row says "Not an exact match, please double check" and the one-by-one card "Not an exact match. Read the marked passage closely."; the chip and the filter say "not exact", a mark's name "not an exact match". (The code keeps the older name, `doubt` and `doubtful`.)
- A strip over the scrollbar ticks every mark at its place in the whole document, in the mark's colour and the selected value's in the accent: the PDF's every block mark, the Markdown's every marked span as laid out, placed again when the pane resizes. It takes no pointer, so the scrollbar under it works, and it shows what the marks show.
- One-by-one dims the document around its followed passage alike in both views: the PDF veils its page at 45% outside the passage's boxes grown by 24pt; the Markdown fades its text, marks and record blocks to the same strength outside the passage's whole text (a cell's own words: its table has no cell spans). The passage stays clear with "Highlight everything" off, and is outlined in the accent, as an attribution context is, only when no selected mark already shows where it is. In the Markdown the outline follows only one-by-one's passage, not other explicit navigation.
- "Highlight everything" shows every value's marks, in PDF, Markdown and the scrollbar strip, while nothing is selected. Selecting a value isolates its own marks: the others hide and the switch reads off, until the value is deselected or the switch is turned on again, which the next selection isolates again. Switched off, only the selected value's marks show. Marks show while the rail is on Results; in Compare, clicking `Source`, `Earlier source`, or `Later source` explicitly locates and outlines that single passage in the PDF or Markdown without enabling "Highlight everything" (switching transparently behind the scenes if the run read an earlier text, with no parsing jargon).
- **Repeated occurrences.** A saved value found in several places marks all of them. One occurrence is current: a 2px accent outline and the wider accent tick. The others keep a 1px accent outline and an accent tick of normal width. The open value shows `‹ 2 of 5 ›` to move between them, in document order, wrapping at the ends. Nothing about repetition appears on a closed row, and repetition is never shown in amber. It says where the value is, not how sure it is. A provisional preview needs at least three characters and marks every match.
- An object or list value's parts (nested fields, table cells, list entries) are their own marks, named by their part and drawn by their own link (rule, uncertain passage). Selecting the value outlines all of them; in the open value each part is a button, also in a saved review and while a decision saves, and picking it (or its mark) shows only that part's Evidence, its page and chip. Unedited, saved original populated scalar table cells can also be individually approved (`Approve` / `Approve and next`, which receives the `A` keyboard shortcut when focused in one-by-one review instead of whole-value `Approve value and next`), while whole-value `Approve` (or `Approve value`), `Edit`, and `Reject` still act on the whole value and its correction Evidence stays outlined. An edited value's parts are the edit's, and a part keeps the model's link only where the model read the same item at the same path; in an edited list, only an item read once in both, in a list that kept its length. Picking it again, or another value, chooses the whole value. A mark is its Evidence's whole block, never narrowed to a quote (ADR 0029): parts in one passage share its mark, which names each of them.
- Hover links the two sides with one look each: a mark under the pointer lights its values' rows in Results with the neutral `surface-muted` wash (a collapsed record's header for a row it hides), and a row under the pointer lights its marks with a stronger fill. No outline and no coloured edge: those are the selected value's. Hover never selects or scrolls, and it follows the pointer's own movement (`mousemove`), so a mark or a row that scrolls in under a still pointer is not lit. A mark has no browser tooltip: the field's name shows in a small tag over the mark under the pointer once the pointer rests (0.4 s), drawn beside the mark so it takes no pointer.

### Batch review grid
- A trial round's or batch's members side by side (*Review in grid* on the project page): one row per record, one column per top-level field. A member joins once it has saved values and its run completed or settled (paused, stopped or failed partway included), the same rule as the document's Results and the chat's review step (`reviewableMember`); a running one waits ("Still running: shown here once it stops").
- A member whose document was run again since is not reviewed here: its row says "This document has a newer run. Open it to review that one.", it is not read or counted in *Needs review*, and its name opens the document on that newer run. The round's member list says the same on its row, and the round's outcome ("n of m documents reviewed", "not extracted", "complete") and the chat's progress leave such a member out unless it was reviewed before (`currentBatch`).

### Batch extraction
- **How long it takes.** Before starting a run, `RunBar` shows one plain muted estimate beside the Run button (`Takes about 12 min`, or `Done in about 17 min, after work already queued` when `kei-extract` already holds at least a minute of work). Only when the server falls back to static defaults does it append ` · rough estimate`. While a batch runs, History and the batch header append the live countdown in a sibling `aria-live="off"` span (`about 6 min left`, `done in about 17 min` while every unfinished document is queued, or `taking longer than estimated` once overdue; member rows show only their status pill). Project overview cards and `ProjectStatus` keep a single line without `rough estimate` (`Extraction running · about 6 min left` on home cards, dropping the estimate if overdue; `Extraction running · 3/8 · about 6 min left` or `taking longer than estimated` in `ProjectStatus`). It is said once per screen, never as a clock time, a percentage, a badge, a sample count, or a placeholder. When an estimate is unavailable, paused, loading, failed, or an idempotent replay, nothing is shown and Run stays enabled.

### Rail chat
- The schema chat docks under every rail tab (ADR 0024): a composer line at rest; the workspace conversation fills its available rail body, with the next step and composer below it; the batch editor retains a collapsible conversation drawer, and the conversation scrolls, so the card is never drawn under the composer. Before the first schema the drawer is open by default, since the conversation is the way in.
- The next step is a permission card: a rounded warm surface, a bold title (a spinner instead of ⏵ while work runs), mono detail rows, an optional notice or error, a question, then numbered options. It sits above the composer. The review card places its actions side by side where space permits.
- Options follow §2: at most one green positive, secondary on the surface, danger in red text, and last the way past the step: the chat's composer itself, docked into the card as its last numbered option with the step's hint as its placeholder ("Something else? Say what to do instead…"), so the chat has one field while the card shows. Sending from it is a message of the conversation and sets the step aside; with the card gone the composer returns below the conversation. 1–9 choose (the composer's number focuses it); Esc while the card has focus, or the × at the right of its title, sets the step aside unsaid. A step with no way past it (a running Extraction, a review) has no ×. Consecutive answered steps share a disclosure that lists each choice chronologically. A single answered step appears as one line, ✓ title · choice (✓ title · Not yet for Esc).
- Before the first template, an instruction kept for generation is a note, not a turn: a dashed accent box on the right headed "Instruction n of N · for generation", with no reply. A question is a turn, the researcher's bubble and its answer, marked "Question · not used for generation". Each has its ✗ to remove it; counts name instructions ("Generate template (2 instructions)"). Both stay in the conversation where they were said, between the messages and answered steps around them, also after the template exists and after a reload; a question still awaiting its answer follows the conversation.
- No action: when the researcher turns down every option of a step (*Not yet*, Esc or ×) without saying anything instead, or sends a message that only declines ("no", "not now") and asks for nothing else, the chat replies "If you need help, please use the chat box below." Such a message is never kept as an instruction, proposes nothing and runs nothing (the model's `{"action":"none"}`).
- A step chosen under another view (Template, Results, History) that moves the workflow on (Generate, Continue, Apply, Discard, a Record Scope, Run, Resume, Retry, a pilot, a batch, Approve, *Not yet*) returns the rail to the conversation, so the next step stands in front of the researcher. A choice that opens a view (*View template*, *Open Results*, *Review in the Template view*, *Next document*) goes there, and a run's controls (Pause, Stop, Stop generating, Stop batch) and Export leave the view as it is.
- The conversation notes a step's choice only when it does something (Generate, Apply, Discard, a Record Scope, Run, Pause, Resume, Retry, Stop, a trial, a batch, Approve). *Not yet*, *Continue*, opening a view or another document, and Export's dialog are not noted.
- The researcher never reads "pilot": the round before the template's approval is a trial. The step is *Try template on a few documents* (*Try the revised template on a few documents* after a change), its button *Try on n documents*, its review *Review the trial results*, the phase *Try out* and a round's badge *Trial*. The code and the API keep `pilot`.
- A second trial can be skipped. Once the first trial is reviewed, and before the first approval only (never a re-approval), the chat asks *Try more documents?* (*Yes, try more documents*, or *Yes, upload more documents* when every document was tried; *No, go on to approval*). Yes shows *Try template on more documents*: the documents not tried on this revision to tick (*Try on n*), with *Upload documents* beside them, which opens the file picker and adds the PDFs to the project; with none left, the upload leads and the card waits ("Reading the new documents…") while they upload and parse. Starting that trial, or *Skip, go on to approval*, ends the question for the project (kept in this browser), and the approval follows the trial's review.
- Set aside, the Generate template step folds to its title line rather than leaving: the same rounded surface and step title, "· 2 instructions" in faint text, and a compact green Generate on the right. The title line brings the whole step back, so the way on is never lost.
- Each finished run stops the chat before anything else goes on. A generation adopted (the first, or one generated again over a template) shows *Template ready*: *View template* (green), *Continue*. A run of this document seen at work and then completed shows *Results ready*: *Open Results* (green), *Compare with previous run* (secondary, shown when the run replaced an earlier Extraction of this document; opens Compare without logging a turn), *Continue*, with what is left to check. Viewing keeps the card; Continue, Esc or a typed message ends it, and the chat goes on to its next step. With the view already open, Continue leads.

### Compare view
- **Entry & URL persistence**: Opened on demand when two Extraction Runs, cuts, or Template Revisions can be compared — from `ResultSchemaNotice`, `Results` `⋯` menu, `History`, `Template` history/previews, `RailChat` (*Compare with previous run*), Project *Templates* (*Compare revisions*), or Project *Extractions* (*Compare batches*). Document-level Compare serializes into document URL query params (`?compare=runs` or `?compare=template`) so browser Back/Forward, refresh, and links keep the compared pair; Batch Compare routes at `/projects/:id/extractions/compare?baseline=...&target=...`, and opening a document from it preserves `?fromCompareBaseline=...&fromCompareTarget=...` so `DocumentTabBar`'s *Back to Batch Compare* returns to that comparison.
- **Hybrid rail & wide dialog**: Docks inside `RightRail` (`rail`) using a single 52 px header (`headerSlot` carries `Results | Template` and the `Expand` icon button beside a contextual back button such as `← Results` or `← History`, defaulting to `← Results` when an extraction is present and `← Chat` otherwise), and stays mounted across rail collapse until explicitly closed. `Expand` opens the wide three-column collation table in a native `<dialog>` (`ModalDialog`); `Dock to rail` or clicking any `Source` returns to the rail and locates the passage.
- **Read-only scholarly collation**: Compares extracted model readings (`Extracted`) by default with a toggle to reviewed values (`With your edits`) and a `Changed` / `All` filter. Expanded rows offer `Review in Results` to jump straight to editing/approving that `valueId` in Results, break down nested `object`/`array` sub-fields or items, and list each `Different readings` alternative with its source pages.
- **Batch collation & scale**: `GET /api/batch-extractions/compare` projects batch-wide diffs server-side in a single request (`comparePages` bulk cut read) so 50+ document rounds load promptly; older servers without that endpoint fall back cleanly to progressive per-pair loading with immutable cut caching `(extractionId, snapshotVersion, feedbackVersion)`. Running (`QUEUED` / `RUNNING`) batch rounds stay frozen to the snapshot captured on open until manual `Refresh`.
- **Compare export**: Both Document Compare and Batch Compare offer CSV and XLSX downloads (`CompareExportDialog`), reusing FREE's formula protection and Excel 32,000-character cell guard; workbooks place the collation in `Comparison` alongside companion `Summary`, `Documents` (for batches), `Template Changes`, `Composite Details`, and `Different Readings` sheets. Failed runs remain in history but cannot be compared. Batch Compare opens comparable batches by default and lists unavailable results separately instead of counting them as unchanged or missing values. Compact list diffs show the changed entries and an unchanged count.
- A completed current extraction has one summary card with template, result and re-run actions. Under the chat's header, the other states use two workflow lines that keep each step's action within reach whatever card shows: a numbered circle (green ✓ once done, a spinner while it runs), the bold step name, its state in muted text, a secondary *View*/*Open*, then its action. *Template*: a green *Generate* before the first template, a secondary circular-arrow icon (drawn, not the ⟳ glyph) to generate it again, which asks first in the same *Regenerate from the document* dialog as the Template view's menu, a red *Stop* while generating. *Results*: *▶ Run* for this document, the same circular arrow to run it again, green once the template exists; none while a run is at work. An action that cannot go yet is disabled and says why in its title. A read-only inspection shows neither action.
- *Clear conversation* is a quiet text control in the project chat header (in the drawer's header when it is a drawer), shown once something is said, red on hover, unavailable while a reply or proposal is pending. It asks first in a delete dialog; the template is never touched.
- The running Extraction’s card presents status and the available Pause, Resume, Retry and Stop commands. Indexing and template-save status share the document tab strip.
- A paused or failed Extraction that ran with an earlier template than the current one (not the same template under another revision) leads with green *▶ Run again with the current template*, then Resume or Retry as secondary (they keep the earlier template), then Stop; the card asks which. Choosing it stops the Extraction, its saved values and decisions kept, and runs the current template once it has stopped.

### Toast
- Toast — message plus one optional action; float shadow; 8 s when an action is offered, 6 s for some run errors and notices, 2.6 s otherwise. Its timer holds while it is hovered or has focus within, so a researcher reaching its action does not lose it.

### Field Row
- Field row — grip, disclosure, mono name (never truncated: the type and values pills wrap under it when the line is too narrow, and a name longer than the whole line wraps onto more lines), then the worded actions "Edit", "Note" and "Delete" (Delete in danger; no tooltips, their accessible names say which field) as an overlay on the right end of the first line, shown on hover or keyboard focus and stepping aside while a pill has keyboard focus. On a touch screen, tapping the row reveals its actions for the next tap. Hidden, the overlay takes no pointer hits.
- No pill sits under the actions, so a pointer on a pill always reaches it; the name and note can use the space under the hidden actions. The name’s title gives its full text. A narrow row starts its pills on the line below the name, so they are never squeezed under their own width; at the narrowest (every row at the 264px rail) the actions take their own line below the pills, kept at rest so no row moves under a click. `src/FieldRow.tsx` holds the widths and breakpoints.
- A field’s note starts beside the pills when space allows. Otherwise it wraps below them, aligned with the field name. The one-line preview expands to show the full note in the same place.
- The row itself (not the slot above it or its children) is the drop target for "into <group>".

## 6. Motion & Interaction

| Type | Duration | Easing | Usage |
|------|----------|--------|-------|
| Micro | 150-200ms | ease | Button and hover transitions |
| Spinner | 800ms | linear | Running states |
| Entry | 200ms | ease | Toast, review row and sign-in card entry |

### Rules

- Animate only `transform` and `opacity`.
- Every interactive element needs hover and focus-visible treatment.

## 7. Depth & Surface

### Strategy

Mixed but restrained: borders define panes and cards; low shadows separate controls and the document toolbar, while stronger shadows lift PDF pages, overlays and toasts.

| Level | Token | Usage |
|-------|-------|-------|
| Page | `--shadow-page` | Rendered source document pages |
| Float | `--shadow-float` | Toasts and modal-like overlays |


### Schema authoring

The controller owns one unfinished field, record-description or complete-definition JSON input. Save commits once; Cancel discards that input. Other writes and Extraction admission require resolving it first. A replacement keeps the raw input in memory for copying, but makes its handle stale. This input is not session recovery data.

The current Code view reads as a compact template; its wide editing modal retains the complete definition, with explicit Save/Cancel and stable field IDs. Historical definitions stay verbatim and read-only. Existing fields edit in their own tree position, new fields at the end; stale input whose field disappeared remains available for copying. Note opens a dedicated notes form beside its field. The record description itself opens its edit, without a separate action row. Save and Cancel return focus to the field or description.

The existing grip is a native Move button: dragging reorders the field; a click or keyboard activation opens the destination dialog. It adds no row or space to the Edit/Note/Delete actions. Move offers the same valid destinations as mouse drag; scalar-to-group conversion is an explicit type change. Historical and project previews read loaded definitions without creating an editing controller.
