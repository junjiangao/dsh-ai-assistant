import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonIfExists, writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';

/** 单元已退出且没有本次结果的孤立通知最多保留 10 分钟；仍在运行或已有结果的不丢。 */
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
 * @property {string} unitName
 * @property {string} logPath
 */

/**
 * `$DSH_HOME/run/upgrade-result.json` 共享契约（由 `dsh-assistant upgrade` 写入）。
 * @typedef {object} UpgradeResult
 * @property {'committed'|'rolled_back'|'failed'} status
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
 * @property {string} [dshBin]
 * @property {string} [dshAssistantBin]
 * @property {number} [retryDelayMs]
 * @property {number} [pollIntervalMs]
 * @property {number} [maxPollAttempts]
 */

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
    dshBin = env.DSH_BIN && env.DSH_BIN.trim() !== '' ? env.DSH_BIN.trim() : 'dsh',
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

  /**
   * 阶段一：只读预检（`/upgrade` 或 `/upgrade check`）。
   * @param {{ channel: string }} context
   * @returns {Promise<{ ok: boolean, canRun: boolean, text: string, currentDshVersion?: string, targetBaseline?: string, needsDshUpdate?: boolean }>}
   */
  async function check({ channel }) {
    const [dshVer, dryRun] = await Promise.all([
      detectDshVersion(),
      runner(dshAssistantBin, ['upgrade', '--dry-run', '--home', dshHome], { timeoutMs: 60_000 })
    ]);

    const combined = [dryRun.stdout, dryRun.stderr].filter((part) => part.trim() !== '').join('\n');
    const parsed = parseDryRunOutput(combined);
    const currentDshVersion = dshVer ?? parsed.currentVersion;
    const targetBaseline = parsed.targetBaseline ?? readBaselineFromRepo(dshHome);

    /** @type {boolean | undefined} */
    let needsDshUpdate = parsed.needsDshUpdate;
    if (needsDshUpdate === undefined && currentDshVersion !== undefined && targetBaseline !== undefined) {
      needsDshUpdate = currentDshVersion !== targetBaseline;
    }

    const ok = dryRun.code === 0;
    const lines = ['升级预检（只读）'];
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

    if (ok) {
      lines.push('- 预检结论：通过');
      lines.push('');
      lines.push(channel === 'telegram'
        ? '请点击下方「确认升级」按钮开始维护升级，或点击「取消」。'
        : '确认执行维护升级请发送：/upgrade run');
    } else {
      const reason = extractFailureReason(dryRun);
      lines.push(`- 预检结论：未通过（${reason}）`);
      lines.push('');
      lines.push('请先在终端排查上述预检问题后再升级。');
    }

    return {
      ok,
      canRun: ok,
      text: lines.join('\n'),
      ...(currentDshVersion === undefined ? {} : { currentDshVersion }),
      ...(targetBaseline === undefined ? {} : { targetBaseline }),
      ...(needsDshUpdate === undefined ? {} : { needsDshUpdate })
    };
  }

  /**
   * 阶段二：执行脱离 cgroup 的维护升级（`/upgrade run` 或 Telegram 确认回调）。
   * @param {object} input
   * @param {{ channel: string, account?: string, chatId: string, threadId?: string }} input.chat
   * @param {string} input.requestedBy
   * @param {(text: string) => Promise<void>} input.onStarted
   * @returns {Promise<{ started: boolean, text?: string, unitName?: string, logPath?: string }>}
   */
  async function run({ chat, requestedBy, onStarted }) {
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

    const fromDshVersion = await detectDshVersion();
    const targetBaseline = readBaselineFromRepo(dshHome);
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
      ...(fromDshVersion === undefined ? {} : { fromDshVersion }),
      ...(targetBaseline === undefined ? {} : { targetBaseline }),
      unitName,
      logPath
    };

    // 3. 原子写入升级通知，确保服务重启后能准确回推原聊天。
    writeJsonAtomicSync(noticePath, notice);

    // 4. 在拉起独立升级单元前立即回复聊天，避免服务停止后用户收不到启动回执。
    const startLines = [
      '🚀 已开始维护升级：',
      '1. 检查并按需更新 DSH 版本',
      '2. 执行维护升级与自检',
      '',
      `升级单元：${unitName}`,
      '服务将短暂重启，恢复后会自动向本聊天回报最终结果。期间可用 /upgrade status 查看进度。'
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
      ...['PATH', 'PNPM_HOME', 'DSH_BIN', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'ASSISTANT_CONFIG_DIR']
        .filter((key) => env[key])
        .map((key) => `--setenv=${key}=${env[key]}`),
      `--property=StandardOutput=append:${logPath}`,
      `--property=StandardError=append:${logPath}`,
      '--',
      dshAssistantBin,
      'upgrade',
      '--maintenance',
      '--sync',
      '--home',
      dshHome
    ];
    const launched = await runner('systemd-run', spawnArgs, { timeoutMs: 15_000 });
    if (launched.code !== 0) {
      removeFileQuietly(noticePath);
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
      ...(fromDshVersion === undefined ? {} : { fromDshVersion }),
      ...(targetBaseline === undefined ? {} : { targetBaseline })
    });
    // 预检失败不会重启 daemon；不能只靠下一次 adapter ready 才通知。
    void reportPostRestart(chat.channel);
    return { started: true, unitName, logPath };
  }

  /**
   * 查询当前升级进度或最近一次升级结果（`/upgrade status`）。
   * @returns {Promise<string>}
   */
  async function status() {
    const notice = readNotice();
    const result = readResult();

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
      if (fresh !== undefined) {
        return formatResultReport(fresh, notice.logPath);
      }

      const lines = [
        'ℹ️ 升级任务已结束，但尚未检测到结果记录',
        `- 升级单元：${notice.unitName}（${unitState}）`,
        `- 开始时间：${formatTime(notice.startedAt)}`
      ];
      const tail = readLogTail(notice.logPath);
      if (tail !== undefined) lines.push('', '最近日志：', tail);
      return lines.join('\n');
    }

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
        if (result !== undefined) break;
        unitState = await queryUnitState(notice.unitName);
        if (unitState === 'active' || unitState === 'activating') {
          terminalChecks = 0;
        } else {
          result = readFreshResult(notice); // 查询单元期间可能刚写入最终结果。
          if (result !== undefined) break;
          if (clock.now() - notice.startedAt > UPGRADE_NOTICE_TTL_MS) {
            if (readNotice()?.unitName === notice.unitName) removeFileQuietly(noticePath);
            return false;
          }
          if (++terminalChecks >= maxPollAttempts) break;
        }
        await sleep(pollIntervalMs);
      }
      if (disposed || readNotice()?.unitName !== notice.unitName) return false;
      const text = result !== undefined
        ? formatResultReport(result, notice.logPath, false)
        : `${unitState === 'failed' ? '❌ 后台升级单元失败' : '⚠️ 未收到本次升级结果'}，无法确认是否完成回滚。可用 /upgrade status 查看详情。`;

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
  async function detectDshVersion() {
    const res = await runner(dshBin, ['--version'], { timeoutMs: 10_000 });
    if (res.code !== 0) return undefined;
    const lines = res.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    return lines.at(-1);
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
      (value.status !== 'committed' && value.status !== 'rolled_back' && value.status !== 'failed')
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
      ...(typeof value.logPath === 'string' && value.logPath !== '' ? { logPath: value.logPath } : {})
    };
  }

  /**
   * @param {UpgradeNotice} notice
   * @returns {UpgradeResult | undefined}
   */
  function readFreshResult(notice) {
    const result = readResult();
    if (result === undefined || result.finishedAt < notice.startedAt) return undefined;
    if (result.logPath !== undefined && result.logPath !== notice.logPath) return undefined;
    return result;
  }

  return { check, run, status, reportPostRestart, dispose };
}

