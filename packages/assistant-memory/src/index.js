import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { registerHistorySearch } from './history.js';
import { memoryAudience } from './audience.js';
import { hindsightConfig, installHindsight } from './hindsight.js';
import { resolveMemoryConfig } from './config.js';
import { MEMORY_ORDER, MEMORY_SECTION, renderMemorySection } from './prompt.js';
import { MemoryStore, TARGETS } from './store.js';
import { createMemoryTools } from './tools.js';

/** 稳定插件名。 */
export const name = 'assistant-memory';

/**
 * 两个硬依赖：工具面与提示词面。缺任一个，本插件的产出都无法被模型看见，
 * 与其半启用（注册了工具却进不了提示词），不如停在 pending 让启动告警暴露它。
 */
export const inject = ['tools', 'systemPrompt'];

export const VERSION = '0.1.0';

/**
 * 长期记忆插件（设计文档 §5.2）。
 *
 * 核心能力：
 * 1. `$DSH_HOME/memory/{MEMORY,USER}.md` 的原子读写，单文件字节上限防止撑爆上下文；
 * 2. 以动态 `text` 函数注册一个 prompt section：每次组装提示词都重新读文件，
 *    所以 `memory_update` 之后**同一回合的下一步**就能看到新内容，不需要重启；
 * 3. 注册 `memory_read` / `memory_update` 两个工具，并提供 `assistantMemory` 服务供诊断查询；
 * 4. 显式配置 Hindsight 时启用分域的远程记忆。
 *
 * 空文件不注入任何内容：section 文本为空时提示词组装会把它过滤掉，不留只有标题的噪音。
 *
 * @param {any} ctx Cordis 插件上下文
 * @param {Record<string, unknown>} [rawConfig]
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveMemoryConfig(rawConfig);
  const hindsight = hindsightConfig();
  const store = new MemoryStore(config);
  /** @param {string} sessionId */
  const audience=sessionId=>memoryAudience(ctx,sessionId);
  /** @param {string | undefined} sessionId */
  function storeFor(sessionId) {
    if(!sessionId)return store;
    const { scope, label,unavailable } = audience(sessionId);
    if(unavailable)throw new Error('无法确定当前 DSH 消息会话的记忆作用域');
    if (typeof scope !== 'string') return store;
    const directory = createHash('sha256').update(scope).digest('hex');
    return new MemoryStore({ ...config, dir: join(config.dir, 'agents', directory), label });
  }
  const logger = {
    info: (/** @type {string} */ message) => ctx.logger.info('[assistant-memory] ' + message)
  };

  ctx.provide('assistantMemory', {
    version: VERSION,
    historySearch: registerHistorySearch(ctx, audience),
    /** @param {string} id */
    scopeLabel(id) {
      const { label, shared, unavailable } = memoryAudience(ctx,id,{preview:true});
      const remote = !hindsight ? 'Hindsight 未开启' : unavailable ? 'Hindsight 不可用' : shared || !hindsight.autoRecall
        ? 'Hindsight 仅显式调用' : 'Hindsight 已启用自动召回';
      return '本地 Markdown · ' + label + '；' + remote;
    },
    hindsight: { enabled: !!hindsight, autoRecall: hindsight?.autoRecall ?? false },
    dir: store.dir,
    limitBytes: store.limitBytes,
    files: { memory: store.pathFor('memory'), user: store.pathFor('user') },
    /** @returns {{ dir: string, limit_bytes: number, files: import('./store.js').FileStat[] }} */
    status: () => store.status(),
    /** @param {'memory'|'user'} target @returns {import('./store.js').FileStat & { content: string }} */
    read: (target) => store.readForTool(target)
  });

  ctx.effect(() => ctx.systemPrompt.section({
    name: MEMORY_SECTION,
    order: MEMORY_ORDER,
    // 记忆是人写的散文，任何花括号都应原样保留（与身份 section 同一条理由）。
    interpolate: false,
    text: (/** @type {{session?: {id?: string}}} */ context = {}) => {
      if(context.session?.id && audience(context.session.id).unavailable)return '';
      const scoped = storeFor(context.session?.id);
      return renderMemorySection(TARGETS.map((target) => scoped.readForPrompt(target)));
    }
  }), 'assistant-memory: prompt section');

  for (const tool of createMemoryTools({ store, storeFor, logger })) {
    ctx.effect(() => ctx.tools.register(tool), 'assistant-memory: ' + tool.name);
  }

  if (hindsight) installHindsight(ctx, hindsight);

  const status = store.status();
  logger.info('已就绪：' + status.files
    .map((file) => file.target + ' ' + String(file.bytes) + '/' + String(file.limit_bytes) + ' 字节')
    .join('，'));
}
