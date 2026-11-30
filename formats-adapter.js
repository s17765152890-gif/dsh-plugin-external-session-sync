/**
 * Bridge between our plugin's conversation shape and the vendored `formats/` modules
 * (ported from dsh-conversation-sync). This adds WorkBuddy / CodeBuddy, TRAE CLI,
 * OpenCode, Gemini CLI, Kimi Code and generic JSONL as import sources without
 * touching the already-mature Codex / Claude paths.
 *
 * Our conversation shape: { id, title, cwd, messages:[{role,text,time}], ... }
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { scanMachine } from './formats/discovery.js';
import { readJsonlDelta } from './formats/adapters.js';
import { LocalTransport } from './formats/transports.js';
import { listOpenCodeSessions, readOpenCodeMessages } from './formats/opencode.js';
import { shortenTitle } from './formats/discovery.js';

const EXTRA_KINDS = new Set(['workbuddy', 'trae', 'gemini', 'kimi']);
const CACHE_MS = 30_000;
let scanCache = null;
const convCache = new Map();

/** Kinds handled by these adapters (Codex/Claude/Antigravity stay with our own readers). */
export const extraKinds = [...EXTRA_KINDS, 'opencode', 'deepseekExport'];

function isOurKind(kind) {
  return ['codex', 'claude', 'antigravity'].includes(kind);
}

/**
 * Discover additional sources. Returns rows in our shape, tagged source=<kind>.
 * Uses a short TTL cache because a full scan costs ~25s on this machine.
 */
export async function discoverExtra({ source, force = false } = {}) {
  const now = Date.now();
  if (scanCache && !force && now - scanCache.at < CACHE_MS) return filterExtra(scanCache.rows, source);
  const transport = new LocalTransport();
  const result = await scanMachine({ id: 'local' }, { transport });
  const rows = [];
  for (const item of result.sessions) {
    const kind = item.kind;
    if (isOurKind(kind)) continue; // our own, already-mature discovery owns these
    const stat = await transport.stat(item.path).catch(() => null);
    rows.push({
      id: item.id,
      source: kind,
      title: shortenTitle(item.title || item.name || '') || '未命名会话',
      cwd: null,
      path: item.path,
      file: item.path,
      updatedAt: stat ? Math.trunc(stat.mtimeMs) : (item.time || Date.now()),
      revision: stat ? `${stat.size}:${Math.trunc(stat.mtimeMs)}` : String(item.id),
      isSubagent: false,
      machineId: item.machineId || 'local',
      bytes: stat ? stat.size : null,
    });
  }
  // OpenCode sessions live in SQLite and need a separate reader.
  try {
    const home = os.homedir();
    for (const db of [
      path.join(home, '.opencode', 'opencode.db'),
      path.join(home, '.config', 'opencode', 'opencode.db'),
    ]) {
      if (!fs.existsSync(db)) continue;
      for (const s of await listOpenCodeSessions({ file: db })) {
        rows.push({
          id: `opencode:${s.id}`,
          source: 'opencode',
          title: shortenTitle(s.title || '') || '未命名会话',
          cwd: null,
          file: db,
          sessionId: s.id,
          updatedAt: s.timeUpdated || s.timeCreated || Date.now(),
          revision: `${fs.statSync(db).size}:${Math.trunc(fs.statSync(db).mtimeMs)}:${s.id}`,
          isSubagent: false,
          machineId: 'local',
        });
      }
    }
  } catch {
    // An unavailable OpenCode DB must not break the other sources.
  }
  scanCache = { at: now, rows };
  return filterExtra(rows, source);
}

function filterExtra(rows, source) {
  if (!source) return rows;
  if (source === 'all') return rows;
  return rows.filter((row) => row.source === source);
}

export async function clearExtraCache() {
  scanCache = null;
  convCache.clear();
}

/** Read one extra-source conversation into our shape. */
export async function readExtraConversation(descriptor) {
  const key = `${descriptor.source}:${descriptor.id}:${descriptor.revision || ''}`;
  if (convCache.has(key)) return convCache.get(key);
  const transport = new LocalTransport();
  let messages = [];
  if (descriptor.source === 'opencode') {
    const result = await readOpenCodeMessages({
      file: descriptor.file,
      sessionId: descriptor.sessionId,
    });
    messages = (result.messages || result).map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      text: m.text || '',
      time: m.ts || m.time || null,
    }));
  } else {
    const kind = descriptor.source;
    const result = await readJsonlDelta(transport, descriptor.path || descriptor.file, kind, 0);
    messages = (result.records || []).map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      text: m.text || '',
      time: m.ts || null,
      meta: m.meta || null,
    }));
  }
  messages = messages.filter((m) => ['user', 'assistant'].includes(m.role) && m.text.trim());
  if (!messages.length) throw new Error('no importable messages');
  const conversation = {
    id: descriptor.id,
    source: descriptor.source,
    title: descriptor.title || '未命名会话',
    cwd: descriptor.cwd || null,
    messages,
    updatedAt: descriptor.updatedAt || null,
  };
  convCache.set(key, conversation);
  return conversation;
}
