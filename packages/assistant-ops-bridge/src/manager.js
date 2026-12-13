import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonIfExists, writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';

/** 单元已退出却没有关联结果，超过 10 分钟的通知不再等待落盘，直接回报。 */
export const UPGRADE_NOTICE_TTL_MS = 10 * 60 * 1000;

/**
 * @typedef {object} CommandResult
 * @property {number | null} code
 * @property {string} stdout
 * @property {string} stderr
 * @property {string} [error]
 */

/**
 * @typedef {(command: string, args: string[], options?: { timeoutMs?: number, env?: NodeJS.ProcessEnv }) => Promise<CommandResult>} CommandRunner
 */

/**
 * `$DSH_HOME/run/upgrade-notice.json` 结构。
 * @typedef {object} UpgradeNotice
 * @property {{ channel: string, account?: string, chatId: string, threadId?: string }} chat
 * @property {string} requestedBy
 * @property {number} startedAt
 * @property {string} [fromDshVersion]
 * @property {string} [targetBaseline]
 * @property {boolean} [recoveryFailureReported]
 * @property {string} unitName
 * @property {string} logPath
 */

/**
 * `$DSH_HOME/run/upgrade-result.json` 共享契约（由 `dsh-assistant upgrade` 写入）。
 * @typedef {object} UpgradeResult
 * @property {'committed'|'rolled_back'|'failed'|'skipped'} status
 * @property {number} finishedAt
 * @property {string} [fromDshVersion]
 * @property {string} [toDshVersion]
 * @property {string} summary
 * @property {string} [logPath]
 */

/**
 * @typedef {object} UpgradeManagerOptions
 * @property {string} dshHome
 * @property {string} runDir
 * @property {{now:()=>number}} clock
 * @property {{ info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void }} logger
 * @property {{record:(kind:string,data:Record<string,unknown>)=>void}} audit
 * @property {(chat: { channel: string, account?: string, chatId: string, threadId?: string }, text: string, options?: { throws?: boolean, owner?:string }) => Promise<{ messageId?: string }>} sendDirect
 * @property {CommandRunner} [runner]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} [dshAssistantBin]
 * @property {number} [retryDelayMs]
 * @property {number} [pollIntervalMs]
 * @property {number} [maxPollAttempts]
 */

/** 预检、确认和通知归属使用同一入口判定。@param {NodeJS.ProcessEnv} [env] */
export function usesSharedGateway(env = process.env) {
  return Boolean(env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET?.trim());
}

/**
 * 默认命令执行器：不抛异常，统一返回退出码与输出。
 * @type {CommandRunner}
 */
export function defaultCommandRunner(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      args,
      {
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: 2 * 1024 * 1024,
        env: options.env ?? process.env
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolvePromise({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const err = /** @type {NodeJS.ErrnoException & { code?: number | string }} */ (error);
        resolvePromise({
          code: typeof err.code === 'number' ? err.code : null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: err.message
        });
      }
    );
  });
}

/**
 * 创建 IM `/upgrade` 命令管理器：负责版本预检、脱离 cgroup 的后台升级启动、状态查询及重启后自动回报。
 * @param {UpgradeManagerOptions} options
 */
