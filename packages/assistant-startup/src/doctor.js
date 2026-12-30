import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { connectorLabel, isAlive, readPidLock, readHeartbeat } from '@junjiangao/assistant-runtime/state-files';
import { identityProblems, loadIdentity } from './identity.js';

/** 沿用 RC2 settings-controller 的提供方路径，只问配置状态，不取密钥或调用模型。
 * @param {any} ctx @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Pick<Check,'status'|'detail'>>} */
export async function modelCredential(ctx,env) {
  const unknown = {status:/** @type {const} */('warn'),detail:'无法确认当前模型的凭据状态，未发起网络请求'};
  try {
    const selected = ctx.get?.('agentDefaultModel')?.currentSelection?.();
    if (!selected?.provider) return unknown;
    if (selected.provider === 'deepseek-account') return {status:'warn',detail:'当前使用账号登录，未验证登录状态'};
    const provider = ctx.get('llm')?.listConfigurableProviders?.().find(
      (/** @type {any} */ row) => row.provider === selected.provider);
    if (!provider) return unknown;
    let profile = ctx.get('settings')?.describe({redactSecrets:true}).find(
      (/** @type {any} */ row) => row.ns === provider.settingsNs)?.value;
    for (const key of provider.settingsPath) profile = profile?.[key];
    const ref = profile?.apiKeyEnv;
    if (typeof ref !== 'string' || !ref) return unknown;
    const credentials = ctx.get('credentials');
    const configured = credentials == null ? Boolean(env[ref]?.trim()) : (await credentials.describe(ref)).configured;
    if (typeof configured !== 'boolean') return unknown;
    return configured ? {status:'ok',detail:'当前模型凭据已配置，未验证在线可用性'}
      : {status:'fail',detail:'当前模型的 API 密钥未配置，请在 DSH 模型设置中核对'};
  } catch { return unknown; }
}

/**
 * @typedef {object} Check
 * @property {string} name
 * @property {'ok'|'warn'|'fail'} status
 * @property {string} detail
 */

/**
 * 一页诊断（设计文档 §9.3）。
 *
 * 只读：不取 pid 锁、不启动通道、不写任何状态。因此在助理正在运行时也可以安全地跑。
 * 不读取机器人凭据或调起平台 API；真实连接状态由 DSH IM 管理。
 *
 * @param {object} deps
 * @param {any} deps.ctx
 * @param {{ dshHome: string }} deps.config
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {number} [deps.now]
 * @param {import('@junjiangao/assistant-runtime').DoctorReport[]} [deps.diagnostics] 已收敛的探针报告
 * @param {number} [deps.heartbeatStaleMs] 心跳超过这个年龄记 warn（默认 90s）
 * @returns {Promise<{ checks: Check[], ok: boolean, text: string }>}
 */
