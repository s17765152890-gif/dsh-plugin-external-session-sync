/**
 * Antigravity reader/writer — ported from dsh-conversation-sync (same profile),
 * whose Antigravity adapter is verified against this machine.
 *
 * Storage (verified here): `~/.gemini/antigravity{,-ide}/brain/<session>/.system_generated/
 * logs/transcript.jsonl`. 102 of 249 brain directories carry it (12 IDE + 90 agent).
 * Each line is JSON: {source, type, created_at, content, step_index, model, tool_calls}.
 * The user turn is `USER_INPUT` / source containing USER, with the text wrapped in
 * `<USER_REQUEST>…</USER_REQUEST>`; the assistant turn is `PLANNER_RESPONSE` / source
 * containing MODEL and carries the REAL reply — this is why the transcript beats the
 * SQLite `steps` table, which only holds reasoning.
 *
 * Writes append rendered lines to the same file. Every written line carries `dshSyncId`
 * and the reader skips such lines, so our own writes never echo back into an import.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const home = os.homedir();

export function antigravityRoots() {
  const roots = [];
  for (const [dir, profile] of [
    ['antigravity-ide', 'antigravity-ide'],
    ['antigravity', 'antigravity'],
    ['antigravity-cli', 'antigravity-cli'],
  ]) {
    const brain = path.join(home, '.gemini', dir, 'brain');
    if (fs.existsSync(brain)) roots.push({ brain, config: path.join(home, '.gemini', dir), profile });
  }
  return roots;
}

const LOG_REL = path.join('.system_generated', 'logs', 'transcript.jsonl');
const listCache = new Map();
const cwdCache = new Map();

/**
 * `transcript.jsonl` carries no working directory, so the project is recovered from the
 * sibling cascade database (`<config>/conversations/<id>.db`), whose
 * `trajectory_metadata_blob` holds the `file://` root the conversation was opened on.
 * Opened read-only; a missing or locked database simply yields null.
 */
function decodeFileUri(uri) {
  const match = /^file:\/\/\/(.+)$/i.exec(uri);
  if (!match) return null;
  let rest = decodeURIComponent(match[1]);
  if (/^[a-z]:/i.test(rest)) rest = rest.replace(/\//g, '\\');
  rest = rest.replace(/\\+$/, '');
  return rest || null;
}

export function antigravityCwdFromBlob(blob) {
  if (!blob) return null;
  const text = Buffer.from(blob).toString('utf8');
  const uris = text.match(/file:\/\/\/[^\s\u0000-\u001f"']+/g) || [];
  for (const uri of uris) {
    const decoded = decodeFileUri(uri);
    if (decoded) return decoded;
  }
  return null;
}

export function antigravityCwd(configDir, id) {
  if (!configDir || !id) return null;
  const dbPath = path.join(configDir, 'conversations', `${id}.db`);
  let stat;
  try {
    stat = fs.statSync(dbPath);
  } catch {
    return null;
  }
  const key = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  const cached = cwdCache.get(dbPath);
  if (cached && cached.key === key) return cached.cwd;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1200 });
    const row = db.prepare('select data from trajectory_metadata_blob limit 1').get();
    const cwd = antigravityCwdFromBlob(row && row.data);
    cwdCache.set(dbPath, { key, cwd });
    return cwd;
  } catch {
    return null;
  } finally {
    try {
      db && db.close();
    } catch {
      /* already closed */
    }
  }
}

/** Lossless-JSON safe: drop lone surrogates and control characters that DSH rejects. */
export function safeText(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}
function textOf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n');
  if (value && typeof value === 'object') return value.text ?? value.content ?? '';
  return '';
}