export function createUpgradeManager(options) {
  const {
    dshHome,
    runDir,
    clock,
    logger,
    audit,
    sendDirect,
    runner = defaultCommandRunner,
    env = process.env,
    dshAssistantBin = env.DSH_ASSISTANT_BIN && env.DSH_ASSISTANT_BIN.trim() !== '' ? env.DSH_ASSISTANT_BIN.trim() : 'dsh-assistant',
    retryDelayMs = 2000,
    pollIntervalMs = 2000,
    maxPollAttempts = 15
  } = options;

  const noticePath = join(runDir, 'upgrade-notice.json');
  const resultPath = join(runDir, 'upgrade-result.json');
  const transactionDir = join(runDir, 'upgrade-transaction');
  const logsDir = join(dshHome, 'logs');

  /** @type {Set<string>} */
  const reportingUnits = new Set();
  let disposed = false;
  let startingUpgrade = false;

  const confirmTTL = 5 * 60 * 1000;
  /** @type {Map<string,{ id: string, expires: number, split?: boolean, plan?: ConfirmedPlan }>} */
  const pending = new Map();
  /** @param {string} id @param {string} routeKey @param {string} actor */
  function consumePlan(id, routeKey, actor) {
    const key = JSON.stringify([routeKey, actor]);
    const entry = pending.get(key);
    if (entry?.id !== id || entry.expires <= clock.now() || !entry.plan) return undefined;
    pending.delete(key);
    if (entry.split !== usesSharedGateway(env)) return undefined;
    return entry.plan;
  }

  /**
   * 阶段一：只读预检（`/upgrade` 或 `/upgrade check`）。
   * @param {{ channel: string, routeKey: string, actor: string }} context
   */
  async function check({ channel, routeKey, actor }) {
    for (const [key, entry] of pending) if (entry.expires <= clock.now()) pending.delete(key);
    if (pending.size >= 1024) return { ok: false, canRun: false, text: '待确认升级计划过多，请稍后重试。' };
    const key = JSON.stringify([routeKey, actor]);
    /** @type {{ id: string, expires: number, split?: boolean, plan?: ConfirmedPlan }} */
    const entry = { id: randomBytes(12).toString('hex'), expires: clock.now() + confirmTTL };
    pending.set(key, entry);
    // 不传 --sync：旧版 Rust CLI 会在 --sync --dry-run 下切换在用的缓存。
    const split = usesSharedGateway(env);
    const dryRun = await runner(dshAssistantBin, [
      'upgrade', '--dry-run', '--check-target', ...(split ? ['--channel-online'] : []), '--home', dshHome
    ], { timeoutMs: 60_000 });
    const parsed = parseDryRunOutput(dryRun.stdout);
    const { plan } = parsed;
    const currentDshVersion = plan?.currentDsh;
    const targetBaseline = plan?.dshPin;
    const needsDshUpdate = plan === undefined ? undefined : plan.currentDsh !== plan.dshPin;
    // 仅旧版协议读取单独的 ready 标记；新协议必须由同一计划明确放行本模式。
    const allowed = plan?.mode === undefined
      ? !split || /^upgrade: channel-online-ready 1\s*$/mu.test(dryRun.stdout)
      : plan.mode === (split ? 'channel-online' : 'maintenance') && plan.executable === true;
    const ok = dryRun.code === 0 && plan !== undefined && pending.get(key) === entry && allowed;
    const canRun = ok && needsDshUpdate === false;
    if (canRun) {
      entry.plan = plan;
      entry.split = split;
      entry.expires = clock.now() + confirmTTL;
    } else if (pending.get(key) === entry) {
      pending.delete(key);
    }
    const lines = ['升级预检（只读）'];
    if (plan?.target.kind === 'release') lines.push(`- 目标助手：Release ${plan.target.tag}（SHA-256 ${plan.target.sha256.slice(0, 12)}）`);
    else if (plan !== undefined) lines.push(`- 目标助手：${plan.target.kind === 'local' ? '本地源码' : 'Git'} ${plan.target.commit.slice(0, 12)}`);
    if (plan !== undefined) lines.push(`- 当前助手：${plan.activeAssistant?.replace(/^commit:(.{12}).*/u, '$1').replace(/^release:/u, '') ?? '未记录'}`);
    lines.push(`- 当前 DSH 版本：${currentDshVersion ?? '未知'}`);
    lines.push(`- 目标基线版本：${targetBaseline ?? '未知'}`);
    if (needsDshUpdate === true) {
      lines.push(`- DSH 更新：需要更新（${currentDshVersion ?? '未知'} → ${targetBaseline ?? '目标基线'}）`);
    } else if (needsDshUpdate === false) {
      lines.push('- DSH 更新：已匹配目标基线，无需更新 DSH 包（将同步并检查助理服务）');
    } else {
      lines.push('- DSH 更新：未能判定');
    }
    if (parsed.source !== undefined) lines.push(`- DSH 来源：${parsed.source}`);
    if (parsed.presetCheck !== undefined) lines.push(`- preset 校验：${parsed.presetCheck}`);
    if (parsed.serviceState !== undefined) lines.push(`- 服务状态：${parsed.serviceState}`);

    if (canRun) {
      lines.push('- 预检结论：通过');
      lines.push(split
        ? '- 在线升级：已启用的通道入口通过预检，执行时会再次核对。切换期间消息排队，回复可能稍晚。'
        : '- 本次为停机维护，消息通道会短暂重连。');
      lines.push('');
      const mode = split ? '在线升级' : '维护升级';
      lines.push(channel === 'telegram'
        ? `请使用下方按钮确认或取消本次${mode}（5 分钟内有效）。`
        : `确认本次${mode}请在 5 分钟内发送：/upgrade run ${entry.id}`);
      if (channel === 'telegram') lines.push(`也可发送：/upgrade run ${entry.id}`);
    } else if (ok || (split && needsDshUpdate === true)) {
      lines.push('- 预检结论：需要更新 DSH 基座，只能在本机终端维护。');
      lines.push('请在终端执行：dsh-assistant upgrade --maintenance --sync');
    } else {
      const reason = plan?.reason ? refusalMessages.get(plan.reason)
        : dryRun.code === 0 || /未知参数.*--check-target/u.test(dryRun.stdout + dryRun.stderr)
        ? (split ? '未核实共享入口和业务进程就绪，请检查入口配置与 CLI 版本'
          : '当前 CLI 或本地脚本不支持只读目标预检，请先更新 dsh-assistant CLI 与部署脚本')
        : extractFailureReason(dryRun);
      lines.push(`- ${split ? '在线升级预检未通过' : '预检结论：未通过'}（${reason}）`);
      lines.push('');
      lines.push(split ? '本次不会改走停机维护。' : '请先在终端排查上述预检问题后再升级。');
    }

    return {
      ok,
      canRun,
      text: lines.join('\n'),
      ...(canRun ? { confirmation: entry.id } : {}),
      ...(currentDshVersion === undefined ? {} : { currentDshVersion }),
      ...(targetBaseline === undefined ? {} : { targetBaseline }),
      ...(needsDshUpdate === undefined ? {} : { needsDshUpdate })
    };
  }

  /**
   * 阶段二：按已确认的模式脱离 cgroup 执行升级（`/upgrade run` 或 Telegram 确认回调）。
   * @param {object} input
   * @param {{ channel: string, account?: string, chatId: string, threadId?: string }} input.chat
   * @param {string} input.requestedBy
   * @param {string} input.routeKey
   * @param {string} input.confirmation
   * @param {(text: string) => Promise<void>} input.onStarted
   * @returns {Promise<{ started: boolean, text?: string, unitName?: string, logPath?: string }>}
   */
  async function run({ chat, requestedBy, routeKey, confirmation, onStarted }) {
    if (startingUpgrade) return { started: false, text: '已有升级任务正在启动。发送 /upgrade status 查看进度。' };
    const plan = consumePlan(confirmation, routeKey, requestedBy);
    if (!plan) return { started: false, text: '升级确认已失效或缺少计划。请先发送 /upgrade check 获取新确认，再按提示执行。' };
    startingUpgrade = true;
    try {
      return await startChecked(plan, chat, requestedBy, onStarted);
    } finally {
      startingUpgrade = false;
    }
  }

  /**
   * @param {ConfirmedPlan} plan
   * @param {Parameters<typeof run>[0]['chat']} chat
   * @param {string} requestedBy
   * @param {Parameters<typeof run>[0]['onStarted']} onStarted
   * @returns {ReturnType<typeof run>}
   */
  async function startChecked(plan, chat, requestedBy, onStarted) {
    const split = usesSharedGateway(env);
    // 1. 重入保护：检查活跃升级单元、事务目录与未结束的升级通知。
    const active = await detectActiveUpgrade();
    if (active !== undefined) {
      return {
        started: false,
        text: `已有升级任务正在运行（${active}），请勿重复触发。发送 /upgrade status 查看进度。`
      };
    }

    // 2. 检查 systemd-run 是否可用：必须脱离 dsh-assistant.service 的 cgroup，否则停服务会杀掉升级器。
    const systemdRunCheck = await runner('systemd-run', ['--version'], { timeoutMs: 10_000 });
    if (systemdRunCheck.code !== 0) {
      return {
        started: false,
        text: '当前环境缺少可用的 systemd-run，无法在聊天中安全执行重启升级。请在终端运行：dsh-assistant upgrade --maintenance'
      };
    }

    const fromDshVersion = plan.currentDsh;
    const targetBaseline = plan.dshPin;
    const startedAt = clock.now();
    const stamp = formatStamp(startedAt) + '-' + randomBytes(2).toString('hex');
    const unitName = `dsh-assistant-upgrade-${stamp}`;
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const logPath = join(logsDir, `upgrade-${stamp}.log`);

    /** @type {UpgradeNotice} */
    const notice = {
      chat: {
        channel: chat.channel,
        ...(chat.account ? { account: chat.account } : {}),
        chatId: chat.chatId,
        ...(chat.threadId === undefined ? {} : { threadId: chat.threadId })
      },
      requestedBy,
      startedAt,
      fromDshVersion,
      targetBaseline,
      unitName,
      logPath
    };

    // 3. 原子写入升级通知，确保服务重启后能准确回推原聊天。
    writeJsonAtomicSync(noticePath, notice);

    // 4. 在拉起独立升级单元前立即回复聊天，避免服务停止后用户收不到启动回执。
    const startLines = [
      split ? '🚀 已开始在线升级：' : '🚀 已开始维护升级：',
      '复核 DSH 版本（聊天升级不更改基座）。',
      split ? '共享入口在交接期间继续收件，回复可能稍晚。未满足交接条件时不会改走停机维护。'
        : '这是停机维护，升级时聊天通道会短暂断开。',
      `升级单元：${unitName}`,
      '结果将回报到本聊天；在线时可用 /upgrade status 查询。'
    ];
    await onStarted(startLines.join('\n'));

    // 5. 通过 systemd-run --user --unit=<unitName> --collect 在独立 transient unit 中运行升级。
    const spawnArgs = [
      '--user',
      `--unit=${unitName}`,
      '--collect',
      `--setenv=DSH_ASSISTANT_UPGRADE_LOG=${logPath}`,
      `--setenv=DSH_HOME=${dshHome}`,
      // 独立单元由 user manager 启动，不继承助手单元的环境。只带工具链/实例路径；
      // 不复制整个环境（聊天 token、模型 key 等不属于升级器）。
      ...['PATH', 'PNPM_HOME', 'DSH_BIN', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'ASSISTANT_CONFIG_DIR', 'DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET', 'DSH_IM_DEVICE_MODE']
        .filter((key) => env[key])
        .map((key) => `--setenv=${key}=${env[key]}`),
      `--property=StandardOutput=append:${logPath}`,
      `--property=StandardError=append:${logPath}`,
      '--',
      dshAssistantBin,
      'upgrade',
      '--maintenance',
      '--sync',
      '--no-upgrade-dsh',
      ...(split ? ['--channel-online'] : []),
      '--expect-target',
      JSON.stringify(plan),
      '--home',
      dshHome
    ];
    const launched = await runner('systemd-run', spawnArgs, { timeoutMs: 15_000 });
    if (launched.code !== 0) {
      if (readNotice()?.unitName === unitName) removeFileQuietly(noticePath);
      const reason = extractFailureReason(launched);
      audit.record('command-upgrade-spawn-failed', {
        channel: chat.channel,
        chatId: chat.chatId,
        userId: requestedBy,
        unitName,
        error: reason
      });
      return {
        started: false,
        text: `❌ 无法启动后台升级单元（${reason}）。请改在终端执行：dsh-assistant upgrade --maintenance`
      };
    }

    audit.record('command-upgrade-started', {
      channel: chat.channel,
      chatId: chat.chatId,
      userId: requestedBy,
      unitName,
      logPath,
      ...(fromDshVersion === undefined ? {} : { fromDshVersion })
    });
    // 预检失败不会重启 daemon；不能只靠下一次 adapter ready 才通知。
    if (!split) void reportPostRestart(chat.channel);
    return { started: true, unitName, logPath };
  }

  /**
   * 查询当前升级进度或最近一次升级结果（`/upgrade status`）。
   * @returns {Promise<string>}
   */
  async function status() {
    const notice = readNotice();

    if (notice !== undefined) {
      const unitState = await queryUnitState(notice.unitName);
      if (unitState === 'active' || unitState === 'activating') {
        const lines = [
          '⏳ 升级正在进行中',
          `- 升级单元：${notice.unitName}（${unitState}）`,
          `- 发起人：${notice.requestedBy}`,
          `- 开始时间：${formatTime(notice.startedAt)}`
        ];
        if (notice.fromDshVersion !== undefined || notice.targetBaseline !== undefined) {
          lines.push(`- 版本：${notice.fromDshVersion ?? '未知'} → ${notice.targetBaseline ?? '目标基线'}`);
        }
        const tail = readLogTail(notice.logPath);
        if (tail !== undefined) lines.push('', '最近日志：', tail);
        return lines.join('\n');
      }

      const fresh = readFreshResult(notice);
      const waitingForRecovery = existsSync(transactionDir) && (fresh === undefined || fresh.status === 'failed');
      if (fresh !== undefined && !waitingForRecovery) {
        return formatResultReport(fresh, notice.logPath);
      }

      const lines = [
        waitingForRecovery ? '⚠️ 升级尚未恢复；请在本机运行 dsh-assistant upgrade --recover'
          : 'ℹ️ 暂未收到本次升级的结果',
        ...(fresh === undefined ? [] : [formatResultReport(fresh, notice.logPath)]),
        `- 升级单元：${notice.unitName}（${unitState}）`,
        `- 开始时间：${formatTime(notice.startedAt)}`
      ];
      const tail = readLogTail(notice.logPath);
      if (tail !== undefined) lines.push('', '最近日志：', tail);
      return lines.join('\n');
    }

    const result = readResult();
    if (result !== undefined) {
      return formatResultReport(result);
    }

    return '当前没有进行中的升级，也没有历史升级记录。发送 /upgrade 可检查版本与升级预检。';
  }

  /**
   * 启动后自动回报：在对应通道适配器注册后检查 `upgrade-notice.json` 与 `upgrade-result.json`。
   * 任何异常都只记日志，绝不阻断服务启动。
   * @param {string} channel
   * @returns {Promise<boolean>} 是否成功发送了升级结果通知
   */
  async function reportPostRestart(channel) {
    const notice = readNotice();
    if (notice === undefined || notice.chat.channel !== channel) return false;

    if (reportingUnits.has(notice.unitName)) return false;
    reportingUnits.add(notice.unitName);

    try {
      let result;
      let terminalChecks = 0;
      let unitState;
      // 既覆盖发起升级后仍存活的进程，也覆盖切换/回滚后重新上线的进程。
      // 单元在运行就继续等；只有“单元已退出却无结果”才有短暂的收尾等待。
      while (!disposed && readNotice()?.unitName === notice.unitName) {
        result = readFreshResult(notice);
        if (existsSync(transactionDir) && (result === undefined || result.status === 'failed')) {
          // 回滚失败也要通知，但保留本次请求供 --recover 的最终结果接着回推。
          const current = readNotice();
          if (result?.status === 'failed' && current?.unitName === notice.unitName && !current.recoveryFailureReported) {
            const text = formatResultReport(result, notice.logPath, false)
              + '\n恢复尚未完成。请在本机运行 dsh-assistant upgrade --recover。';
            if (!await deliverWithRetry(notice.chat, text, notice.requestedBy)) return false;
            const latest = readNotice();
            if (latest?.unitName !== notice.unitName) return false;
            writeJsonAtomicSync(noticePath, { ...latest, recoveryFailureReported: true });
          }
          terminalChecks = 0;
          await sleep(pollIntervalMs);
          continue;
        }
        if (result !== undefined) break;
        unitState = await queryUnitState(notice.unitName);
        if (unitState === 'active' || unitState === 'activating') {
          terminalChecks = 0;
        } else {
          result = readFreshResult(notice); // 查询单元期间可能刚写入最终结果。
          if (existsSync(transactionDir)) continue;
          if (result !== undefined) break; // 查询时升级器可能刚建立事务。
          if (clock.now() - notice.startedAt > UPGRADE_NOTICE_TTL_MS) break;
          if (++terminalChecks >= maxPollAttempts) break;
        }
        await sleep(pollIntervalMs);
      }
      if (disposed || readNotice()?.unitName !== notice.unitName) return false;
      const text = result !== undefined
        ? formatResultReport(result, notice.logPath, false)
        : `${unitState === 'failed' ? '❌ 后台升级单元失败，未写入结果' : '⚠️ 未收到本次升级结果'}，无法确认版本是否变更。\n- 开始时间：${formatTime(notice.startedAt)}`;

      const delivered = await deliverWithRetry(notice.chat, text, notice.requestedBy);
      if (!delivered) return false;

      if (readNotice()?.unitName === notice.unitName) removeFileQuietly(noticePath);
      audit.record('upgrade-notified', {
        channel: notice.chat.channel,
        chatId: notice.chat.chatId,
        unitName: notice.unitName,
        status: result?.status ?? 'unknown'
      });
      return true;
    } catch (error) {
      logger.warn(`assistant-ops-bridge: 启动后升级回报异常：${messageOf(error)}`);
      return false;
    } finally {
      reportingUnits.delete(notice.unitName);
    }
  }

  /** @returns {void} */
  function dispose() {
    disposed = true;
    pending.clear();
  }

  /**
   * @param {{ channel: string, account?: string, chatId: string, threadId?: string }} chat
   * @param {string} text
   * @param {string} owner
   * @returns {Promise<boolean>}
   */
  async function deliverWithRetry(chat, text, owner) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (disposed) return false;
      try {
        await sendDirect(chat, text, { throws: true, owner });
        return true;
      } catch (error) {
        logger.warn(`assistant-ops-bridge: 升级结果回推失败（第 ${attempt + 1} 次）：${messageOf(error)}`);
        if (attempt === 0 && !disposed) await sleep(retryDelayMs);
      }
    }
    return false;
  }

  /** @returns {Promise<string | undefined>} */
  async function detectActiveUpgrade() {
    const listed = await runner(
      'systemctl',
      ['--user', 'list-units', '--type=service', '--state=active,activating', '--no-legend', '--no-pager', 'dsh-assistant-upgrade-*'],
      { timeoutMs: 10_000 }
    );
    if (listed.code === 0) {
      const unitLine = listed.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.includes('dsh-assistant-upgrade-'));
      if (unitLine !== undefined) {
        return unitLine.split(/\s+/u)[0] ?? 'dsh-assistant-upgrade';
      }
    }

    if (existsSync(transactionDir)) {
      return 'upgrade-transaction';
    }

    const existing = readNotice();
    if (existing !== undefined) {
      if (reportingUnits.has(existing.unitName)) return existing.unitName;
      const unitState = await queryUnitState(existing.unitName);
      if (unitState === 'active' || unitState === 'activating') {
        return existing.unitName;
      }
    }

    return undefined;
  }

  /**
   * @param {string} unitName
   * @returns {Promise<'active'|'activating'|'inactive'|'failed'|'unknown'>}
   */
  async function queryUnitState(unitName) {
    const res = await runner('systemctl', ['--user', 'is-active', unitName], { timeoutMs: 10_000 });
    const raw = (res.stdout.trim() || res.stderr.trim()).split(/\r?\n/u)[0]?.trim() ?? '';
    if (raw === 'active' || raw === 'activating' || raw === 'inactive' || raw === 'failed') return raw;
    if (res.code === 0) return 'active';
    return 'unknown';
  }

  /** @returns {UpgradeNotice | undefined} */
  function readNotice() {
    const raw = readJsonIfExists(noticePath);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const value = /** @type {Record<string, unknown>} */ (raw);
    const chat = /** @type {Record<string, unknown> | undefined} */ (
      typeof value.chat === 'object' && value.chat !== null && !Array.isArray(value.chat) ? value.chat : undefined
    );
    if (
      chat === undefined
      || typeof chat.channel !== 'string' || chat.channel === ''
      || typeof chat.chatId !== 'string' || chat.chatId === ''
      || typeof value.requestedBy !== 'string'
      || typeof value.startedAt !== 'number'
      || typeof value.unitName !== 'string' || value.unitName === ''
      || typeof value.logPath !== 'string' || value.logPath === ''
    ) {
      return undefined;
    }
    return {
      chat: {
        channel: chat.channel,
        ...(typeof chat.account === 'string' && chat.account ? { account: chat.account } : {}),
        chatId: chat.chatId,
        ...(typeof chat.threadId === 'string' && chat.threadId !== '' ? { threadId: chat.threadId } : {})
      },
      requestedBy: value.requestedBy,
      startedAt: value.startedAt,
      ...(typeof value.fromDshVersion === 'string' ? { fromDshVersion: value.fromDshVersion } : {}),
      ...(typeof value.targetBaseline === 'string' ? { targetBaseline: value.targetBaseline } : {}),
      ...(value.recoveryFailureReported === true ? { recoveryFailureReported: true } : {}),
      unitName: value.unitName,
      logPath: value.logPath
    };
  }

  /** @returns {UpgradeResult | undefined} */
  function readResult() {
    const raw = readJsonIfExists(resultPath);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const value = /** @type {Record<string, unknown>} */ (raw);
    if (
      (value.status !== 'committed' && value.status !== 'rolled_back' && value.status !== 'failed' && value.status !== 'skipped')
      || typeof value.summary !== 'string'
    ) {
      return undefined;
    }
    const finishedAt = typeof value.finishedAt === 'number'
      ? value.finishedAt
      : (typeof value.finishedAt === 'string' ? Date.parse(value.finishedAt) : Number.NaN);
    if (!Number.isFinite(finishedAt)) return undefined;
    return {
      status: value.status,
      finishedAt,
      summary: value.summary,
      ...(typeof value.fromDshVersion === 'string' && value.fromDshVersion !== '' ? { fromDshVersion: value.fromDshVersion } : {}),
      ...(typeof value.toDshVersion === 'string' && value.toDshVersion !== '' ? { toDshVersion: value.toDshVersion } : {}),
      ...(typeof value.logPath === 'string' ? { logPath: value.logPath } : {})
    };
  }

  /**
   * @param {UpgradeNotice} notice
   * @returns {UpgradeResult | undefined}
   */
  function readFreshResult(notice) {
    const result = readResult();
    if (result === undefined) return undefined;
    // 明确记录路径的 worker 用原请求标识匹配；掉电后的系统时间可能倒退。
    if (result.logPath !== undefined) return result.logPath === notice.logPath ? result : undefined;
    return result.finishedAt >= notice.startedAt ? result : undefined;
  }

  return { check, run, status, reportPostRestart, dispose, consumePlan };
}

