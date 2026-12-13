import assert from 'node:assert/strict';
import test from 'node:test';
import { resourceReferences } from '../src/resource-reference.js';

test('Telegram and Discord media references can be opened by the same mounted identity after restart',()=>{
  let now=1250;
  const previous=resourceReferences('sample secret','telegram:1',()=>now);
  const label=previous.seal('file_ab123');
  assert.match(label,/^r1\./u);
  assert.ok(!label.includes('file_ab123'));
  const restarted=resourceReferences('sample secret','telegram:1',()=>now);
  assert.equal(restarted.open(label),'file_ab123');
  assert.equal(resourceReferences('sample secret','telegram:2',()=>now).open(label),undefined);
  assert.equal(resourceReferences('rotated secret','telegram:1',()=>now).open(label),undefined);
  now+=8*86_400_000;
  assert.equal(restarted.open(label),undefined);
});
