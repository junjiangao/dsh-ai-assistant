import { join } from 'node:path';
import { mkdirSync,copyFileSync,chmodSync,constants,writeFileSync } from 'node:fs';
import { safeFileName,inboxDirFor } from './util.js';
/** @param {string} root @param {number} now @param {{name?:string,bytes?:Uint8Array,sourcePath?:string}} input */
export function storeAttachment(root,now,{name,bytes,sourcePath}) {
    const dir = inboxDirFor(root, now);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safe = safeFileName(name ?? 'attachment');
    const stem = safe.includes('.') ? safe.slice(0, safe.lastIndexOf('.')) : safe;
    const extension = safe.includes('.') ? safe.slice(safe.lastIndexOf('.')) : '';
    for (let index = 0; index < 1000; index += 1) {
      const candidate = join(dir, index === 0 ? safe : `${stem}-${index}${extension}`);
      try {
        if (sourcePath !== undefined) {
          copyFileSync(sourcePath, candidate, constants.COPYFILE_EXCL);
          chmodSync(candidate, 0o600);
        } else {
          if (bytes === undefined) throw new TypeError('附件内容缺失');
          writeFileSync(candidate, bytes, { flag: 'wx', mode: 0o600 });
        }
        return candidate;
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error;
      }
    }
    throw new Error(`channel-core: 附件目录 ${dir} 中无法分配唯一文件名`);
}