/** @typedef {{schema:1,target:{kind:'git'|'local',commit:string}|{kind:'release',tag:string,sha256:string},dshPin:string,currentDsh:string,activeAssistant:string|null,mode?:'maintenance'|'channel-online',executable?:boolean,reason?:string|null,source?:'npm'|'pnpm',unitRunning?:boolean}} ConfirmedPlan */

const refusalMessages = new Map([
  ['unmanaged_checkout', '非受管安装，请在本机维护'],
  ['dsh_pin_mismatch', 'DSH 基线不匹配，请在本机维护'],
  ['gateway_device_required', '共享入口未启用设备配对，请在本机检查独立入口版本和配置'],
  ['gateway_unavailable', '无法核实共享入口，请检查网关状态'],
  ['worker_inactive', '业务进程尚未激活，请检查 worker 状态'],
  ['accounts_not_ready', '存在未就绪的消息通道或账号，请检查入口状态'],
  ['handover_pending', '上次交接尚未完成，请先检查升级恢复状态']
]);

/** @param {string} json @returns {ConfirmedPlan | undefined} */
function parseConfirmedPlan(json) {
  try {
    const plan = JSON.parse(json);
    const target = plan?.target;
    if (plan?.schema !== 1 || typeof plan.dshPin !== 'string' || !plan.dshPin ||
        typeof plan.currentDsh !== 'string' || !plan.currentDsh ||
        !(plan.activeAssistant === null || typeof plan.activeAssistant === 'string')) return undefined;
    if ('mode' in plan || 'executable' in plan || 'reason' in plan) {
      if (!['maintenance','channel-online'].includes(plan.mode) || typeof plan.executable !== 'boolean' ||
          (plan.executable ? plan.reason !== null : !refusalMessages.has(plan.reason)) ||
          !['npm','pnpm'].includes(plan.source) || typeof plan.unitRunning !== 'boolean' ||
          (plan.mode === 'channel-online' && plan.executable && target?.kind === 'local')) return undefined;
    }
    if (target?.kind === 'release') {
      if (typeof target.tag !== 'string' || !target.tag || typeof target.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(target.sha256)) return undefined;
    } else if (target?.kind === 'git' || target?.kind === 'local') {
      if (typeof target.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(target.commit)) return undefined;
    } else return undefined;
    return plan;
  } catch { return undefined; }
}

