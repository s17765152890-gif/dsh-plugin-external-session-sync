import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pickSummaryTitle, antigravityCwd} from '../readers-antigravity.js';

test('a short leading summary line becomes the title', () => {
  const text = 'Exporting Head Loss Data\nThe user aims to extract the head loss data (构筑物/管段, 水头损失m).';
  assert.equal(pickSummaryTitle(text), 'Exporting Head Loss Data');
  assert.equal(pickSummaryTitle('报告文字审校：防御性/补充性/夸张表述清单\n\n你就这份报告做审校。'), '报告文字审校：防御性/补充性/夸张表述清单');
});

test('markdown structure is not mistaken for a title', () => {
  // Antigravity sometimes opens a summary with a heading instead of a title line.
  assert.equal(pickSummaryTitle('### 1. Outstanding User Requests\n- Create an Excel file'), null);
  assert.equal(pickSummaryTitle('1. Task Overview\n- user asked for X'), null);
  assert.equal(pickSummaryTitle('- first bullet'), null);
  assert.equal(pickSummaryTitle('*<summary>\n### 1. Task Overview'), null);
});

test('an over-long first line is rejected in favour of the first prompt', () => {
  const long = `${'很长的一句话'.repeat(20)}\nmore`;
  assert.equal(pickSummaryTitle(long), null);
});

test('the workspace is recovered from the file URI in the metadata blob', () => {
  const blob = Buffer.from('\n8file:///d:/Desktop/%E6%B0%B4%E6%8E%A7/%E8%AF%BE%E8%AE%BE\u001a\u0000');
  assert.equal(antigravityCwd(blob), 'd:\\Desktop\\水控\\课设');
  assert.equal(antigravityCwd(Buffer.from('file:///e:/HS%E2%80%94%E2%80%94ocean')), 'e:\\HS——ocean');
  assert.equal(antigravityCwd(Buffer.from('no uri here')), null);
  assert.equal(antigravityCwd(null), null);
});
