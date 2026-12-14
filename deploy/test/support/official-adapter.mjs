// Optional, offline replay with a released adapter entry. These digests are
// of lib/index.js inside the respective npm 4.0.1 tarballs, not source labels
// or an assertion that an installed Profile chose that version.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const pin='3c8592f5417a5cb74e52832ac656260f3a3b58ee';
export const release='0.3.0-rc.2';
const entryHash={
  lark:'ec9d21794d2f7bc9df8c183b23e73302ad024775c543e5322a2e4530211e7f50',
  qq:'6165ca12e168eb8fc49a046e380ca20b4b1fa8142b87ead7d8d443947e8b5938',
};

export function releasedAdapter(kind,dir) {
  if (dir===undefined) return;
  assert.ok(dir,'Pass --adapter <unpacked npm adapter directory>');
  const manifest=JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
  assert.equal(manifest.name,'@deepseek-ai/cordis-plugin-im-adapter-'+kind);
  assert.equal(manifest.version,'4.0.1');
  assert.equal(manifest.exports['.'].default,'./lib/index.js');
  const code=readFileSync(join(dir,'lib/index.js'));
  assert.equal(createHash('sha256').update(code).digest('hex'),entryHash[kind],'Unexpected adapter entry');
  console.log('DSH',pin,'with npm',manifest.name,manifest.version);
  return code.toString('utf8');
}