/**
 * 解析 `dsh-assistant upgrade --dry-run` 输出里的关键字段。
 * @param {string} output
 * @returns {{ plan?: ConfirmedPlan, source?: string, presetCheck?: string, serviceState?: string }}
 */
export function parseDryRunOutput(output) {
  /** @type {{ plan?: ConfirmedPlan, source?: string, presetCheck?: string, serviceState?: string }} */
  const parsed = {};
  let seen = false;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const planMatch = /^upgrade: target-plan (.+)$/u.exec(line);
    if (planMatch?.[1]) {
      if (seen) return {};
      seen = true;
      const plan = parseConfirmedPlan(planMatch[1]);
      if (plan) parsed.plan = plan;
    }

    const sourceMatch = /DSH 来源\s+(.+)$/u.exec(line);
    if (sourceMatch?.[1]) parsed.source = sourceMatch[1].trim();

    const presetMatch = /preset 校验\s+(.+)$/u.exec(line);
    if (presetMatch?.[1]) parsed.presetCheck = presetMatch[1].trim();

    const serviceMatch = /服务状态\s+(.+)$/u.exec(line);
    if (serviceMatch?.[1]) parsed.serviceState = serviceMatch[1].trim();
  }
  if (parsed.plan?.mode !== undefined) {
    return { plan: parsed.plan, source: parsed.plan.source, serviceState: parsed.plan.unitRunning ? '运行中' : '已停止' };
  }
  return parsed;
}

