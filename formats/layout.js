import { createHash } from 'node:crypto'

/**
 * Where each tool expects its rollout files to live, and which id inside the
 * file has to match the file name.
 *
 * This module exists because "write the file somewhere under the home
 * directory" is not the same as "write it where the tool looks". Both Claude
 * Code and Codex index sessions by path, and both parse meaning out of the
 * file NAME:
 *
 *   Claude Code  ~/.claude/projects/<cwd with every non-alphanumeric -> ->/<uuid>.jsonl
 *                The picker filters stems with a strict UUID regex and takes the
 *                session id FROM THE FILENAME, so a file called `dsh-...jsonl`
 *                is invisible no matter how valid its contents are.
 *
 *   Codex CLI    ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ISO>-<uuid>.jsonl
 *                The name is parsed right-to-left for a UUID and left-to-right
 *                for the date; `session_meta.payload.id` must equal that uuid or
 *                the rollout is rejected as "does not start with session
 *                metadata" / attributed to the wrong thread.
 *
 * Everything here is pure so it can be unit tested without a filesystem.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** True for a canonical 8-4-4-4-12 hex UUID. */
export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

/**
 * Claude Code's project directory name.
 *
 * The CLI takes the session's cwd and replaces EVERY character that is not
 * `[A-Za-z0-9]` with `-` — not just the slashes. Verified against 16 real
 * project directories: replacing only `/` mismatches any cwd containing `_`
 * (e.g. `.../DSH_ALL/claude` -> `-Users-...-DSH-ALL-claude`), while the
 * non-alphanumeric rule reproduces all 16.
 */
export function claudeProjectSlug(cwd) {
  return String(cwd ?? '').replace(/[^A-Za-z0-9]/g, '-')
}

/**
 * Kimi Code's workspace directory name: `wd_<project>_<sha256(cwd)[:12]>`.
 *
 * Verified against the one real session on this machine:
 * `/Users/sheensong/Workspace/.../CoSRA` -> `wd_cosra_804a9c23b502`, where
 * `804a9c23b502` is the first 12 hex digits of the SHA-256 of that exact path.
 * Writing anywhere else means the CLI never lists the conversation.
 */
export function kimiWorkspaceDir(cwd) {
  const root = String(cwd ?? '')
  const slug = baseName(root).toLowerCase().replace(/[^a-z0-9]/g, '') || 'project'
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 12)
  return `wd_${slug}_${digest}`
}

/**
 * Gemini CLI's per-project scratch directory name.
 *
 * Two naming schemes exist in the wild, and the CLI itself keeps the pairing in
 * `~/.gemini/projects.json` (`{projects: {"<abs root>": "<name>"}}`):
 *   1. a human-readable slug registered per project ("helios", "mypapers-1");
 *   2. `sha256(<abs root>)` for runs that bypassed that registry (four such
 *      directories on this machine matched the SHA-256 of their root exactly).
 * The caller resolves the slug from projects.json when it can and falls back to
 * the hash, which the CLI also accepts.
 */
export function geminiProjectDir(cwd, slug) {
  const name = slug || createHash('sha256').update(String(cwd ?? '')).digest('hex')
  return { name, projectRoot: String(cwd ?? '') }
}

/** `YYYY/MM/DD` partitions Codex uses for rollouts, in LOCAL time. */
export function codexDateParts(ms) {
  const date = new Date(Number(ms) || Date.now())
  const pad = value => String(value).padStart(2, '0')
  return [String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate())]
}

/**
 * Codex's rollout file name: `rollout-2026-11-29T18-40-02-<uuid>.jsonl`.
 *
 * Colons and dots become dashes because the parser splits the name on `-` and
 * only accepts the literal `[y]-[m]-[d]T[h]-[mi]-[s]` prefix.
 */
