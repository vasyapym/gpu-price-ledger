# Improve the workflow

This repo runs daily and will keep gaining sources and markets. Refine it as you work so the next agent's job is easier — without adding complexity or bloat.

Most agents working here are smaller models. Prefer small, obvious, verified improvements over clever redesigns.

## Do without asking

Make these improvements directly, commit, and push as you go:

- **Site notes (`docs/technology-notes.md`)** — highest cumulative value. Add or update verified selectors, charsets, JSON-LD patterns, region evidence, transport quirks and live gotchas learned from a real capture or probe. Fix a wrong note in place.
- **Small verified source fixes** — when a retained capture shows a layout/selector/region-evidence change, fix the adapter or source rule yourself, keep fail-closed semantics, add/update tests, bump that source's `release` + `source:lock`, and report in 1 line. Do not stop to ask for these smaller changes (owner rule, 2027-01-02).
- **Small doc fixes (`AGENTS.md`, `STATE.md`, `README.md`, `architecture.md`, `operations.md`, `recovery.md`, `sources/register.md`)** — fix a wrong or stale line, clarify a step you just tripped over, remove superseded text.
- **Light upkeep** — broken links, typos, notes that no longer match the code.
- **Raising a prose cap** (`scripts/records-check.mjs`): if trimming still needs room, raise the cap, and report which cap, old → new, and why in your 1-line report. Name the new information, its owner and its bounded entry point.

## Ask the owner first

Stop and ask before making any change that is structural or dramatic:

- Architecture, schema or migrations, source admission policy, release/digest workflow, board catalog.
- Folder layout, new core docs/scripts/checks, or changing a settled architectural/cross-market policy rule.
- Broadly rewriting an existing doc when a targeted edit would do.

When unsure whether a change is too dramatic, treat it as dramatic: finish the task, mention the idea in 1–2 lines to the owner, and wait.

## Where notes belong

- **Website how-to, selectors, quirks, transport and live gotchas** → `docs/technology-notes.md`. Durable source identity, URLs and pins stay in `src/sources/KEY/source.ts`; policy stays in `sources/register.md`.
- **Design and boundaries** → `docs/architecture.md`.
- **Procedures** → `docs/operations.md`; backup and recovery → `docs/recovery.md`.
- **Dated live state** → `docs/STATE.md`; repo-wide rules → `AGENTS.md` (keep tiny).
- **This file (`improve.md`)** — policy only: never add notes/facts here; texts are added to the matching docs above.

## Keep it light

- **Verified reality only.** Record what you actually ran or observed — never guesses, theory or hypothetical advice.
- **One source's quirk stays local.** Promote a lesson to shared notes only if it helps another source.
- **Edit in place; no dated diaries.** If a new fact replaces an old one, delete the old line.
- **Fix the source, not a warning.** If stale text caused a mistake, fix that line instead of stacking a new warning below it.
- **Merge and prune as you add.** Check whether the topic is already covered and merge cleanly; trim notes that no longer match how the repo works.

## Landing an improvement

- Keep workflow edits small and clean — own paths only; commit and push with the task unless the owner said otherwise.
- Run `npm run validate` (or at least affected tests and `npm run records:check`).
- Never edit the orchestrate skill; workflow fixes belong in this repo.
- Mention any autonomous doc improvement in 1 line in your reply to the owner so nothing changes silently.