function antigravityClean(text) {
  return String(text ?? '')
    .replace(/^[\s\S]*?<USER_REQUEST>/, '')
    .replace(/<\/USER_REQUEST>[\s\S]*$/, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .trim();
}

function parseLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj?.dshSyncId) return null;
  const source = String(obj.source ?? '');
  const type = String(obj.type ?? '');
  if (type === 'CHECKPOINT' || type === 'GENERIC' || source === 'SYSTEM') return null;
  const isUser = /USER/i.test(source) || type === 'USER_INPUT';
  const isModel = /MODEL/i.test(source) || type === 'PLANNER_RESPONSE';
  const raw = isUser ? antigravityClean(obj.content) : textOf(obj.content);
  if (!raw) return null;
  const role = isUser ? 'user' : isModel ? 'assistant' : null;
  if (!role) return null;
  return { role, text: safeText(raw), time: obj.created_at ? Date.parse(obj.created_at) || null : null, model: obj.model ?? null };
}

function transcriptPath(dir) {
  return path.join(dir, LOG_REL);
}

/** One row per brain directory that actually has a readable transcript. */
export function listAntigravitySessions() {
  const rows = [];
  for (const root of antigravityRoots()) {
    let entries = [];
    try {
      entries = fs.readdirSync(root.brain, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root.brain, entry.name);
      const file = transcriptPath(dir);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.size) continue;
      const key = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
      const cached = listCache.get(file);
      if (cached && cached.key === key) {
        rows.push(cached.row);
        continue;
      }
      let title = null;
      let users = 0;
      let messages = 0;
      let firstUser = null;
      let lastTime = stat.mtimeMs;
      try {
        const text = fs.readFileSync(file, 'utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          const parsed = parseLine(line);
          if (!parsed) continue;
          messages += 1;
          if (parsed.role === 'user') {
            users += 1;
            if (!firstUser) firstUser = parsed.text;
          }
          if (parsed.time) lastTime = Math.max(lastTime, parsed.time);
        }
      } catch {
        continue;
      }
      if (!messages) continue;
      title = firstUser ? firstUser.split('\n')[0].slice(0, 120) : '未命名会话';
      const row = {
        id: entry.name,
        source: 'antigravity',
        profile: root.profile,
        file,
        title,
        cwd: antigravityCwd(root.config, entry.name),
        updatedAt: lastTime,
        userMessages: users,
        steps: messages,
        revision: key,
        isSubagent: false,
        firstUserText: firstUser ? safeText(firstUser).slice(0, 400) : null,
      };
      if (row) {
        listCache.set(file, { key, row });
        rows.push(row);
      }
    }
  }
  // Some conversations never write a transcript (the IDE profile leaves a zero-byte
  // file, and older ones have no brain directory at all) while the cascade database
  // still holds every turn. List those from the database so they are not invisible.
  const seen = new Set(rows.map((row) => row.id));
  for (const root of antigravityRoots()) {
    for (const row of listAntigravityFromDatabase(root)) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }
  return rows.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

export async function listAntigravitySessionsAsync() {
  return listAntigravitySessions();
}

