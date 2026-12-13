import { resolveStartupConfig } from './config.js';
import { helpText } from './argv.js';
import { runDoctor } from './doctor.js';
import { identityProblems, loadIdentity, registerIdentitySections } from './identity.js';
import { runOnce } from './once.js';
import { registerFallbackSettings } from './fallback-settings.js';

/** 稳定插件名。 */
export const name = 'assistant-startup';

/** 模式和探针只依赖中立运行时。 */
export const inject = ['assistantRuntime'];

/**
 * 进程级可替换项（测试用）；与 DSH 自己的 `internals` 约定一致，
 * 不把 stream 塞进插件 config（YAML 表达不了，也没有必要）。
 */
export const internals = {
  /** @type {{ write: (chunk: string) => void }} */
  stdout: process.stdout,
  /** @type {{ write: (chunk: string) => void }} */
  stderr: process.stderr,
  /** @type {NodeJS.ProcessEnv} */
  env: process.env,
  /** @type {() => number} */
  now: () => Date.now()
};

/**
 * 启动器（设计文档 §9.6）。
 *
 * 模式由 assistant-runtime 唯一解析；patch 层仅按 argv/env 做静态门控：
 * - `daemon`（默认）：由 DSH 的 IM、会话和调度服务处理工作；
 * - `--once <任务>`：跑一个回合打印结果退出（不挂通道、不挂调度、**不取 pid 锁**）；
 * - `--doctor`：打印一页诊断退出。
 *
 * 身份 section 在三种模式下都会注册：`--once` 用的是同一个身份、同一套工具。
 *
 * @param {any} ctx
 * @param {Record<string, unknown>} [rawConfig]
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) {
  const runtime = /** @type {ReturnType<import('@junjiangao/assistant-runtime').createAssistantRuntime>} */ (ctx.get('assistantRuntime'));
  const config = resolveStartupConfig({ home: runtime.dshHome, ...rawConfig });
  const parsed = runtime.selection;
  const exit = /** @type {((code: number) => void) | undefined} */ (ctx.get('appExit')) ?? (() => {});

  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) internals.stderr.write(`dsh: ${error}\n`);
    internals.stderr.write(`\n${helpText()}`);
    exit(2);
    return;
  }

  if (parsed.mode === 'help') {
    internals.stdout.write(helpText());
    exit(0);
    return;
  }

  const identity = loadIdentity({ dshHome: config.dshHome });
  for (const warning of identity.warnings) ctx.logger.warn(`assistant-startup: ${warning}`);
  const problems = identityProblems(identity);
  if (problems.length > 0) ctx.logger.warn(`assistant-startup: ${problems.join('；')}`);

  ctx.provide('assistantStartup', {
    mode: parsed.mode,
    ...(parsed.task === undefined ? {} : { task: parsed.task }),
    identity: {
      files: identity.files,
      warnings: identity.warnings
    },
    config
  });

  registerIdentitySections(ctx, identity);

  if (parsed.mode === 'once') {
    runOnce({
      ctx,
      task: /** @type {string} */ (parsed.task),
      timeoutMs: config.onceTimeoutMs,
      workspaceDir: config.workspaceDir,
      stdout: internals.stdout,
      stderr: internals.stderr
    })
      .then((outcome) => exit(outcome.exitCode))
      .catch((error) => {
        internals.stderr.write(`dsh: ${error instanceof Error ? error.message : String(error)}\n`);
        exit(1);
      });
    return;
  }

  if (parsed.mode === 'doctor') {
    const runDoctored = (async () => {
      // 诊断要看到真实的组合：等 Loader 收敛后再读服务。
      await ctx.get('loader')?.await?.();
      return await runDoctor({
        ctx,
        config,
        env: internals.env,
        now: internals.now(),
        diagnostics: await runtime.runDoctorChecks({ offlineOnly: true })
      });
    })();
    runDoctored
      .then((report) => {
        internals.stdout.write(report.text);
        exit(report.ok ? 0 : 1);
      })
      .catch((error) => {
        internals.stderr.write(`dsh: 诊断失败：${error instanceof Error ? error.message : String(error)}\n`);
        exit(1);
      });
    return;
  }

  // 命令只提供维护指引，绝不把会话中的升级命令作为普通任务交给模型。
  ctx.inject(['commands'], (/** @type {any} */ scope) => {
    scope.commands.register({
      definitionId: '@junjiangao/assistant-startup/upgrade',
      name: 'upgrade',
      description: '查看本机维护升级方式',
      handler: async () => ({
        kind: 'error',
        text: 'DSH 原生 IM 不支持在线热切换，未执行升级。请在本机执行 dsh-assistant upgrade --maintenance --sync，期间服务会短暂停止。'
      })
    });
  });
  registerFallbackSettings(ctx);
  ctx.logger.info(`assistant-startup: daemon 模式（DSH_HOME=${config.dshHome}）`);
}