/**
 * 解析 `dsh-assistant upgrade --dry-run` 输出里的关键字段。
 * @param {string} output
 * @returns {{ targetBaseline?: string, currentVersion?: string, needsDshUpdate?: boolean, source?: string, presetCheck?: string, serviceState?: string }}
 */
export function parseDryRunOutput(output) {
  /** @type {{ targetBaseline?: string, currentVersion?: string, needsDshUpdate?: boolean, source?: string, presetCheck?: string, serviceState?: string }} */
  const parsed = {};
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const baselineMatch = /项目基线\s+(\S+)/u.exec(line);
    if (baselineMatch?.[1]) parsed.targetBaseline = baselineMatch[1];

    const versionMatch = /当前版本\s+([^\s（(]+)/u.exec(line);
    if (versionMatch?.[1]) parsed.currentVersion = versionMatch[1];
    if (line.includes('当前版本')) {
      if (line.includes('需要安装')) parsed.needsDshUpdate = true;
      else if (line.includes('已匹配')) parsed.needsDshUpdate = false;
    }

    const sourceMatch = /DSH 来源\s+(.+)$/u.exec(line);
    if (sourceMatch?.[1]) parsed.source = sourceMatch[1].trim();

    const presetMatch = /preset 校验\s+(.+)$/u.exec(line);
    if (presetMatch?.[1]) parsed.presetCheck = presetMatch[1].trim();

    const serviceMatch = /服务状态\s+(.+)$/u.exec(line);
    if (serviceMatch?.[1]) parsed.serviceState = serviceMatch[1].trim();
  }
  return parsed;
}

/**
 * 从仓库的 `deploy/gen-preset.mjs` 读取目标基线版本作为兜底。
 * @param {string} dshHome
 * @returns {string | undefined}
 */
export function readBaselineFromRepo(dshHome) {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(dshHome, 'repo', 'deploy', 'gen-preset.mjs'),
    resolve(here, '..', '..', '..', 'deploy', 'gen-preset.mjs')
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const content = readFileSync(filePath, 'utf8');
      const match = /^const BASELINE_VERSION = '([^']+)'/mu.exec(content);
      if (match?.[1]) return match[1];
    } catch {
      /* 忽略不可读候选路径 */
    }
  }
  return undefined;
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
      : '❌ 升级失败';
  const lines = [title];
  if (result.fromDshVersion !== undefined || result.toDshVersion !== undefined) {
    lines.push(`- DSH 版本：${result.fromDshVersion ?? '未知'} → ${result.toDshVersion ?? '未知'}`);
  }
  lines.push(`- 完成时间：${formatTime(result.finishedAt)}`);
  lines.push(`- 摘要：${result.summary}`);
  const logPath = result.logPath ?? fallbackLogPath;
  if (!includeLogTail) {
    if (result.status !== 'committed') lines.push('可用 /upgrade status 查看详情。');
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
