import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const bytes = (tag, data) => Buffer.concat([Buffer.from([tag % 16 * 8 + 2 + (tag >= 16 ? 128 : 0), ...(tag >= 16 ? [tag >> 4] : []), data.length]), data]);

test('discover and preview Antigravity from synthetic SQLite stores', async (t) => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return t.skip('node:sqlite unavailable'); }
  const root = await mkdtemp(join(tmpdir(), 'antigravity-test-'));
  const previous = process.env.ANTIGRAVITY_HOME;
  process.env.ANTIGRAVITY_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'conversations'));
  const { fileUriToPath, listAntigravitySessionsAsync, readAntigravityConversation } = await import('../readers.js');
  assert.deepEqual(await listAntigravitySessionsAsync(), []);
  const index = new DatabaseSync(join(root, 'conversation_summaries.db'));
  index.exec('CREATE TABLE conversation_summaries(conversation_id, title, step_count, last_modified_time, workspace_uris, project_id)');
  const addSummary = index.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)');
  addSummary.run('fixture', 'Synthetic chat', 3, '2026-01-02T03:04:05.123456Z', '["file:///C:/demo"]', 'project');
  addSummary.run('../invalid', 'Invalid ID', 0, '', '[]', 'outside-of-project');
  index.close();
  const db = new DatabaseSync(join(root, 'conversations', 'fixture.db'));
  db.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, step_payload BLOB)');
  const add = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
  add.run(2, 15, bytes(20, bytes(1, Buffer.from('Part one'))));
  add.run(1, 14, bytes(19, bytes(2, Buffer.from('Question'))));
  add.run(3, 15, bytes(20, bytes(1, Buffer.from('Part two'))));
  db.close();
  assert.deepEqual((await listAntigravitySessionsAsync()).map(row => row.id), ['fixture']);
  assert.equal(fileUriToPath('https://example.test/workspace'), null);
  await assert.rejects(readAntigravityConversation('../invalid'), /Invalid Antigravity conversation ID/);
  const result = await readAntigravityConversation('fixture');
  assert.equal(result.cwd, 'C:\\demo');
  assert.deepEqual(result.messages.map(({ role, text }) => [role, text]), [['user', 'Question'], ['assistant', 'Part one\n\nPart two']]);
  const { SyncEngine } = await import('../engine.js');
  const engine = new SyncEngine({ workspaceRegistry: { list: () => [] } }, root);
  assert.equal((await engine.status({ source: 'antigravity' })).counts.antigravity, 1);
  assert.equal((await engine.conversation('antigravity', 'fixture', 1)).messages[0].role, 'assistant');
});