export async function runDoctor({ ctx, config, env = process.env, now = Date.now(), diagnostics = [], heartbeatStaleMs = 90000 }) {
  /** @type {Check[]} */
  const checks = [];
  /** @param {string} name @param {'ok'|'warn'|'fail'} status @param {string} detail */
  const add = (name, status, detail) => checks.push({ name, status, detail: redactDetail(detail, env) });

  // 1. 数据根
  if (!existsSync(config.dshHome)) {
    add('数据根', 'fail', `${config.dshHome} 不存在；先跑 deploy/install.sh`);
  } else {
    try {
      accessSync(config.dshHome, constants.W_OK);
      add('数据根', 'ok', config.dshHome);
    } catch {
      add('数据根', 'fail', `${config.dshHome} 不可写`);
    }
  }

  // 2. 身份文件
  const identity = loadIdentity({ dshHome: config.dshHome });
  const missing = identity.files.filter((file) => !file.exists).map((file) => file.label);
  const problems = identityProblems(identity);
  const present = identity.files.filter((file) => file.exists && file.label !== 'AGENTS');
  if (missing.includes('SOUL') && missing.includes('SYSTEM')) {
    add('身份', 'warn', `SOUL/SYSTEM 都不存在（${config.dshHome}/identity/）；助理会以默认人格运行`);
  } else {
    add('身份', problems.length > 0 ? 'warn' : 'ok', problems.length > 0
      ? `${present.map((file) => `${file.label} ${file.bytes}B`).join('、')}；${problems.join('；')}`
      : present.map((file) => `${file.label} ${file.bytes}B`).join('、'));
  }

  add('工作区指令', 'ok', 'AGENTS.md 由 DSH 预设加载；全局文件' + (missing.includes('AGENTS') ? '未设置' : '存在'));

  const credential = await modelCredential(ctx,env);
  add('模型凭据',credential.status,credential.detail);

  // No calls or dummy prompts: the policy belongs to the primary provider;
  // fallback routes are a separate, explicitly configured stream extension.
  try {
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.();
    if (selection?.provider && selection?.model) {
      add('DSH 默认模型', 'ok', `${selection.provider}/${selection.model}（机器人、角色或会话可覆盖，未验证推理）`);
    } else {
      add('DSH 默认模型', 'warn', '未读取到完整的默认模型配置');
    }
    if (selection) {
      const entries = ctx.get?.('loader')?.entries?.();
      const active = entries && [...entries].some(row => {
        if (row.options?.name !== '@deepseek-ai/dsh-llm-retry') return false;
        const fiber = row.fiber;
        if (fiber?.isDisposed === true) return false;
        if (typeof fiber?.isReady === 'boolean') return fiber.isReady;
        return fiber?.state === 2 || fiber?.uid != null;
      });
      const policy = ctx.get?.('llm')?.providerRetryPolicy?.(selection.provider);
      const backups = ctx.get?.('assistantModelFallback')?.providers?.() ?? [];
      const count = backups.filter((/** @type {{provider:string,model:string}} */ route) =>
        selection.provider !== route.provider || selection.model !== route.model).length;
      const unlimited = active && policy?.mode === 'always';
      const retry = !entries ? '未确认重试插件' : !active ? '重试插件未启用' :
        !policy ? '未取得重试策略' : unlimited ? '持续重试直到取消或成功' : '最多重试 ' + policy.maxRetries + ' 次';
      add('模型恢复', unlimited ? 'warn' : 'ok', 'DSH 默认模型：' + retry + '；' +
        (count ? count + ' 条备用路由，同一步仅尝试一轮' : '无额外备用路由'));
    }
  } catch {
    add('模型恢复', 'warn', '无法读取默认提供方的重试策略');
  }

  // 3. 心跳
  const heartbeat = readHeartbeat(join(config.dshHome, 'run', 'heartbeat.json'));
  if (heartbeat === undefined) {
    add('心跳', 'warn', '没有 heartbeat.json（助理可能没在运行，或还没写过一次）');
  } else {
    const ageMs = heartbeat.ts === undefined ? Number.POSITIVE_INFINITY : now - heartbeat.ts;
    const age = Number.isFinite(ageMs) ? `${Math.round(ageMs / 1000)}s 前` : '时间戳不可读';
    add('心跳', ageMs > heartbeatStaleMs ? 'warn' : 'ok', `${age}；在途 ${heartbeat.inFlight ?? 0}，队列 ${heartbeat.queueDepth ?? 0}${heartbeat.lastError === null || heartbeat.lastError === undefined ? '' : `；最近错误：${heartbeat.lastError}`}`);
  }

  // 4. 单实例
  const holder = readPidLock(join(config.dshHome, 'run', 'host.pid'));
  if (holder === undefined) add('单实例', 'ok', '没有 pid 锁；当前没有常驻进程');
  else if (isAlive(holder.pid)) add('单实例', 'ok', `pid ${holder.pid} 存活并持锁`);
  else add('单实例', 'warn', `pid ${holder.pid} 的锁是陈旧的（进程已不存在），下次启动会自动接管`);

  // 只信任当前存活的锁持有者写出的新鲜快照。历史心跳不代表机器人仍在线。
  const im = heartbeat?.adapters?.im;
  const age = now - (heartbeat?.ts ?? NaN);
  const freshLiveHeartbeat = Boolean(holder && heartbeat?.pid === holder.pid && isAlive(holder.pid) &&
      age >= 0 && age <= heartbeatStaleMs);
  if (freshLiveHeartbeat && heartbeat?.runtime && typeof heartbeat.runtime === 'object') {
    const rt = heartbeat.runtime;
    const failedPlugins = Array.isArray(rt.plugins) ? rt.plugins.filter((/** @type {any} */ p) => p?.status === 'failed').length : 0;
    let deployment = '未核实提交状态';
    try {
      const active = JSON.parse(readFileSync(join(config.dshHome,'run','active.json'),'utf8'));
      if (active.generationId && rt.generationId) {
        deployment = active.generationId !== rt.generationId ? '与已提交代不同' :
          active.pendingFirstStartVerification ? '已提交，待首次启动验收' : '与已提交代一致';
      }
    } catch { /* 非受管实例可能没有活动指针。 */ }
    const parts = [
      deployment,
      `启动模式 ${rt.launchMode ?? '未知'}`,
      `代 ${rt.generationId ?? '未验证'}`,
      rt.dshVersion ? `DSH ${rt.dshVersion}` : 'DSH 未知',
      rt.imBundleVersion ? `IM Bundle ${rt.imBundleVersion}` : undefined,
      failedPlugins > 0 ? `${failedPlugins} 个插件失败` : undefined
    ].filter(Boolean);
    const mismatch = rt.launchedGenerationId && rt.generationId !== rt.launchedGenerationId;
    add('运行证据', failedPlugins > 0 || mismatch || deployment === '与已提交代不同' ? 'warn' : 'ok',
      parts.join('；') + (mismatch ? `（期望代 ${rt.launchedGenerationId} 与实际不符）` : ''));
  }
  if (Array.isArray(im) && freshLiveHeartbeat) {
    const labels = im.map(row=>{
      const platform = ['telegram','wecom','discord','lark','qq','feishu'].includes(row?.platform) ? row.platform : '其他';
      return platform+' '+connectorLabel(row?.state);
    });
    add('消息通道',im.some(row=>row?.state!=='online') ? 'warn' : 'ok',
      (labels.join('；') || '没有已启用的机器人')+'（'+Math.floor(age/1000)+' 秒前的连接器状态，未验证收发）');
  } else {
    add('消息通道', 'warn', '无当前进程的有效连接快照，未探测平台连通性；请在 DSH Web 查看');
  }
  add('升级方式', 'ok', '本机维护升级；已配置的 DSH IM 管理员也可确认同基座停机维护，不支持在线热切换');

  for (const check of diagnostics) {
    const status = check.skipped || check.ok ? 'ok' : (check.severity ?? 'error') === 'error' ? 'fail' : 'warn';
    add(check.label, status, (check.skipped ? '跳过：' : '') + check.detail);
  }

  // 6. 调度存储与任务数
  const scheduleFile = join(config.dshHome, 'storages', 'schedule.json');
  const scheduleService = /** @type {any} */ (ctx.get?.('schedule'));
  if (existsSync(scheduleFile)) {
    let detail = `${scheduleFile}（${statSync(scheduleFile).size}B）`;
    if (scheduleService !== undefined) {
      try {
        const tasks = await scheduleService.list({});
        detail = `${(tasks?.items ?? []).length} 个任务；${detail}`;
      } catch (error) {
        detail = `任务数读取失败：${String(error)}`;
      }
    }
    add('调度', 'ok', detail);
  } else {
    add('调度', 'ok', '还没有 schedule.json（没有创建过定时任务）');
  }

  // 7. 预设
  const presets = /** @type {any} */ (ctx.get?.('agentPresets'));
  if (presets === undefined) {
    add('预设', 'warn', '当前组合没有 agentPresets 服务');
  } else {
    try {
      const list = await presets.list();
      const ids = list.map((/** @type {{ id: string }} */ item) => item.id);
      const ptc = list.find((/** @type {{ id: string, broken?: string }} */ item) => item.id === 'ptc');
      if (!ptc) add('预设', 'warn', ids.length ? '缺少受管 PTC 预设 ptc：' + ids.join('、') : '没有任何预设');
      else if (ptc.broken) add('预设', 'warn', 'PTC 预设 ptc 无效：' + ptc.broken);
      else add('预设', 'ok', ids.join('、'));
    } catch (error) {
      add('预设', 'warn', `读取失败：${String(error)}`);
    }
  }

  // 8. 会话目录
  const sessionsDir = join(config.dshHome, 'sessions');
  if (!existsSync(sessionsDir)) {
    add('会话', 'warn', `${sessionsDir} 不存在（还没有会话）`);
  } else {
    const count = readdirSync(sessionsDir).length;
    add('会话', 'ok', `${count} 项；${sessionsDir}`);
  }

  // 10. 身份留痕
  const historyDir = join(config.dshHome, 'identity-history');
  if (!existsSync(historyDir)) {
    add('留痕', 'warn', `${historyDir} 不存在；ExecStartPre 的 identity-snapshot.sh 还没跑过`);
  } else {
    const entries = readdirSync(historyDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    const latest = entries.at(-1);
    if (latest === undefined) {
      add('留痕', 'warn', 'identity-history 为空');
    } else {
      const diffPath = join(historyDir, latest, 'DIFF.txt');
      const diff = existsSync(diffPath) ? readFileSync(diffPath, 'utf8').trim() : '';
      add('留痕', 'ok', `最近快照 ${latest}${diff === '' ? '（与上一版无差异）' : '（与上一版有差异）'}`);
    }
  }

  // 11. 长期记忆（assistant-memory 提供状态；组合里没有它时只报告目录）
  const memoryService = /** @type {any} */ (ctx.get?.('assistantMemory'));
  if (memoryService?.historySearch) {
    const search = ctx.get?.('sessionQuery');
    const status = !search?.searchEvents ? '未装配 DSH 查询服务' : search.config?.openAt === 'never'
      ? 'DSH 已禁用内容索引' : memoryService.historySearch() ? '已注册仅限当前私有会话的 DSH 搜索' : '历史搜索工具未注册';
    add('历史搜索', 'ok', status + '；未读取历史');
  }
  if (memoryService?.status !== undefined) {
    try {
      const status = memoryService.status();
      const parts = status.files.map((/** @type {{ target: string, bytes: number, limit_bytes: number }} */ file) =>
        `${file.target === 'memory' ? 'MEMORY.md' : 'USER.md'} ${file.bytes}/${file.limit_bytes}B`);
      const truncated = status.files.filter((/** @type {{ bytes: number, limit_bytes: number }} */ file) => file.bytes > file.limit_bytes);
      add('记忆', truncated.length > 0 ? 'warn' : 'ok', truncated.length > 0
        ? `${parts.join('、')}；有文件超过上限，注入提示词时会被截断`
        : `${parts.join('、')}；${status.dir}`);
    } catch (error) {
      add('记忆', 'warn', `读取 assistantMemory 状态失败：${String(error)}`);
    }
  } else {
    const memoryDir = join(config.dshHome, 'memory');
    add('记忆', 'warn', existsSync(memoryDir)
      ? `${memoryDir} 存在，但当前组合没有 assistant-memory 服务（记忆不会注入提示词）`
      : `${memoryDir} 不存在；install.sh 会创建，助理首次写入时也会自建`);
  }

  const failed = checks.filter((check) => check.status === 'fail');
  const warned = checks.filter((check) => check.status === 'warn');
  const lines = [
    `助理诊断（DSH_HOME=${config.dshHome}）`,
    ...checks.map((check) => `  ${icon(check.status)} ${check.name}：${check.detail}`),
    '',
    failed.length === 0
      ? `结论：可运行${warned.length === 0 ? '' : `（${warned.length} 项提示，不阻塞）`}`
      : `结论：有 ${failed.length} 项需要处理`
  ];
  return { checks, ok: failed.length === 0, text: `${lines.join('\n')}\n` };
}

/** @param {'ok'|'warn'|'fail'} status @returns {string} */
function icon(status) {
  if (status === 'ok') return '✅';
  if (status === 'warn') return '⚠️';
  return '❌';
}
/** 诊断可被复制到聊天或问题报告，凭据不应进入展示字段。 @param {string} text @param {NodeJS.ProcessEnv} env */
function redactDetail(text, env) {
  let result = text;
  for (const key of ['DEEPSEEK_API_KEY', env.ASSISTANT_MODEL_KEY_ENV]) {
    const value = key === undefined ? undefined : env[key];
    if (value && value !== 'placeholder') {
      result = result.replaceAll(value, '[已隐藏]').replaceAll(encodeURIComponent(value), '[已隐藏]');
    }
  }
  return result
    .replace(/(https?:\/\/)[^\s/@]+@/gu, '$1[已隐藏]@')
    .replace(/(\/bot)\d+:[A-Za-z0-9_-]+/gu, '$1[已隐藏]');
}
