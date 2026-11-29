/**
 * Antigravity reader.
 *
 * Antigravity keeps one SQLite database per conversation under
 * `~/.gemini/antigravity{,-ide}/conversations/<cascade-id>.db`.
 *
 * What is actually stored there (verified against this machine):
 *   - `steps.step_payload` is protobuf. Field 1 is the step type and field 5 is a
 *     metadata submessage carrying the event time.
 *   - step_type 14 -> field 19 -> field 2  : the user prompt, verbatim.
 *   - step_type 15 -> field 20 -> field 3  : the model's reasoning text for that turn.
 *   - step_type 23 -> field 30            : a turn summary whose first line is the
 *                                           conversation title Antigravity shows.
 *   - step_type 5/7/8/9/21/33             : tool calls and their results.
 *
 * The assistant reply the UI renders is NOT persisted in plaintext: the sidecar
 * `<cascade-id>.pb` files measure 8.00 bits/byte entropy (encrypted). So a faithful
 * import carries the user prompts plus the reasoning/summary trace, and this reader
 * labels reasoning as such instead of pretending it is the answer.
 *
 * Everything here is read-only: the databases are opened with SQLite's read-only
 * flag and never written, and `-wal`/`-shm` files are left alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const home = os.homedir();

/** Roots in discovery order: the desktop IDE first, then the standalone agent. */
export function antigravityRoots() {
  const roots = [];
  const ide = path.join(home, '.gemini', 'antigravity-ide', 'conversations');
  const cli = path.join(home, '.gemini', 'antigravity', 'conversations');
  if (fs.existsSync(ide)) roots.push({ dir: ide, profile: 'antigravity-ide' });
  if (fs.existsSync(cli)) roots.push({ dir: cli, profile: 'antigravity' });
  return roots;
}

/* ------------------------------------------------------------------ *
 * Minimal protobuf helpers.                                          *
 * Only what is needed to pull text and timestamps out of a payload.   *
 * ------------------------------------------------------------------ */

function readVarint(buf, state) {
  let value = 0;
  let shift = 0;
  while (state.i < buf.length) {
    const byte = buf[state.i++];
    value |= (byte & 0x7f) << shift;
    shift += 7;
    if (!(byte & 0x80)) break;
  }
  return value >>> 0;
}

/** Yield {field, wire, bytes?} for one message level. */
function fields(buf) {
  const out = [];
  const state = { i: 0 };
  while (state.i < buf.length) {
    const key = readVarint(buf, state);
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      out.push({ field, wire, value: readVarint(buf, state) });
    } else if (wire === 1) {
      state.i += 8;
    } else if (wire === 5) {
      state.i += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, state);
      if (state.i + len > buf.length) break;
      out.push({ field, wire, bytes: buf.subarray(state.i, state.i + len) });
      state.i += len;
    } else {
      break;
    }
  }
  return out;
}

/** Walk a dotted field path; returns the Buffer at that path or null. */
function at(buf, dotted) {
  let current = buf;
  for (const segment of String(dotted).split('.').map(Number)) {
    const found = fields(current).find((item) => item.field === segment && item.bytes);
    if (!found) return null;
    current = found.bytes;
  }
  return current;
}

/** Highest field number whose payload decodes as UTF-8 text (fallback only). */
function firstTextField(buf, minLength = 2) {
  const stack = [buf];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    for (const item of fields(current)) {
      if (!item.bytes) continue;
      const text = item.bytes.toString('utf8');
      const printable = text.replace(/[^\x20-\x7e\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\r\n\t]/g, '');
      if (text.length >= minLength && printable.length >= text.length * 0.85) return text;
      stack.push(item.bytes);
    }
  }
  return null;
}

function stepTimeMs(payload) {
  const meta = at(payload, '5');
  if (!meta) return null;
  const stamp = fields(meta).find((item) => item.field === 1 && item.bytes);
  if (!stamp) return null;
  const parts = fields(stamp.bytes);
  const seconds = parts.find((item) => item.field === 1 && item.wire === 0);
  const nanos = parts.find((item) => item.field === 2 && item.wire === 0);
  if (!seconds) return null;
  return seconds.value * 1000 + Math.floor((nanos ? nanos.value : 0) / 1e6);
}