export function codexRolloutName(ms, uuid) {
  // Second precision only: a real name is
  // `rollout-2026-11-17T12-11-39-<uuid>.jsonl`. Keeping the milliseconds
  // produced `...T12-30-45-000-<uuid>`, an extra segment the parser does not
  // expect after the seconds.
  const iso = new Date(Number(ms) || Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `rollout-${iso.replace(/[:]/g, '-').replace(/Z$/, '')}-${uuid}.jsonl`
}

/** Basename of a POSIX or Windows path, without touching the rest. */
export function baseName(filePath) {
  const text = String(filePath ?? '').replace(/\\/g, '/')
  const index = text.lastIndexOf('/')
  return index === -1 ? text : text.slice(index + 1)
}

/**
 * The session id a tool will read back out of a path.
 *
 * Claude: the file stem must be the uuid. Codex: the last dash-separated chunk
 * of the stem, before `.jsonl` / `.jsonl.zst`. Returns '' when the name does
 * not carry a uuid, which is the honest answer for a file we cannot attribute.
 */
export function sessionIdFromPath(kind, filePath) {
  const name = baseName(filePath).replace(/\.jsonl(\.zst)?$/i, '')
  if (kind === 'claude') return isUuid(name) ? name : ''
  if (kind === 'codex' || kind === 'trae') {
    const parts = name.split('-')
    for (let index = parts.length - 5; index >= 0 && index >= parts.length - 12; index -= 1) {
      const candidate = parts.slice(index).join('-')
      if (isUuid(candidate)) return candidate
    }
    return ''
  }
  return ''
}

/**
 * The path a brand-new session should be written to, plus the id the file must
 * carry internally.
 *
 * `join` is passed in because an SSH machine needs `path.posix.join` while the
 * local one uses the platform separator.
 */
export function suggestPath({ kind, home, cwd, now = Date.now(), uuid, join, slug }) {
  const id = uuid
  if (kind === 'claude') {
    const dir = join(home, '.claude', 'projects', claudeProjectSlug(cwd))
    return { dir, name: `${id}.jsonl`, path: join(dir, `${id}.jsonl`), sessionId: id, kind }
  }
  if (kind === 'codex' || kind === 'trae') {
    const root = kind === 'codex' ? join(home, '.codex', 'sessions') : join(home, '.trae', 'cli', 'sessions')
    const [year, month, day] = codexDateParts(now)
    const dir = join(root, year, month, day)
    const name = codexRolloutName(now, id)
    return { dir, name, path: join(dir, name), sessionId: id, kind }
  }
  if (kind === 'gemini') {
    // Gemini CLI indexes a session by `sessionId` INSIDE the file, and by the
    // per-project directory it was recorded under. Both the file name and that
    // id have to agree, and the file must sit in `<project>/chats/`, so the
    // directory is the caller-resolved project name (projects.json slug or the
    // SHA-256 of the root) instead of a folder we made up.
    const project = geminiProjectDir(cwd, slug)
    const dir = join(home, '.gemini', 'tmp', project.name, 'chats')
    const stamp = new Date(Number(now) || Date.now()).toISOString().slice(0, 16).replace(/[:.]/g, '-')
    const name = `session-${stamp}-${id}.jsonl`
    return { dir, name, path: join(dir, name), sessionId: id, kind, projectRoot: project.projectRoot, projectName: project.name }
  }
  if (kind === 'kimi') {
    // `sessions/wd_<project>_<hash>/ses_<uuid>/agents/main/wire.jsonl`, plus a
    // `state.json` beside it: that file is what the CLI lists and what it shows
    // as the title, so it is written together with the wire log.
    const workspace = join(home, '.kimi-code', 'sessions', kimiWorkspaceDir(cwd))
    const dir = join(workspace, `ses_${id}`, 'agents', 'main')
    return { dir, name: 'wire.jsonl', path: join(dir, 'wire.jsonl'), sessionId: id, kind, stateDir: join(workspace, `ses_${id}`) }
  }
  if (kind === 'antigravity') {
    const dir = join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs')
    return { dir, name: 'transcript.jsonl', path: join(dir, 'transcript.jsonl'), sessionId: id, kind }
  }
  if (kind === 'workbuddy') {
    const dir = join(home, '.workbuddy', 'projects', 'dsh-conversation-sync')
    const name = `${id}.jsonl`
    return { dir, name, path: join(dir, name), sessionId: id, kind }
  }
  const dir = join(home, '.dsh-conversation-sync', 'exports')
  const name = `${id}.jsonl`
  return { dir, name, path: join(dir, name), sessionId: id, kind }
}
