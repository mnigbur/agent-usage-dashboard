# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers who run coding agents across several Projects on their own machine. Each install has one user, who opens the dashboard at a desk, on a desktop monitor next to an editor and terminal, often under low light.

## Product Purpose

A local view of everything measurable about the agent Sessions on one machine. Its job is exploration: browsing what the agents did, spotting patterns, and finding out which statistics are worth keeping. Success is that the user notices something they did not know and can follow it down to a single Session.

## Positioning

It joins the user's own Claude Code, Codex, Antigravity CLI (`agy`), T3 Code, and Orca records into one local history that outlasts the originals, and is honest about what each number is based on. Sources that are not installed are skipped.

## Operating Context

Runs on localhost (`127.0.0.1`), started by hand. Data is imported via the CLI, the in-app refresh button, or an optional 15-minute systemd user timer. Used alongside the agents it measures. Where each Source keeps its data is set in `config.json`, with per-machine overrides in `config.local.json`.

## Capabilities and Constraints

Nine tabs share one filter bar: Overview, Cost & Tokens, Tools, Failures, Delegation, Context, Output, Sessions, and Data Health. Any Session opens into a timeline and an on-demand transcript read from the original file. Terminology is defined in `GLOSSARY.md` and used as written across the code and UI. Single user, localhost only, no external hosts during normal use (price snapshots are refreshed only when invoked deliberately).

## Evidence on Hand

The user's real Session data in their local SQLite database; no sample data is bundled. Costs are always API-Equivalent Cost—never what was paid on a subscription—and stay labelled that way, with Estimated Cost called out where a Source did not record one.

## Product Principles

- Exploration comes first: every summary should lead down to the detail behind it.
- Never overstate a number. Partial, approximate, or single-Source data says so where it is shown.
- Private by default. Nothing leaves the machine, and transcripts are never copied into the database.
- Keep only what earns its place; a tab or chart that stops paying off is cut.

## Accessibility & Inclusion

Every chart has a table view, and colour is never the only way to tell series apart. The UI supports both Classic and Cyberpunk themes and keyboard dismissal for dialogs.