function resolveDir(idOrFile) {
  const text = String(idOrFile);
  if (text.endsWith('.jsonl')) return path.dirname(path.dirname(path.dirname(text)));
  for (const root of antigravityRoots()) {
    const dir = path.join(root.brain, text);
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

/** Full conversation, including the assistant replies the UI showed. */
export function readAntigravityConversation(idOrFile) {
  const dir = resolveDir(idOrFile);
  // Without a brain directory the cascade database may still hold the turns, which is
  // the case for sessions that never rotated a transcript log.
  if (!dir) {
    const bare = String(idOrFile)
      .replace(/\.(jsonl|db)$/i, '')
      .split(/[\\/]/)
      .pop();
    for (const root of antigravityRoots()) {
      const fallback = readAntigravitySqlite(root.config, bare);
      if (fallback.length) {
        const first = fallback.find((message) => message.role === 'user');
        return {
          id: bare,
          source: 'antigravity',
          title: safeText(first ? first.text.split('\n')[0].slice(0, 120) : '未命名会话'),
          cwd: antigravityCwd(root.config, bare),
          messages: fallback,
          updatedAt: null,
          lastMessageTime: null,
          assistantRepliesPersisted: true,
          sqliteFallback: true,
        };
      }
    }
    return null;
  }
  const file = transcriptPath(dir);
  const id = path.basename(dir);
  const config = path.dirname(path.dirname(dir));
  let messages = [];
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const parsed = parseLine(line);
      if (parsed) messages.push(parsed);
    }
  } catch {
    messages = [];
  }
  // A log that exists but records no agent turn is incomplete: fill the answer side
  // from the cascade database, which keeps the reply in step 15 / field 20.1.
  let sqliteFilled = 0;
  if (!messages.some((message) => message.role === 'assistant')) {
    const fallback = readAntigravitySqlite(config, id);
    if (fallback.length) {
      messages = fallback;
      sqliteFilled = fallback.filter((message) => message.role === 'assistant').length;
    }
  }
  if (!messages.length) return null;
  const firstUser = messages.find((message) => message.role === 'user');
  return {
    id,
    source: 'antigravity',
    title: safeText(firstUser ? firstUser.text.split('\n')[0].slice(0, 120) : '未命名会话'),
    cwd: antigravityCwd(config, id),
    messages,
    updatedAt: (() => {
      try {
        return Math.trunc(fs.statSync(file).mtimeMs);
      } catch {
        return null;
      }
    })(),
    lastMessageTime: messages[messages.length - 1].time,
    assistantRepliesPersisted: true,
    sqliteFallback: sqliteFilled > 0,
  };
}

/* ------------------------------------------------------------------ *
 * SQLite fallback.                                                    *
 *                                                                    *
 * `transcript.jsonl` is the primary source because it is what the     *
 * official client writes, but not every conversation has one (older   *
 * profiles, or a session that never rotated a log). The per-cascade   *
 * `conversations/<id>.db` still holds the turns there:                *
 *   step_type 14 -> field 19 -> inner field 2 : the user prompt       *
 *   step_type 15 -> field 20 -> inner field 1 : the agent reply       *
 * Field 20.1 was identified by PR #2 (star10152) and verified here    *
 * to hold the real answer, not the reasoning in 20.3.                 *
 * ------------------------------------------------------------------ */

function pbFields(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let key = 0;
    let shift = 0;
    while (i < buf.length) {
      const byte = buf[i++];
      key += (byte & 0x7f) * Math.pow(2, shift);
      shift += 7;
      if (!(byte & 0x80)) break;
    }
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      let value = 0;
      let s = 0;
      while (i < buf.length) {
        const byte = buf[i++];
        value += (byte & 0x7f) * Math.pow(2, s);
        s += 7;
        if (!(byte & 0x80)) break;
      }
      out.push({ field, wire, value });
    } else if (wire === 2) {
      let len = 0;
      let s = 0;
      while (i < buf.length) {
        const byte = buf[i++];
        len += (byte & 0x7f) * Math.pow(2, s);
        s += 7;
        if (!(byte & 0x80)) break;
      }
      out.push({ field, wire, bytes: buf.subarray(i, i + len) });
      i += len;
    } else if (wire === 5) i += 4;
    else if (wire === 1) i += 8;
    else break;
  }
  return out;
}

const pbSub = (list, n) => list.find((item) => item.field === n && item.wire === 2)?.bytes;

function pbText(bytes) {
  if (!bytes) return null;
  const text = bytes.toString('utf8');
  // A binary blob that happens to decode must not become a message.
  return /[\x00-\x08\x0e-\x1f]/.test(text) ? null : text;
}

/** Read one cascade database with the PR's field paths. Returns [] on any failure. */
export function readAntigravitySqlite(configDir, id) {
  if (!configDir || !id) return [];
  const file = path.join(configDir, 'conversations', `${id}.db`);
  if (!fs.existsSync(file)) return [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 1500 });
  } catch {
    return [];
  }
  try {
    const steps = db.prepare('select idx, step_type, step_payload from steps order by idx').all();
    const messages = [];
    for (const step of steps) {
      if (!step.step_payload) continue;
      const payload = Buffer.from(step.step_payload);
      const top = pbFields(payload);
      const type = Number(step.step_type);
      if (type === 14) {
        const inner = pbSub(top, 19);
        const text = inner ? pbText(pbSub(pbFields(inner), 2)) : null;
        if (text) messages.push({ role: 'user', text: safeText(text.trim()), time: null });
      } else if (type === 15) {
        const inner = pbSub(top, 20);
        const text = inner ? pbText(pbSub(pbFields(inner), 1)) : null;
        if (text) messages.push({ role: 'assistant', text: safeText(text.trim()), time: null });
      }
    }
    return messages.filter((message) => message.text);
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}


