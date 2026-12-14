import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 身份 section 在 system prompt 里的位置：SOUL 最前，SYSTEM 最后（对应设计文档 §5 的 order 0 / 10200）。 */
export const SOUL_ORDER = 0;
export const SYSTEM_ORDER = 10200;
export const SOUL_SECTION = 'assistant:identity-soul';
export const SYSTEM_SECTION = 'assistant:identity-system';

/**
 * @typedef {object} IdentityFile
 * @property {'SOUL'|'SYSTEM'|'AGENTS'} label
 * @property {string} path
 * @property {boolean} exists
 * @property {number} bytes
 * @property {number} braceReferences 出现 `{{` 的次数
 */

/**
 * @typedef {object} Identity
 * @property {IdentityFile[]} files
 * @property {{ name: string, order: number, text: string, interpolate: boolean }[]} sections
 * @property {string[]} warnings
 */

/**
 * 读身份文件并装成可注册的 prompt section。
 *
 * 关键取舍（与设计文档 §5.1 的差别，见 `docs/notes/implementation-notes.md`）：
 * `system-prompt` 的 `personaPrefix/Suffix` 会做 `{{var}}` 插值，未知变量**直接抛错**，
 * 而 `!!js` 表达式里没有 `require`、无法在 patch 里读文件。因此本项目改为由本插件在运行期
 * 注册 section，并断言 `interpolate: false`：身份文件是人写的散文，任何花括号都应原样保留。
 * 仍然检出 `{{` 并给出警告，因为那通常意味着作者以为它会插值。
 *
 * @param {{ dshHome: string }} options
 * @returns {Identity}
 */
export function loadIdentity({ dshHome }) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {IdentityFile[]} */
  const files = [];

  /** @param {'SOUL'|'SYSTEM'} label @param {string} path */
  const read = (label, path) => {
    if (!existsSync(path)) {
      warnings.push(`${label} 不存在：${path}（身份层留空，助理仍可运行）`);
      files.push({ label, path, exists: false, bytes: 0, braceReferences: 0 });
      return '';
    }
    const text = readFileSync(path, 'utf8');
    const bytes = statSync(path).size;
    const braceReferences = (text.match(/\{\{/gu) ?? []).length;
    if (braceReferences > 0) {
      warnings.push(`${label} 含 ${braceReferences} 处 {{…}}；身份 section 不做变量插值，这些字符会原样进入提示词`);
    }
    if (bytes > 65536) warnings.push(`${label} 有 ${bytes} 字节，超过 64KiB，可能挤占上下文`);
    if (text.trim() === '') warnings.push(`${label} 是空文件：${path}`);
    files.push({ label, path, exists: true, bytes, braceReferences });
    return text;
  };

  const soul = read('SOUL', join(dshHome, 'identity', 'SOUL.md'));
  const system = read('SYSTEM', join(dshHome, 'identity', 'SYSTEM.md'));
  // DSH agent-instructions owns AGENTS.md lookup, deduplication and refresh.
  // A missing optional global file says nothing about workspace instructions.
  const path = join(dshHome, 'AGENTS.md');
  let agents;
  try {
    agents = statSync(path, { throwIfNoEntry: false });
    if (!agents?.isFile()) warnings.push('全局 AGENTS.md 未设置，工作区指令由 DSH 预设决定');
  } catch {
    warnings.push('无法检查全局 AGENTS.md，工作区指令由 DSH 预设决定');
  }
  files.push({ label: 'AGENTS', path, exists: !!agents?.isFile(), bytes: agents?.size ?? 0, braceReferences: 0 });

  return {
    files,
    warnings,
    sections: [
      { name: SOUL_SECTION, order: SOUL_ORDER, text: soul, interpolate: false },
      { name: SYSTEM_SECTION, order: SYSTEM_ORDER, text: system, interpolate: false }
    ]
  };
}

/**
 * 把身份装进提示词。
 *
 * **时机**是这个函数唯一的难点：本插件只 `inject: ['cmdlineArgs']`，apply 时 DSH 的
 * `systemPrompt` 服务通常还没挂上。早先这里 `ctx.get('systemPrompt')` 拿到 undefined
 * 就直接 return，于是 SOUL/SYSTEM 整层从未进入 system prompt，而日志里一片安静
 * （`assistant-memory` 能注入只是因为它把 systemPrompt 写进了自己的 inject 表）。
 * 现在：服务已在就绪时同步注册（`--once`/测试用），否则用 `ctx.inject` 等它就绪再注册。
 *
 * @param {any} ctx
 * @param {Identity} identity
 * @returns {{ registered: string[] }} 同步注册到的 section 名；走延迟路径时为空数组
 */
export function registerIdentitySections(ctx, identity) {
  /**
   * @param {any} systemPrompt
   * @returns {{ names: string[], disposers: (() => void)[] }}
   */
  const register = (systemPrompt) => {
    /** @type {string[]} */
    const names = [];
    /** @type {(() => void)[]} */
    const disposers = [];
    for (const section of identity.sections) {
      if (section.text.trim() === '') continue;
      const dispose = systemPrompt.section({
        name: section.name, order: section.order, text: section.text, interpolate: section.interpolate
      });
      if (typeof dispose === 'function') disposers.push(/** @type {() => void} */ (dispose));
      names.push(section.name);
    }
    return { names, disposers };
  };

  /** @param {any} owner @param {any} prompt */
  function mount(owner, prompt) {
    const { names, disposers } = register(prompt);
    if (disposers.length) owner.effect?.(() => () => {
      for (const dispose of disposers) dispose();
    }, 'assistant-startup: identity sections');
    return names;
  }

  const ready = ctx.get?.('systemPrompt');
  if (ready !== undefined) return { registered: mount(ctx, ready) };

  // 服务尚未就绪：等 Cordis 把它注入进来再注册。effect 负责在卸载时清掉 section。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (/** @type {any} */ child) => {
      mount(child, child.systemPrompt);
    });
  }
  return { registered: [] };
}

/**
 * 身份文件的 `{{…}}` 检查，供 doctor 复用。
 * @param {Identity} identity
 * @returns {string[]}
 */
export function identityProblems(identity) {
  return identity.files
    .filter((file) => file.braceReferences > 0)
    .map((file) => `${file.label} 有 ${file.braceReferences} 处 {{…}}`);
}
