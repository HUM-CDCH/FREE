# 0049: A table cell can be edited on its own

Date: 2026-12-02. Status: accepted.

## Context

A table is one saved value. Its populated cells could be approved one by one, but a wrong cell could only be
corrected by editing the whole value. That edit replaces the table, clears the cell approvals already made and
closes the other cells to individual review: one misread number in a list of two hundred references ended the
cell-by-cell review of all of them.

## Decision

- **One cell takes an edit.** The cell save accepts a `value` for one named cell in place of `approved`. The cell
  must be one of the value's original populated cells, the value must fit the cell's own field and differ from the
  extracted one. A cell is approved as read or edited, never both: an approved cell is undone first, an edited
  cell is edited again or undone.
- **It is stored with the cell approvals.** The cell decision of a value keeps `editedCells` (path and value) beside
  `approvedCells`, in the same revisioned correction. It belongs to its result snapshot and Decision Version and is
  cleared by a whole-value edit, rejection or reset, exactly as an approval is.
- **The reviewed value carries it.** Wherever the reviewed value is read (Results, the whole-value editor's draft,
  exports), the edited cell holds the researcher's value; every other cell is the model's, at its own path, with
  its Evidence link. The edited cell links no Evidence of its own.
- **It decides its cell.** An edited cell counts as decided: a table whose cells are all approved or edited is
  approved as a whole. Undo restores the extracted cell and reopens it.
- **Where it shows.** The picked cell's decision offers *Edit* beside *Approve* (`E` in one by one), with the
  typed editor of that cell's field. The picked cell reads as a field: picking it again opens that editor in its
  place (in the bar under a compact table); a cell that cannot be edited is unpicked instead, as before. Saved, the
  cell reads *Edited* with *Original:* and *Undo edit*. The Evidence
  sheet of an export adds a row per edited cell, as it does per approved cell.

## Consequences

- A cell edit is not guidance for later Extractions: like a cell approval it is never an included correction. To
  guide the model, edit the whole value.
- A cell the model left empty cannot be filled in this way; only populated original cells are reviewable.
- A finalized review's digest names the cell edits of its cut. A cut without cell edits digests as before.
- The value history across Extractions shows the model's reading and whole-value decisions only, as it does for
  cell approvals.
