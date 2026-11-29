import assert from 'node:assert/strict';
import {test} from 'node:test';
import {antigravityCwdFromBlob, safeText} from '../readers-antigravity.js';

test('the workspace is recovered from the file URI in the metadata blob', () => {
  const blob = Buffer.from('\n8file:///d:/Desktop/%E6%B0%B4%E6%8E%A7/%E8%AF%BE%E8%AE%BE\u001a\u0000');
  assert.equal(antigravityCwdFromBlob(blob), 'd:\\Desktop\\水控\\课设');
  assert.equal(antigravityCwdFromBlob(Buffer.from('file:///e:/HS%E2%80%94%E2%80%94ocean')), 'e:\\HS——ocean');
  assert.equal(antigravityCwdFromBlob(Buffer.from('no uri here')), null);
  assert.equal(antigravityCwdFromBlob(null), null);
});

test('safeText drops lone surrogates and control characters', () => {
  assert.equal(safeText('hello\u0000world\u0007'), 'helloworld');
  assert.equal(safeText('a\uD800b'), 'ab');           // lone high surrogate
  assert.equal(safeText('a\uDC00b'), 'ab');           // lone low surrogate
  assert.equal(safeText('valid 😀 emoji'), 'valid 😀 emoji'); // paired surrogate kept
  assert.equal(safeText(undefined), undefined);
});
