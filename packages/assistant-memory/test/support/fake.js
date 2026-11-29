import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * assistant-memory 需要的最小假宿主（按 DSH 0.2.3-alpha.3 的契约，见 docs/notes/dsh-api-contract.md §16）：
 * - `systemPrompt.section(def)` 返回 disposer，记录注册内容；
 * - `tools.register(tool)` 返回 disposer，记录工具定义；
 * - `effect(factory)` 立即执行并收集 disposer，好让测试能模拟卸载。
 *
 * @param {{ home?: string }} [options]
 */
export function createMemoryHost({ home } = {}) {
  const base = home ?? mkdtempSync(join(tmpdir(), 'assistant-memory-'));
  /** @type {Map<string, any>} */
  const services = new Map();
  /** @type {any[]} */
  const sections = [];
  /** @type {any[]} */
  const tools = [];
  /** @type {string[]} */
  const logs = [];
  /** @type {(() => any)[]} */
  const disposers = [];

  /** @type {any} */
  const systemPrompt = {
    /** @param {any} definition @returns {() => void} */
    section(definition) {
      sections.push(definition);
      return () => {
        const index = sections.indexOf(definition);
        if (index >= 0) sections.splice(index, 1);
      };
    }
  };

  /** @type {any} */
  const toolRegistry = {
    /** @param {any} tool @returns {() => void} */
    register(tool) {
      tools.push(tool);
      return () => {
        const index = tools.indexOf(tool);
        if (index >= 0) tools.splice(index, 1);
      };
    }
  };

  /** @type {any} */
  const ctx = {
    /** @param {string} name */
    get: (name) => services.get(name),
    /** @param {string} name @param {any} value */
    provide(name, value) {
      services.set(name, value);
      return () => services.delete(name);
    },
    /** @param {() => any} factory @param {string} [label] */
    effect(factory) {
      const dispose = factory();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    logger: {
      debug: () => {},
      /** @param {string} message */
      info: (message) => logs.push(message),
      /** @param {string} message */
      warn: (message) => logs.push('warn: ' + message),
      /** @param {string} message */
      error: (message) => logs.push('error: ' + message)
    },
    systemPrompt,
    tools: toolRegistry
  };

  services.set('systemPrompt', systemPrompt);
  services.set('tools', toolRegistry);

  return {
    base,
    ctx,
    services,
    sections,
    tools,
    logs,
    /** 模拟插件卸载：逆序释放（与 cordis 一致）。 */
    disposeAll() {
      for (const dispose of [...disposers].reverse()) dispose();
      disposers.length = 0;
    },
    /**
     * 组装一次 section 文本（等价于提示词组装时调用 text 函数）。
     * @param {string} name
     * @returns {string}
     */
    sectionText(name) {
      const definition = sections.find((section) => section.name === name);
      if (definition === undefined) return '';
      return typeof definition.text === 'function' ? definition.text({ session: undefined }) : String(definition.text ?? '');
    },
    /**
     * 按名字取一个已注册工具。
     * @param {string} name
     * @returns {any}
     */
    tool(name) {
      return tools.find((tool) => tool.name === name);
    }
  };
}