/**
 * @param {UpgradeResult} result
 * @param {string} [fallbackLogPath]
 * @param {boolean} [includeLogTail] 自动通知不附加主机日志路径及原文。
 * @returns {string}
 */
function formatResultReport(result, fallbackLogPath, includeLogTail = true) {
  const title = result.status === 'committed'
    ? '✅ 升级完成'
    : result.status === 'rolled_back'
      ? '⚠️ 升级失败，已自动回滚'
      : result.status === 'skipped'
        ? 'ℹ️ 已跳过升级，版本未变'
        : '❌ 升级失败';
  const lines = [title];
  if (result.fromDshVersion !== undefined || result.toDshVersion !== undefined) {
    lines.push(`- DSH 版本：${result.fromDshVersion ?? '未知'} → ${result.toDshVersion ?? '未知'}`);
  }
  lines.push(`- 完成时间：${formatTime(result.finishedAt)}`);
  lines.push(`- 摘要：${result.summary}`);
  const logPath = result.logPath ?? fallbackLogPath;
  if (!includeLogTail) {
    if (result.status !== 'committed' && result.status !== 'skipped') lines.push('可用 /upgrade status 查看详情。');
  } else if (logPath !== undefined) {
    lines.push(`- 日志：${logPath}`);
    if (result.status !== 'committed') {
      const tail = readLogTail(logPath);
      if (tail !== undefined) lines.push('', '最近日志：', tail);
    }
  }
  return lines.join('\n');
}