const dbListCache = new Map();

/**
 * Rows for conversations that exist only as a cascade database.
 * Cached by file size + mtime, because opening every database on each scan is the
 * expensive part. Only the cheapest queries are used: step count and the first prompt.
 */
function listAntigravityFromDatabase(root) {
  const dir = path.join(root.config, 'conversations');
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const id = entry.name.slice(0, -'.db'.length);
    const file = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const key = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    const cached = dbListCache.get(file);
    if (cached && cached.key === key) {
      rows.push(cached.row);
      continue;
    }
    let row = null;
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: 1200 });
      const steps = db.prepare('select count(*) c from steps').get();
      const first = db
        .prepare('select step_payload from steps where step_type=14 order by idx limit 1')
        .get();
      const total = Number(steps && steps.c) || 0;
      if (!total) continue;
      let firstUser = null;
      if (first && first.step_payload) {
        const top = pbFields(Buffer.from(first.step_payload));
        const inner = pbSub(top, 19);
        const text = inner ? pbText(pbSub(pbFields(inner), 2)) : null;
        if (text) firstUser = safeText(text.trim());
      }
      row = {
        id,
        source: 'antigravity',
        profile: root.profile,
        file,
        title: firstUser ? firstUser.split('\n')[0].slice(0, 120) : '未命名会话',
        cwd: antigravityCwd(root.config, id),
        updatedAt: Math.trunc(stat.mtimeMs),
        userMessages: null,
        steps: total,
        revision: key,
        isSubagent: false,
        firstUserText: firstUser ? firstUser.slice(0, 400) : null,
        fromDatabase: true,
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
      dbListCache.set(file, { key, row });
      rows.push(row);
    }
  }
  return rows;
}
/**
 * Append DSH-side turns into the Antigravity transcript.
 * Marks every line with `dshSyncId` so a later import ignores what we wrote.
 */
export function appendAntigravityTurns(idOrFile, turns, options = {}) {
  const dir = resolveDir(idOrFile);
  if (!dir) throw new Error('找不到该 Antigravity 会话目录');
  const file = transcriptPath(dir);
  if (!fs.existsSync(file)) throw new Error('该会话没有 transcript.jsonl，无法写回');
  const syncId = options.syncId || `dsh-${Date.now()}`;
  const title = options.title || null;
  const lines = [];
  for (const turn of turns) {
    const isUser = turn.role !== 'assistant';
    lines.push(
      JSON.stringify({
        step_index: 0,
        source: isUser ? 'USER_EXPLICIT' : 'MODEL',
        type: isUser ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        status: null,
        created_at: new Date(turn.time || Date.now()).toISOString(),
        content: isUser ? `<USER_REQUEST>\n${turn.text}\n</USER_REQUEST>` : turn.text,
        dshSyncId: syncId,
        ...(title ? { dshTitle: title } : {}),
      }),
    );
  }
  const payload = `${lines.join('\n')}\n`;
  const before = fs.readFileSync(file);
  const backup = `${file}.dsh-sync-backup-${Date.now()}`;
  fs.writeFileSync(backup, before);
  fs.appendFileSync(file, payload, 'utf8');
  const after = fs.readFileSync(file, 'utf8');
  if (!after.endsWith(payload)) throw new Error('写入校验失败：追加内容未落盘');
  return { file, backup, appended: lines.length, bytes: Buffer.byteLength(payload), syncId };
}

export function clearAntigravityCache() {
  listCache.clear();
}