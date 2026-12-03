import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readAntigravitySqlite, antigravityCwdFromBlob} from '../readers-antigravity.js';

/* Minimal protobuf writer so the fixture matches what Antigravity stores. */
function varint(value) {
  const bytes = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function field(fieldNumber, payload) {
  const tag = varint(fieldNumber * 8 + 2);
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return Buffer.concat([tag, varint(body.length), body]);
}

/** step_type 14: outer field 19 -> inner field 2 carries the prompt. */
function typeTag(stepType) {
  // Real payloads open with field 1 (varint) carrying the step type.
  return Buffer.concat([varint(1 * 8), varint(stepType)]);
}

function userPayload(text) {
  return Buffer.concat([typeTag(14), field(19, field(2, text))]);
}

/** step_type 15: outer field 20 -> inner field 1 carries the reply (PR #2's finding). */
function assistantPayload(text) {
  return Buffer.concat([typeTag(15), field(20, field(1, text))]);
}

/** Reasoning lives in inner field 3; it must not be mistaken for an answer. */
function reasoningPayload(text) {
  return Buffer.concat([typeTag(15), field(20, field(3, text))]);
}

function fixture(steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sqlite-'));
  const config = path.join(dir, 'config');
  fs.mkdirSync(path.join(config, 'conversations'), {recursive: true});
  const dbPath = path.join(config, 'conversations', 'abc123.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const insert = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  steps.forEach((step, index) => insert.run(index, step.type, step.payload));
  db.close();
  return {config, id: 'abc123', dbPath};
}

test('the SQLite fallback reads prompts and replies from the PR #2 field paths', () => {
  const {config, id} = fixture([
    {type: 14, payload: userPayload('从数据库读到的提问')},
    {type: 15, payload: assistantPayload('从数据库读到的回答')},
    {type: 15, payload: reasoningPayload('这是思考过程，不该当成回答')},
  ]);
  const messages = readAntigravitySqlite(config, id);
  const users = messages.filter((message) => message.role === 'user');
  const assistants = messages.filter((message) => message.role === 'assistant');
  assert.equal(users.length, 1);
  assert.equal(users[0].text, '从数据库读到的提问');
  assert.equal(assistants.length, 1, 'only field 20.1 counts as a reply, not 20.3');
  assert.equal(assistants[0].text, '从数据库读到的回答');
});

test('an unknown or missing conversation yields no messages instead of throwing', () => {
  const {config} = fixture([{type: 14, payload: userPayload('hi')}]);
  assert.deepEqual(readAntigravitySqlite(config, 'does-not-exist'), []);
  assert.deepEqual(readAntigravitySqlite(null, 'abc123'), []);
  assert.deepEqual(readAntigravitySqlite(config, null), []);
});

test('binary payloads are rejected rather than imported as text', () => {
  const binary = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]);
  const {config, id} = fixture([{type: 15, payload: Buffer.concat([typeTag(15), field(20, field(1, binary))])}]);
  assert.equal(readAntigravitySqlite(config, id).length, 0);
});

test('the workspace is recovered from the file URI in the metadata blob', () => {
  const blob = Buffer.from('\n8file:///d:/Desktop/%E6%B0%B4%E6%8E%A7/%E8%AF%BE%E8%AE%BE\u001a\u0000');
  assert.equal(antigravityCwdFromBlob(blob), 'd:\\Desktop\\水控\\课设');
  assert.equal(antigravityCwdFromBlob(Buffer.from('file:///e:/HS%E2%80%94%E2%80%94ocean')), 'e:\\HS——ocean');
  assert.equal(antigravityCwdFromBlob(Buffer.from('no uri here')), null);
  assert.equal(antigravityCwdFromBlob(null), null);
});