/**
 * @param {string} logPath
 * @param {number} [maxLines]
 * @returns {string | undefined}
 */
function readLogTail(logPath, maxLines = 12) {
  if (!existsSync(logPath)) return undefined;
  try {
    const content = readFileSync(logPath, 'utf8').trim();
    if (content === '') return undefined;
    const lines = content.split(/\r?\n/u).slice(-maxLines);
    const joined = lines.join('\n');
    return joined.length > 1500 ? '…\n' + joined.slice(-1500) : joined;
  } catch {
    return undefined;
  }
}

/**
 * @param {CommandResult} res
 * @returns {string}
 */
function extractFailureReason(res) {
  const lines = [res.stderr, res.stdout, res.error ?? '']
    .join('\n')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = lines.slice(-3).join('；');
  if (tail !== '') return tail.length > 300 ? tail.slice(-300) : tail;
  return `退出码 ${String(res.code ?? '未知')}`;
}

/** @param {number} ts @returns {string} */
function formatStamp(ts) {
  const d = new Date(ts);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

/** @param {number} ts @returns {string} */
function formatTime(ts) {
  return new Date(ts).toISOString();
}

/** @param {string} filePath */
function removeFileQuietly(filePath) {
  try {
    unlinkSync(filePath);
  } catch {
    /* 已删除或不存在时忽略 */
  }
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref();
  });
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