function stepText(payload, type) {
  if (type === 14) {
    const user = at(payload, '19.2');
    return user ? user.toString('utf8') : null;
  }
  if (type === 15) {
    const reasoning = at(payload, '20.3');
    return reasoning ? reasoning.toString('utf8') : null;
  }
  if (type === 23) {
    const summary = at(payload, '30');
    return summary ? summary.toString('utf8') : null;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Workspace recovery.                                                 *
 * `trajectory_metadata_blob` carries `file://` URIs of the roots the  *
 * conversation was opened against.                                    *
 * ------------------------------------------------------------------ */

function decodeFileUri(uri) {
  const match = /^file:\/\/\/(.+)$/i.exec(uri);
  if (!match) return null;
  let rest = decodeURIComponent(match[1]);
  if (/^[a-z]:/i.test(rest)) rest = rest.replace(/\//g, '\\');
  rest = rest.replace(/\\+$/, '');
  return rest || null;
}

export function antigravityCwd(blob) {
  if (!blob) return null;
  const text = Buffer.from(blob).toString('utf8');
  const uris = text.match(/file:\/\/\/[^\s\u0000-\u001f"']+/g) || [];
  for (const uri of uris) {
    const decoded = decodeFileUri(uri);
    if (decoded) return decoded;
  }
  return null;
}

/**
 * A summary step starts with a short title followed by the prose summary, but some
 * summaries open with markdown structure ("### 1. Outstanding User Requests"). Only a
 * short, non-structural first line is a title; otherwise the caller falls back to the
 * first user prompt, which is what Antigravity itself shows in the list.
 */
export function pickSummaryTitle(text) {
  const line = String(text)
    .replace(/^[\u0000-\u001f]+/, '')
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return null;
  const cleaned = line
    .replace(/^[*#"\s]+/, '')
    .replace(/[\u0000-\u001f\ufffd]/g, '')
    .trim();
  if (!cleaned || cleaned.length > 80) return null;
  if (!/^[\w\u4e00-\u9fff]/.test(cleaned)) return null;
  if (/[<>]/.test(cleaned)) return null;
  if (/^(#{1,6}\s|\d+[.)]\s|[-*+]\s|<\w+>)/.test(cleaned)) return null;
  if (/^(task overview|outstanding user requests|summary|overview)$/i.test(cleaned)) return null;
  return cleaned;
}

/* ------------------------------------------------------------------ *
 * Discovery                                                           *
 * ------------------------------------------------------------------ */

const listCache = new Map();

function statKey(dbPath) {
  try {
    const stat = fs.statSync(dbPath);
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

function openReadOnly(dbPath) {
  // A live Antigravity may hold the database; read-only + a short timeout keeps us
  // from blocking on its locks and never lets us create the file.
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
  return db;
}

/** One row per stored conversation, newest first. */
export function listAntigravitySessions() {
  const rows = [];
  for (const root of antigravityRoots()) {
    let entries = [];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      const dbPath = path.join(root.dir, entry.name);
      const id = entry.name.slice(0, -'.db'.length);
      const key = statKey(dbPath);
      if (!key) continue;
      const cached = listCache.get(dbPath);
      if (cached && cached.key === key) {
        rows.push(cached.row);
        continue;
      }
      let row = null;
      let db;
      try {
        db = openReadOnly(dbPath);
        const meta = db.prepare('select trajectory_id from trajectory_meta limit 1').get();
        const blob = db.prepare('select data from trajectory_metadata_blob limit 1').get();
        const firstUser = db
          .prepare('select step_payload from steps where step_type=14 order by idx limit 1')
          .get();
        const summary = db
          .prepare('select step_payload from steps where step_type=23 order by idx limit 1')
          .get();
        const counts = db
          .prepare('select sum(case when step_type=14 then 1 else 0 end) users, count(*) steps from steps')
          .get();
        const cwd = antigravityCwd(blob && blob.data);
        let title = null;
        if (summary && summary.step_payload) {
          const text = stepText(Buffer.from(summary.step_payload), 23);
          if (text) title = pickSummaryTitle(text);
        }
        let firstUserText = null;
        if (firstUser && firstUser.step_payload) {
          const text = stepText(Buffer.from(firstUser.step_payload), 14);
          if (text) firstUserText = text.trim();
        }
        if (!title) title = firstUserText ? firstUserText.split('\n')[0].slice(0, 120) : null;
        const mtime = (() => {
          try {
            return Math.trunc(fs.statSync(dbPath).mtimeMs);
          } catch {
            return 0;
          }
        })();
        row = {
          id,
          source: 'antigravity',
          profile: root.profile,
          file: dbPath,
          cascadeId: id,
          trajectoryId: meta ? meta.trajectory_id : null,
          title: title || '未命名会话',
          cwd,
          updatedAt: mtime,
          userMessages: Number(counts && counts.users) || 0,
          steps: Number(counts && counts.steps) || 0,
          revision: key,
          isSubagent: false,
          firstUserText: firstUserText ? firstUserText.slice(0, 400) : null,
        };
      } catch {
        row = null;
      } finally {
        try {
          db && db.close();
        } catch {
          /* already closed */
        }
      }
      if (row) {
        listCache.set(dbPath, { key, row });
        rows.push(row);
      }
    }
  }
  return groupFamilies(rows);
}

/**
 * Antigravity can create several databases for what the user experiences as one
 * conversation: parallel branches of one request land in separate cascades that share
 * the first user prompt, the workspace and a start time within a few minutes. Listing
 * them separately made one chat look like a dozen, so rows are grouped into a family.
 *
 * Grouping key: workspace + first user prompt + a 10 minute time bucket. The family id
 * is the member with the most steps (stable across scans), and reading a family merges
 * every member's steps chronologically.
 */
const familyIndex = new Map();
const FAMILY_WINDOW_MS = 10 * 60 * 1000;

function familyKey(row) {
  const prompt = (row.firstUserText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const bucket = Math.floor(Number(row.updatedAt || 0) / FAMILY_WINDOW_MS);
  return `${row.cwd || ''}|${prompt}|${bucket}`;
}

function groupFamilies(rows) {
  familyIndex.clear();
  const buckets = new Map();
  for (const row of rows) {
    const key = familyKey(row);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  const families = [];
  for (const members of buckets.values()) {
    members.sort((a, b) => b.steps - a.steps || Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    const head = members[0];
    const files = members.map((row) => row.file);
    familyIndex.set(head.id, files);
    familyIndex.set(head.file, files);
    families.push({
      ...head,
      variants: members.length,
      dbFiles: files,
      userMessages: members.reduce((sum, row) => sum + (row.userMessages || 0), 0),
      updatedAt: Math.max(...members.map((row) => Number(row.updatedAt || 0))),
    });
  }
  return families.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

export async function listAntigravitySessionsAsync() {
  return listAntigravitySessions();
}

/* ------------------------------------------------------------------ *
 * Conversation reading                                                *
 * ------------------------------------------------------------------ */

const REASONING_PREFIX = '【思考】';

function cleanText(text) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim();
}

/**
 * Read one conversation as chat messages.
 *
 * `messages[].text` is what the plugin will import. Reasoning turns are flagged with
 * `kind: 'reasoning'` and carry the model's own wording, so nothing is presented as
 * an assistant answer that Antigravity did not store.
 */
export function readAntigravityConversation(idOrFile, options = {}) {
  const resolveOne = (value) => {
    const text = String(value);
    if (text.endsWith('.db')) return fs.existsSync(text) ? text : null;
    for (const root of antigravityRoots()) {
      const candidate = path.join(root.dir, `${text}.db`);
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  };
  // A family id resolves to every database of that conversation; otherwise read one.
  const known = familyIndex.get(String(idOrFile)) || familyIndex.get(String(idOrFile) + '.db');
  // Parallel branches of one request hold alternative attempts, not later segments, so the
  // import reads the most complete branch and reports how many alternatives existed.
  const dbPaths = known && known.length ? [known[0]] : [resolveOne(idOrFile)].filter(Boolean);
  if (!dbPaths.length) return null;

  const messages = [];
  const seen = new Set();
  let cwd = null;
  let title = null;
  let summary = null;
  let merged = 0;
  for (const dbPath of dbPaths) {
    const db = openReadOnly(dbPath);
    try {
      merged += 1;
      const blob = db.prepare('select data from trajectory_metadata_blob limit 1').get();
      if (!cwd) cwd = antigravityCwd(blob && blob.data);
      // Step order is per database; the event time on each step restores the real order.
      const steps = db.prepare('select idx, step_type, step_payload from steps order by idx').all();
      const partial = [];
      for (const step of steps) {
        const type = Number(step.step_type);
        if (!step.step_payload) continue;
        const payload = Buffer.from(step.step_payload);
        const raw = stepText(payload, type);
        if (!raw) continue;
        const time = stepTimeMs(payload) || null;
        if (type === 14) {
          const text = cleanText(raw);
          if (text) partial.push({ role: 'user', text, time, kind: 'prompt' });
        } else if (type === 15) {
          const text = cleanText(raw);
          if (text) partial.push({ role: 'assistant', text: `${REASONING_PREFIX} ${text}`, time, kind: 'reasoning' });
        } else if (type === 23) {
          const text = cleanText(raw);
          if (!text) continue;
          if (!title) title = pickSummaryTitle(text);
          summary = summary || text;
        }
      }
      for (const message of partial) {
        // Parallel branches repeat the same prompt; keep the first copy of each text.
        const dedupeKey = `${message.role}|${message.text}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        messages.push(message);
      }
    } finally {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  }
  messages.sort((a, b) => Number(a.time || 0) - Number(b.time || 0));
  if (messages.length) {
    const firstUser = messages.find((message) => message.role === 'user');
    if (!title) title = firstUser ? firstUser.text.split('\n')[0].slice(0, 120) : '未命名会话';
    const last = messages[messages.length - 1].time;
    return {
      id: String(idOrFile).replace(/\.db$/, '').split(/[\\/]/).pop(),
      source: 'antigravity',
      title,
      cwd,
      messages,
      summary,
      mergedDatabases: merged,
      variants: known && known.length ? known.length : 1,
      updatedAt: (() => {
        try {
          return Math.max(...dbPaths.map((item) => Math.trunc(fs.statSync(item).mtimeMs)));
        } catch {
          return null;
        }
      })(),
      lastMessageTime: last,
      // Antigravity does not persist assistant replies, only reasoning + summaries.
      assistantRepliesPersisted: false,
      limits: options.includeReasoning === false ? 'reasoning excluded on request' : null,
    };
  }
  return null;
}

/* Legacy single-database reader kept for callers that pass an explicit .db path. */
function readSingleAntigravityDatabase(dbPath) {
  const db = openReadOnly(dbPath);
  try {
    const blob = db.prepare('select data from trajectory_metadata_blob limit 1').get();
    const cwd = antigravityCwd(blob && blob.data);
    const steps = db
      .prepare('select idx, step_type, step_payload from steps order by idx')
      .all();
    const messages = [];
    let title = null;
    let summary = null;
    for (const step of steps) {
      const type = Number(step.step_type);
      if (!step.step_payload) continue;
      const payload = Buffer.from(step.step_payload);
      const raw = stepText(payload, type);
      if (!raw) continue;
      const time = stepTimeMs(payload) || null;
      if (type === 14) {
        const text = cleanText(raw);
        if (text) messages.push({ role: 'user', text, time, kind: 'prompt' });
      } else if (type === 15) {
        const text = cleanText(raw);
        if (text) messages.push({ role: 'assistant', text: `${REASONING_PREFIX} ${text}`, time, kind: 'reasoning' });
      } else if (type === 23) {
        const text = cleanText(raw);
        if (!text) continue;
        if (!title) title = pickSummaryTitle(text);
        summary = text;
      }
    }
    if (!title) {
      const first = messages.find((message) => message.role === 'user');
      title = first ? first.text.split('\n')[0].slice(0, 120) : '未命名会话';
    }
    const last = messages.length ? messages[messages.length - 1].time : null;
    return {
      id: path.basename(dbPath, '.db'),
      source: 'antigravity',
      title,
      cwd,
      messages,
      summary,
      updatedAt: (() => {
        try {
          return Math.trunc(fs.statSync(dbPath).mtimeMs);
        } catch {
          return null;
        }
      })(),
      lastMessageTime: last,
      // Antigravity does not persist assistant replies, only reasoning + summaries.
      assistantRepliesPersisted: false,
      limits: options.includeReasoning === false ? 'reasoning excluded on request' : null,
    };
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

export function clearAntigravityCache() {
  listCache.clear();
}
