# Changelog

## 1.9.2 — 2026-11-30

### Fixed

- **One Antigravity chat no longer appears as a dozen entries.** Antigravity creates a separate
  cascade database for parallel branches of the same request, so one conversation surfaced as many
  rows sharing a title. Discovery now groups databases that share the workspace, the first user
  prompt and a ten-minute window into one entry (`variants` records how many branches existed), and
  reading imports the most complete branch once instead of concatenating duplicated prompts.
  On the development machine the list dropped from 96 rows to 81, with the review conversation's
  twelve rows collapsing to its two real sessions.

All notable changes to `dsh-plugin-external-session-sync`.

## 1.14.0 — 2026-12-03

### Added

- **Antigravity sessions that only exist as a database are now listed.** Some conversations never
  write a `transcript.jsonl` (the IDE profile leaves a zero-byte file; older ones have no `brain`
  directory at all) while `conversations/<id>.db` still holds every turn. Discovery now falls back
  to those databases, so the sessions appear in the list and import normally. On this machine the
  list grows from 104 to 113 sessions, and the IDE profile from 2 to 11.
- Database rows are cached by file size + mtime, so a repeat scan is ~40 ms instead of ~1 s.

## 1.13.1 — 2026-12-03

### Added

- **SQLite fallback for Antigravity.** When a conversation has no `transcript.jsonl` (or its log
  records no agent turn), the reader falls back to `conversations/<id>.db` and reads
  `step_type 14 -> field 19.2` for prompts and `step_type 15 -> field 20.1` for replies.
  Field 20.1 was identified by [@star10152](https://github.com/star10152) in PR #2 and verified
  here to hold the real answer rather than the reasoning in 20.3.

### Verified

- Coverage measured over 34 stored sessions: `transcript.jsonl` was never worse than SQLite and
  carried more assistant text in 7 of them, so it stays the primary source.
- Four new tests cover the fallback field paths, the reasoning field being ignored, binary
  payload rejection and missing-conversation handling (32 total).

## 1.13.0 — 2026-11-30

### Changed

- **Refresh reads only the selected application.** The source dropdown now passes `source` to
  `/status`, so choosing WorkBuddy and clicking Refresh scans only `~/.workbuddy/projects`
  (~0.3s) instead of every tool (~35s). Switching sources clears the list and asks for a refresh;
  the notice reports only that application's session count.

## 1.12.0 — 2026-11-30

### Added

- **SSH read-only discovery.** `/ssh/machines` lists the local machine plus hosts from
  `~/.ssh/config` (including jump hosts); `/status`, `/conversation` and `/sync` accept a
  `machine` parameter so remote sessions can be discovered and imported. Remote access is
  strictly read-only — nothing writes back to a remote machine.
- **Claude Code reverse sync.** Sessions mapped to `claude:<file>` can now write their DSH-only
  turns back into the originating JSONL with a byte backup and re-read verification, using the
  same verified renderer as Codex reverse sync. Filename-only mapping keys are resolved under
  `~/.claude/projects`.

### Verified

- `/ssh/machines` returns the local machine with `sshAvailable: true`; local reads still work.
- Claude reverse dry-run resolves the real JSONL; the writer was verified on a temp file
  (backup, append, re-read, correct roles and text).

## 1.11.0 — 2026-11-30

### Added

- **More sources, imported through the same pipeline.** Vendored the format/transport modules from
  `dsh-conversation-sync` into `formats/` and added a thin adapter: WorkBuddy / CodeBuddy, TRAE CLI,
  Gemini CLI, Kimi Code and OpenCode now appear in the picker alongside Codex / Claude / Antigravity.
  The existing Codex / Claude / Antigravity readers are untouched.
- Discovery is cached for 30s (a full local scan finds ~920 sessions; ~35s cold, cached after).
- Tool results stay lossless JSON; new sources are whitelisted in `/status` and the tools.

### Verified

- WorkBuddy: 279 sessions discovered, one imported end to end (3 messages, workspace attached,
  `/validate` OK). Antigravity still reads full assistant replies via `transcript.jsonl`.

## 1.10.0 — 2026-11-30

### Fixed

- **Antigravity imports now include the real assistant replies**, not just reasoning. The reader
  uses the same verified path as `dsh-conversation-sync`: `brain/<session>/.system_generated/
  logs/transcript.jsonl`, where `USER_INPUT` / `PLANNER_RESPONSE` records carry the visible
  dialogue. The old path read `conversations/<id>.db`'s `steps` table, which only stores reasoning.
- Sessions with `<USER_REQUEST>` wrappers are unwrapped; `CHECKPOINT`, `GENERIC`, `SYSTEM` and our
  own `dshSyncId` lines are filtered, so a write-back never echoes into a later import.
- Workspace (`cwd`) is recovered from the paired cascade database's `trajectory_metadata_blob`:
  84 of 92 sessions now show their project.
- Tool results are sanitized to lossless JSON (non-finite numbers dropped), fixing
  `value is not lossless JSON` on `/status` and `/conversation`.

### Added

- `appendAntigravityTurns()` in `readers-antigravity.js`: append-only write-back to the transcript
  with a byte backup (`*.dsh-sync-backup-<epoch>`), a re-read verification and `dshSyncId` markers.

## 1.9.0 — 2026-11-29

### Added

- **Antigravity support.** A third source joins Codex and Claude Code in the picker. Each Antigravity
  conversation is one SQLite database under `~/.gemini/antigravity{,-ide}/conversations/<cascade-id>.db`;
  the reader walks `steps.step_payload` (protobuf) for the user prompt (`step_type 14`), the model's
  reasoning (`15`), the turn summary (`23`) and the event time (field `5`), and recovers the project
  from the `file://` root stored in `trajectory_metadata_blob`. Opened with SQLite's read-only flag;
  listing is cached by file size + mtime, so a refresh costs ~10 ms warm.
- Both Antigravity profiles are scanned: the desktop IDE and the standalone agent.

### Verified

- 96 stored conversations discovered on the development machine (87 agent + 9 IDE) with titles,
  projects and timestamps.
- One conversation imported end to end: 4 messages, workspace `e:\HS——ocean` attached, `/validate` OK.
- Four new tests cover title selection, markdown-structure rejection and `file://` workspace recovery
  (32 total).

### Known limitation

- Antigravity does not persist the assistant reply it renders; the sidecar `.pb` files are encrypted
  (8.00 bits/byte). Imports carry prompts plus the `【思考】` reasoning trace, not final answers.



## 1.8.0 — 2026-11-10

### Changed

- Session reads go through DSH's supported API first: `sessionPersistence.open(id, 'read')`
  returns the validated header and events, so the plugin no longer depends on
  `sessionController.inspect` (removed upstream) or on decoding the log format itself.
- The raw-log decoder stays as a fallback for logs the current build refuses to restore,
  and a missing or failing `open()` degrades instead of throwing.
- Fork ancestry reads the header through the same API-first path (`readHeaderAny`).

### Verified

- `readSessionAny` closes every handle it opens, falls back when the service refuses a log,
  and tolerates a service without `open()` — covered by three new tests (28 total).
- Test fixtures now expose `open()` so the suite exercises the same path as production.

### Credits

- **Thanks to [@rumeng2580](https://github.com/rumeng2580)** — PR
  [#1](https://github.com/s17765152890-gif/dsh-plugin-external-session-sync/pull/1) identified
  that `sessionController.inspect` had been removed upstream and that reading through
  `sessionPersistence.open(id, 'read')` is the supported replacement. This feature branch now
  uses the same API-first path, with the decoded log demoted to a fallback.

## 1.2.0 — 2026-11-06

### Added

- Reverse sync (`POST /external-session-sync/reverse`, dry run by default): appends the
  turns that exist only inside a DSH session back into the Codex conversation it was
  imported from. Codex rollout files are append-only, each write is preceded by a byte
  backup (`*.reverse-sync-backup-<epoch>`) and followed by a re-read that must show the new
  records, and the payloads mirror what Codex itself writes.
- Fork resolution: a DSH "fork conversation" copies its parent and records `parentSession`
  in the session header. The fork's seeded prefix is proved equal to the parent before any
  write, and the Codex thread is taken from the imported ancestor's mapping, so a fork syncs
  back to the same "main" conversation.
- DSH runtime context (`<system-reminder>`, the runtime snapshot, the skill catalog, the
  turn timestamp) is filtered out of user messages: it is not user speech and must never be
  written into another tool's history.

### Safety

- An unscoped request is refused (HTTP 400): reverse sync only ever touches the sessions
  named in `sessionIds`.
- Threads whose rollout file no longer exists are reported instead of being recreated.
- `entry.reversed` records what was written, so a repeated request does not duplicate turns.

## 1.1.1 — 2026-11-02

### Added

- `POST /external-session-sync/unarchive`: the reverse of `/archive`, so a migration or an
  over-eager archive run can be undone per session without touching logs.

### Changed

- Migration guidance: run `migrate-heads` in small batches. Importing hundreds of large
  histories in one pass is memory-heavy and can restart the DSH process mid-run; a restart
  aborts the in-flight batch with `cannot get required service ... in inactive context`.
  Archive-then-import is idempotent, so recovering means re-running `sync` for the archived
  conversations whose `newSessionId` is missing from the migration journal.

## 1.1.0 — 2026-11-02

### Added

- `GET /external-session-sync/legacy-imports` and `POST /external-session-sync/migrate-heads`:
  detect sessions imported before the protected head, archive them, and re-import the same
  source conversation under a fresh identity. Reversible: old logs are archived, never
  deleted, so `workspaceRegistry.unarchiveSession` restores them. Every run writes
  `$DSH_HOME/external-session-sync/migration-<timestamp>.json` as a rollback journal.
- `POST /external-session-sync/self-check`: pushes the generated event shape through DSH's
  own session validator, once as written and once with the system message the runtime
  appends when a conversation continues. Nothing is persisted.

### Changed

- Native session ids carry an importer format version (`dsh-sync-native-2:`), so a migrated
  import never reuses the identity of the archived log it replaces. Existing mappings keep
  their recorded ids because re-syncing a known revision goes through the stored entry.

## 1.0.2 — 2026-11-02

### Fixed

- Imported sessions now open with a protected system head. DSH records the protected head
  only when a `system/message` is the first surface event, and that event must sit inside an
  open turn and step and be an identified message. Continuing an imported chat previously
  made the runtime append its own system message, which `session-format` rejects with
  `system/message requires a protected first surface head`, corrupting the whole log on the
  first continued turn.
- The canonical turn/step structure: the first assistant reply of a turn shares the turn's
  opening step, later replies open their own step.

### Added

- `tests/native-format.test.mjs` mirrors the V4 relations keeper, reproduces the reported
  failure for the previous shape, and proves the new shape survives continuation.

## 1.0.1 — 2026-11-02

### Fixed

- The `/sync` route had been dropped from the route table, so the panel's sync buttons hit
  the server fallback and reported a non-JSON response.
- A non-user `session/title` now always cites a message sequence; with no user message to
  anchor, the event is omitted instead of being written invalid.
- An unreadable stored log is detected, left untouched, and the conversation is re-imported
  under a deterministic `recovered` identity instead of failing forever (reported in
  `recovered[]`).
- The client separates request timeouts from body-read aborts and reports the HTTP status
  plus a body excerpt instead of a generic "invalid response".

## 1.0.0 — 2026-11-01

### Added

- Discover Codex threads from `state_5.sqlite` and merge every `rollout-*.jsonl` segment of a
  thread, including rollouts that exist on disk before Codex indexes them.
- Import Codex and Claude Code history into native DSH sessions through the Session,
  Session Persistence, Session Controller and Workspace Registry APIs.
- Verify an import: body readable, original session id resumed, project registered.
  Repeated syncs repair a missing registration without rewriting history.
- Web panel with source picker, search, per-session and bulk sync, and "continue in DSH".
- Bulk archival for old sessions (1 / 3 / 6 / 12 months), pinned sessions never archived,
  empty projects unregistered only after a real archive in the same request.
- Three agent tools: `codex_sync_status`, `codex_sync_import`, `codex_read_conversation`.