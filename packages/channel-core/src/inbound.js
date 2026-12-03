import { assertInboundEvent } from './protocol.js';
import { routeKey, truncate } from './util.js';
import { canonicalWorkspacePath } from './workspace.js';

/**
 * 入站管线（设计文档 §7.2）。
 *
 * 顺序固定为：**收据去重 → 授权 → 命令拦截 → 待答提问 → 路由 → 内容清洗 → 提交 → 推进游标**。
 * 两条不变式：
 * 1. 只有"提交已受理"（或明确不需要提交）才推进游标；失败不推进，让平台重投。
 * 2. 收据先落盘、游标后落盘：崩溃在两者之间时，重投会命中收据而不会二次提交。
 *
 * @param {object} deps
 * @param {(event:import('./protocol.js').InboundEvent)=>boolean} [deps.isAuthorized]
 * @param {ReturnType<import('./extensions.js').createChannelExtensions>['transformInbound']} [deps.transformInbound]
 * @param {import('./config.js').CoreConfig} deps.config
 * @param {{ open:(event:import('./protocol.js').InboundEvent,queued:boolean,display?:import('./entry-settings.js').EntryView)=>import('./protocol.js').NativeReply|undefined,
 * track:(sessionId:string,requestId:string,reply:import('./protocol.js').NativeReply)=>void,
 * take:(sessionId:string,requestId:string)=>import('./protocol.js').NativeReply|undefined }} [deps.nativeReplies]
 * @param {(id:string,request:string,event:import('./protocol.js').InboundEvent)=>void} [deps.rememberInput]
 * @param {(event:import('./protocol.js').InboundEvent)=>Promise<boolean>} [deps.admitPlatform]
 * @param {(event:import('./protocol.js').InboundEvent)=>Promise<string|undefined>} [deps.platformCommand]
 * @param {ReturnType<import('./group-routing.js').createGroupClaims>} [deps.claimGroup]
 * @param {(route:import('./entry-settings.js').EntryRoute)=>import('./entry-settings.js').EntryView} [deps.entryPolicy]
 * @param {(key:string)=>boolean} [deps.hasActiveTurn]
 * @param {import('./util.js').Clock} deps.clock
 * @param {{ debug: (m: string) => void, info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void }} deps.logger
 * @param {import('./audit.js').AuditLog} deps.audit
 * @param {import('./runtime.js').RuntimeState} deps.state
 * @param {import('./heartbeat.js').Heartbeat} deps.heartbeat
 * @param {(channel: string) => import('./stores.js').ChannelStores} deps.storeFor
 * @param {{ prompt: (request: any, signal: AbortSignal) => Promise<unknown>, create: (request: any) => Promise<{ sessionId: string, agentPreset?: string, cwd?: string }> }} deps.sessionController
 * @param {ReturnType<import('./agent-routing.js').createAgentRouting>} [deps.agentRouting]
 * @param {(request: any, role?: import('./agent-routing.js').AgentRole) => Promise<{ sessionId: string, agentPreset?: string, cwd?: string }>} [deps.createRoleSession]
 * @param {(event: import('./protocol.js').InboundEvent) => string[]} [deps.questionScopes]
 * @param {(id:string, role:import('./agent-routing.js').AgentRole) => Promise<boolean>} [deps.roleSessionMatches]
 * @param {(route:import('./protocol.js').ChatRef & {channel:string}, text:string) => Promise<unknown>} [deps.notice]
 * @param {(route: import('./protocol.js').ChatRef & { channel: string, account: string }) => Promise<unknown> | undefined} [deps.typing] 提前打一次「正在输入」（失败只记日志，不影响入站；返回 undefined 表示适配器不支持）
 * @param {{ tryAnswer: (event: any, route: any) => Promise<{ handled: boolean, detail?: string }> }} deps.questions
 * @param {{ parse: (text: string) => { name: string, args: string } | undefined, handle: (event: any, context: any) => Promise<{ handled: boolean }>, handleChoice?:(event:any,context:any)=>Promise<boolean>, handleExtensionCallback?:(event:any,context:any)=>Promise<boolean> }} deps.commands
 * @param {{ handleEvent: (event: any, route: any) => Promise<{handled:boolean,detail?:string}> }} [deps.approvals]
 * @param {(input: { path: string, kind: string }) => Promise<{ text?: string, error?: string }>} [deps.transcribe] 语音转写（未配置时不传）
 * @returns {{ ingest: (event: Partial<import('./protocol.js').InboundEvent>, options?: { prepareAttachments?: (event: any) => Promise<void> }) => Promise<import('./protocol.js').IngestResult> }}
 */
export function createInbound({ config, isAuthorized, transformInbound, nativeReplies, claimGroup, admitPlatform, platformCommand, rememberInput, entryPolicy, hasActiveTurn, clock, logger, audit, state, heartbeat, storeFor, sessionController, agentRouting, createRoleSession, roleSessionMatches, notice, questionScopes, questions, commands, approvals, transcribe, typing }) {
  /**
   * 入口当前角色的**有效工作目录**：显式 `cwd` 优先，具名角色没配时就是默认工作区。
   *
   * 必须按有效目录判定，而不是只看 `role.cwd !== undefined`：策略 A 之后"清空显式 cwd"意味着
   * 角色回到默认工作区，若还按"有 cwd 才校验"跳过，就会继续发往旧项目目录的会话。
   * `default` 角色没配 cwd 时返回 undefined（沿用话题/历史目录，不改旧行为）。
   * @param {import('./agent-routing.js').AgentRole | undefined} role
   * @returns {string | undefined}
   */
  function roleWorkspaceDir(role) {
    if (role === undefined) return undefined;
    if (role.cwd !== undefined) return role.cwd;
    return role.id === 'default' ? undefined : config.workspaceDir;
  }

  /** 已经因为 typing 失败记过 warn 的路由（同一路由只记一次，最多 200 条）。 @type {Set<string>} */
  const typingWarned = new Set();

  /**
   * 收到消息到 `turn/start` 之间还有建会话、下载附件、排队的空窗。
   * 先打一次「正在输入」，用户就不会觉得消息石沉大海；失败只记一次日志，绝不影响入站。
   * 是否续期由 outbound 的回合级 typing 心跳接管，这里只负责填掉开头的空窗。
   * @param {import('./protocol.js').ChatRef & { channel: string, account: string }} route
   * @returns {Promise<void>}
   */
  async function pingTyping(route) {
    if (typing === undefined || config.typingIntervalMs <= 0 || entryPolicy?.(route).policy.typing === 'off') return;
    try {
      await typing(route);
    } catch (error) {
      const key = routeKey(route);
      if (typingWarned.has(key)) return;
      // 长跑实例里路由会越来越多：到上限就整份清空，只丢去重记忆，不泄漏。
      if (typingWarned.size >= 200) typingWarned.clear();
      typingWarned.add(key);
      logger.warn(`channel-core: 入站「正在输入」失败（${key}）：${messageOf(error)}`);
    }
  }

  /**
   * @param {import('./protocol.js').InboundEvent} event
   * @param {'accepted'|'duplicate'|'denied'|'command'|'answered'} status
   * @param {{ sessionId?: string, detail?: string }} [extra]
   * @returns {Promise<import('./protocol.js').IngestResult>}
   */
  async function settle(event, status, extra = {}) {
    const stores = storeFor(event.channel);
    await stores.receipts.add(receiptKey(event));
    const advanced = await stores.cursor.advance(event.nextCursor);
    audit.record('inbound', {
      channel: event.channel,
      account: event.account,
      chatId: event.chatId,
      ...(event.threadId === undefined ? {} : { threadId: event.threadId }),
      userId: event.userId,
      rawId: event.rawId,
      status,
      ...extra,
      cursor: event.nextCursor,
      cursorAdvanced: advanced.advanced
    });
    return { status, ...extra };
  }

  /**
   * @param {Partial<import('./protocol.js').InboundEvent>} raw
   * @param {{ prepareAttachments?: (event: import('./protocol.js').InboundEvent) => Promise<void> }} [options]
   * @returns {Promise<import('./protocol.js').IngestResult>}
   */
  async function ingest(raw, { prepareAttachments } = {}) {
    const event = assertInboundEvent(raw);
    const stores = storeFor(event.channel);
    const key = receiptKey(event);

    // 1. 收据去重：重复投递既不二次提交，也不重复回话。
    if (stores.receipts.has(key)) {
      await stores.cursor.advance(event.nextCursor);
      logger.debug(`channel-core: 重复事件 ${key}，已忽略`);
      return { status: 'duplicate' };
    }

    // 2. 授权：越权**不回消息**（避免探测），只留审计。
    const owners = config.owners[event.channel] ?? [];
    if (!(isAuthorized ? isAuthorized(event) : owners.includes(event.userId))) {
      audit.record('denied', { channel: event.channel, userId: event.userId, chatId: event.chatId, rawId: event.rawId });
      logger.warn(`channel-core: 拒绝非白名单用户 ${event.channel}:${event.userId}`);
      return await settle(event, 'denied');
    }

    if (admitPlatform && !(await admitPlatform(event))) return await settle(event, 'accepted', { detail: 'platform-filtered' });
    if (event.otherBotCommand) return await settle(event, 'accepted', { detail: 'other-bot-command' });
    const command = event.command ?? commands.parse(event.text);
    if (event.callback === undefined) {
      const claim = claimGroup?.(event, command !== undefined || event.unrecognizedCommand === true);
      if (claim !== undefined) {
        audit.record('group-claim', { channel: event.channel, account: event.account, chatId: event.chatId, rawId: event.rawId, ...claim });
        if (!claim.accepted) return await settle(event, 'accepted', { detail: 'group-not-selected' });
      }
    }

    const selected = agentRouting?.current(event, stores);
    const rk = selected?.key ?? routeKey(event);
    const route = { channel: event.channel, account: event.account, chatId: event.chatId, ...(event.threadId === undefined ? {} : { threadId: event.threadId }) };

    const platformText = await platformCommand?.(event);
    if (platformText !== undefined) {
      await notice?.(route, platformText);
      return await settle(event, 'command', { detail: 'platform-command' });
    }

    // 3. 命令拦截：不进模型上下文。
    const promptMode = /** @type {'queue'|'steer'|undefined} */ (
      command && (command.name === 'queue' || command.name === 'steer') &&
      (command.args !== '' || event.attachments?.length) ? command.name : undefined);
    if (command !== undefined && promptMode === undefined) {
      if (selected?.invalid && !['agent', 'help', 'display', 'input', 'whoami', 'status'].includes(command.name)) {
        return await rejectRole(event, route, '角色绑定引用了不存在的角色。');
      }
      if (command.name === 'plan' && event.attachments?.length && command.args !== 'off' && stores.routes.get(rk)) {
        await prepareAttachments?.(event);
        await transcribeVoice(event);
        const planEvent = { ...event, text:command.args };
        try { await transformInbound?.(planEvent, {requestId:`${event.channel}:${event.rawId}`,sessionId:stores.routes.get(rk)?.sessionId}); }
        catch (error) { return {status:'failed',error}; }
        if (isAuthorized && !isAuthorized(event)) return await settle(event, 'denied');
        command.args = (composeContent(planEvent, config.maxPromptChars, undefined) ?? [])
          .map(({ text }) => text).join('\n');
      }
      const handled = await commands.handle({ ...event, command }, { route, routeKey: rk, stores, role: selected?.role });
      if (handled.handled) return await settle(event, 'command', { detail: command.name });
    }
    if (command === undefined && event.unrecognizedCommand) {
      await notice?.(route, '未识别该命令。发 /help 查看列表。');
      return await settle(event, 'command', { detail: 'unknown-command' });
    }
    if (promptMode !== undefined && command !== undefined) event.text = command.args;

    if (event.callback !== undefined && !selected?.invalid &&
        await commands.handleExtensionCallback?.(event, { route, routeKey:rk, stores, role:selected?.role })) {
      return await settle(event, 'command', {detail:'extension-callback'});
    }

    if (event.callback !== undefined && !selected?.invalid &&
        await commands.handleChoice?.(event, { route, routeKey: rk, stores, role: selected?.role })) {
      return await settle(event, 'command', { detail: 'think-choice' });
    }

    if (event.callback !== undefined && approvals !== undefined) {
      const handled = await approvals.handleEvent(event, { ...route, routeKey: rk, stores });
      if (handled.handled) return await settle(event, handled.detail === 'approval-owner-mismatch' ? 'denied' : 'answered', { detail: handled.detail });
    }

    // 4. 待答提问：该聊天有未答问题时，文字/按钮就是答案。
    const pending = await questions.tryAnswer(event, { route, routeKey: rk, stores, extraRouteKeys: questionScopes?.(event) });
    if (pending.handled) return await settle(event, pending.detail === 'question-owner-mismatch' ? 'denied' : 'answered', { detail: pending.detail });
    if (event.callback !== undefined) return await settle(event, 'accepted', { detail: 'callback-unhandled' });
    if (selected?.invalid) return await rejectRole(event, route, '角色绑定引用了不存在的角色。');

    const requestId = `${event.channel}:${event.rawId}`;
    const display = entryPolicy?.(route);
    const requestedMode = promptMode ?? display?.policy.input ?? 'queue';
    const steeringActive = requestedMode === 'steer' && (hasActiveTurn?.(rk) ?? false);
    const hasInput = event.text.trim() !== '' || (event.attachments?.length ?? 0) > 0;
    // 命令/按钮/提问都已经拦截完，这条确实要提交给模型：在开建会话、下附件、排队之前
    // 先给一个「正在输入」，消掉收到消息到 turn/start 之间的空窗。
    //
    // 两道门：
    // - 真正的 steer 插话（已经有回合在跑）不重复打；入口配了 steer 但当前没有活跃回合时，
    //   这一条其实是正常新开回合，照样要打。
    // - 纯空消息/不支持的媒体（既没文本也没附件）不会提交模型，打了只是噪音。
    //
    // fire-and-forget：sendChatAction 的超时以十秒计，await 会让网络抖动卡住整条入站链路
    // （建会话、下附件、提交模型）甚至拖慢长轮询；失败在 pingTyping 内部 catch 并去重告警。
    if (!steeringActive && hasInput) void pingTyping(route);
    const receiptDisplay = steeringActive && display !== undefined
      ? { ...display, effectiveReply: /** @type {const} */ ('final'),
        policy: { ...display.policy, progress: /** @type {const} */ ('off') } } : display;
    const reply = hasInput ? nativeReplies?.open(event, state.inFlight.has(rk), receiptDisplay) : undefined;
    let submitted = false;
    let trackedSession;
    try {
      // 5. 路由：无绑定则建会话并持久化绑定（幂等：先建后绑，崩溃最多留一个空会话）。
      const binding = stores.routes.get(rk);
      /** @type {string | undefined} */
      let sessionId = binding?.sessionId;
      const roleCwd = roleWorkspaceDir(selected?.role);
      if (sessionId !== undefined && selected?.role !== undefined && roleCwd !== undefined && roleSessionMatches !== undefined) {
        try {
          if (!(await roleSessionMatches(sessionId, selected.role))) {
            if (state.inFlight.has(rk)) return await rejectRole(event, route, '旧会话仍在运行，请在回合结束后重发。');
            sessionId = undefined;
            for (const prior of stores.routes.knownSessions(rk)) {
              if (prior === binding?.sessionId || !(await roleSessionMatches(prior, selected.role))) continue;
              sessionId = prior;
              await bindRoute(stores, rk, event, { sessionId: prior, cwd: canonicalWorkspacePath(roleCwd) });
              break;
            }
          }
        } catch (error) {
          if (codeOf(error) === 'role/workspace') return await rejectRole(event, route, messageOf(error));
          return { status: 'failed', error };
        }
      }
      let repaired = false;
      let createdNow = false;
      if (sessionId === undefined) {
        const created = await createSession(event.topic, selected?.role);
        if ('error' in created) {
          if (codeOf(created.error) === 'role/workspace') return await rejectRole(event, route, messageOf(created.error));
          state.recordError(created.error);
          audit.record('inbound-failed', { channel: event.channel, rawId: event.rawId, stage: 'create-session', error: String(created.error) });
          return { status: 'failed', error: created.error };
        }
        sessionId = created.sessionId;
        createdNow = true;
        await bindRoute(stores, rk, event, created);
        logger.info(`channel-core: 为 ${rk} 新建会话 ${sessionId}${event.topic?.name === undefined ? '' : `（话题 ${event.topic.name}）`}`);
      }

      // 角色和入口都确认以后才下载附件，避免被拒的消息落盘或触发转写。
      await prepareAttachments?.(event);
      await transcribeVoice(event);
      try { await transformInbound?.(event, {requestId,sessionId}); }
      catch (error) {
        audit.record('inbound-failed', {channel:event.channel,rawId:event.rawId,stage:'transform',error:messageOf(error)});
        return {status:'failed',sessionId,error};
      }
      if (isAuthorized && !isAuthorized(event)) return await settle(event, 'denied');

      // 6. 内容清洗：截断 + 附件说明。话题名只在建会话的那一回合写进对话。
      const content = composeContent(event, config.maxPromptChars, createdNow ? event.topic?.name : undefined);
      if (content === undefined) {
        logger.warn(`channel-core: ${rk} 的空内容事件已忽略${event.mediaKind === undefined ? '' : `（${event.mediaKind}）`}`);
        // 保留无法处理的媒体类型，便于区分空消息和不支持的附件类型。
        return await settle(event, 'accepted', {
          detail: 'empty',
          ...(event.mediaKind === undefined ? {} : { mediaKind: event.mediaKind })
        });
      }

      // 必须在 submit **之前**置位：turn/start 可能在 prompt() 返回前就同步发出，
      // 先置位才能把这一轮判定为"用户回合"（编辑同一条消息）而不是"无人值守"（另发一条）。
      let inserting = steeringActive && (hasActiveTurn?.(rk) ?? false);
      if (!inserting) state.markInFlight(rk, sessionId);
      heartbeat.update({ inFlight: state.inFlightCount, lastError: state.lastError });
      let failure;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          if (!inserting && reply !== undefined && trackedSession !== sessionId) {
            if (trackedSession !== undefined) nativeReplies?.take(trackedSession, requestId);
            nativeReplies?.track(sessionId, requestId, reply);
            trackedSession = sessionId;
          }
          rememberInput?.(sessionId, requestId, event);
          await sessionController.prompt({ sessionId, content, requestId, mode: inserting ? 'steer' : 'queue' }, new AbortController().signal);
          submitted = true;
          failure = undefined;
          break;
        } catch (error) {
          failure = error;
          const code = codeOf(error);
          if (code === 'session/not-found' && !repaired) {
            repaired = true;
            const created = await createSession(event.topic, selected?.role);
            if ('error' in created) {
              failure = created.error;
              break;
            }
            sessionId = created.sessionId;
            await bindRoute(stores, rk, event, created);
            state.inFlight.delete(rk);
            inserting = false;
            state.markInFlight(rk, sessionId);
            heartbeat.update({ inFlight: state.inFlightCount });
            logger.warn(`channel-core: 路由 ${rk} 的会话已不存在，已改为新会话 ${sessionId}`);
            continue;
          }
          break;
        }
      }

      if (failure !== undefined) {
        // 只回收本次提交占用的那一个名额，别把同路由上排队的其它消息一起抹掉。
        if (!inserting) state.consumeInFlight(rk);
        heartbeat.update({ inFlight: state.inFlightCount });
        state.recordError(failure);
        audit.record('inbound-failed', { channel: event.channel, rawId: event.rawId, sessionId, code: codeOf(failure), error: messageOf(failure) });
        if (codeOf(failure) === 'role/workspace') return await rejectRole(event, route, messageOf(failure));
        if (isPermanent(failure)) {
          // 永久性拒绝（内容不合法等）：吞掉并推进，否则会无限重投。
          return await settle(event, 'accepted', { sessionId, detail: `dropped:${codeOf(failure) ?? 'unknown'}` });
        }
        return { status: 'failed', sessionId, error: failure };
      }

      audit.record('inbound-submitted', { channel: event.channel, chatId: event.chatId, sessionId, requestId, mode: inserting ? 'steer' : 'queue' });
      const result = await settle(event, 'accepted', { sessionId });
      if (inserting && reply !== undefined) {
        void reply.finish('已受理插话，结果将随当前回合回复。').catch((error) => logger.warn('企微插话回执失败：' + messageOf(error)));
      } else if (promptMode !== undefined && reply === undefined) {
        void notice?.(route, inserting ? '已受理插话。' : steeringActive || state.inFlight.get(rk)?.count === 1
          ? '已受理消息。' : '已排队。').catch(() => undefined);
      }
      return result;
    } finally {
      if (!submitted && reply !== undefined) {
        if (trackedSession !== undefined) nativeReplies?.take(trackedSession, requestId);
        void reply.cancel('本次输入未能开始处理。').catch(() => undefined);
      }
    }
  }

  /** @param {import('./protocol.js').InboundEvent} event @param {import('./protocol.js').ChatRef & {channel:string}} route @param {string} message */
  async function rejectRole(event, route, message) {
    await notice?.(route, message);
    return await settle(event, 'accepted', { detail: 'role-unavailable' });
  }

  /**
   * 语音/音频附件转写（设计文档 §7.7）。只处理已经落盘的 voice/audio；
   * 任何异常都退化成"附件还在、附一句降级说明"，绝不让入站失败。
   * @param {import('./protocol.js').InboundEvent} event
   * @returns {Promise<void>}
   */
  async function transcribeVoice(event) {
    if (transcribe === undefined) return;
    for (const attachment of event.attachments ?? []) {
      if (attachment.kind !== 'voice' && attachment.kind !== 'audio') continue;
      if (attachment.path === undefined) continue;
      // 平台自己给了转写（例如企业微信的 Recognition）：直接用，不重复消耗一次 STT。
      if (attachment.transcript !== undefined) continue;
      try {
        const result = await transcribe({ path: attachment.path, kind: attachment.kind });
        if (typeof result?.text === 'string' && result.text.trim() !== '') {
          attachment.transcript = result.text.trim();
          audit.record('transcribed', { channel: event.channel, rawId: event.rawId, kind: attachment.kind, chars: attachment.transcript.length });
        } else {
          attachment.transcriptError = result?.error ?? '转写结果为空';
          audit.record('transcribe-failed', { channel: event.channel, rawId: event.rawId, kind: attachment.kind, error: attachment.transcriptError });
        }
      } catch (error) {
        attachment.transcriptError = messageOf(error);
        audit.record('transcribe-failed', { channel: event.channel, rawId: event.rawId, kind: attachment.kind, error: attachment.transcriptError });
        logger.warn(`channel-core: 语音转写异常（${attachment.path}）：${messageOf(error)}`);
      }
    }
  }

  /**
   * 按话题规则建会话；规则里的 preset/cwd 坏了就回退默认，而不是让这个聊天永久失败。
   * @param {{ name?: string, preset?: string, cwd?: string } | undefined} topic
   * @param {import('./agent-routing.js').AgentRole} [role]
   * @returns {Promise<{ sessionId: string, agentPreset?: string, cwd?: string } | { error: unknown }>}
   */
  async function createSession(topic, role) {
    // 话题规则里的 cwd 优先；没写就用默认工作区（$DSH_HOME/workspace），
    // 这样每个新会话都落在同一个被 Web 归组的工作区里，而不是各自以家目录为根。
    const topicCwd = typeof topic?.cwd === 'string' ? topic.cwd : undefined;
    const topicPreset = typeof topic?.preset === 'string' ? topic.preset : undefined;
    /** @type {{ agentPreset?: string, cwd: string }} */
    const request = {
      ...(topicPreset === undefined ? {} : { agentPreset: topicPreset }),
      cwd: topicCwd ?? config.workspaceDir
    };
    try {
      return createRoleSession === undefined ? await sessionController.create(request) : await createRoleSession(request, role);
    } catch (error) {
      if (role?.id !== undefined && (role.id !== 'default' || role.preset || role.cwd || role.model || role.persona)) return { error };
      // 只有话题里真的写了东西才值得回退重试：否则这次失败与"话题规则"无关。
      if (topicPreset === undefined && topicCwd === undefined) return { error };
      logger.warn(`channel-core: 话题规则建会话失败（${messageOf(error)}），回退默认配置`);
      audit.record('topic-role-fallback', { channel: 'inbound', topic: topic?.name, error: messageOf(error) });
      try {
        return createRoleSession === undefined ? await sessionController.create({ cwd: config.workspaceDir })
          : await createRoleSession({ cwd: config.workspaceDir }, role);
      } catch (fallbackError) {
        return { error: fallbackError };
      }
    }
  }

  /**
   * 把建好的会话写回路由，顺带记住话题角色（cwd/展示名），供 /new 与 /whoami 用。
   * @param {import('./stores.js').ChannelStores} stores
   * @param {string} rk
   * @param {import('./protocol.js').InboundEvent} event
   * @param {{ sessionId: string, agentPreset?: string, cwd?: string }} created
   * @returns {Promise<void>}
   */
  async function bindRoute(stores, rk, event, created) {
    await stores.routes.bind(rk, {
      sessionId: created.sessionId,
      userId: event.userId,
      ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
      cwd: created.cwd ?? event.topic?.cwd ?? config.workspaceDir,
      ...(event.topic?.name === undefined ? {} : { topic: event.topic.name })
    });
  }

  return { ingest };
}

/**
 * @param {import('./protocol.js').InboundEvent} event
 * @returns {string}
 */
function receiptKey(event) {
  return `${event.channel}:${event.account}:${event.rawId}`;
}

/**
 * 组装提交给会话的内容块。附件以本地路径写进正文，模型用文件工具自己读。
 * @param {import('./protocol.js').InboundEvent} event
 * @param {number} maxChars
 * @param {string} [topicName] 建会话时的当前话题名，只在这一回合写进对话
 * @returns {{ type: 'text', text: string }[] | undefined}
 */
function composeContent(event, maxChars, topicName) {
  const text = truncate(event.text.trim(), maxChars);
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} */
  const transcripts = [];
  for (const attachment of event.attachments ?? []) {
    const label = attachment.name ?? attachment.kind;
    notes.push(attachment.path === undefined ? `（附件：${label}，未落盘）` : `（附件：${label} → ${attachment.path}）`);
    if (attachment.kind !== 'voice' && attachment.kind !== 'audio') continue;
    if (attachment.transcript !== undefined) {
      transcripts.push(`[语音转写] ${truncate(attachment.transcript, maxChars)}`);
    } else if (attachment.transcriptError !== undefined) {
      transcripts.push(`（语音转写失败：${attachment.transcriptError}；音频文件已保留，可用工具读取）`);
    }
  }
  const topicNote = topicName === undefined || topicName.trim() === '' ? '' : `（当前话题：${topicName}）`;
  const quote = event.telegram?.quote ? '[用户引用的消息]\n' + event.telegram.quote.slice(0, 2000) + '\n[引用结束]' : '';
  const body = [topicNote, quote, text, ...transcripts, ...notes].filter((part) => part !== '').join('\n\n');
  if (body.trim() === '') return undefined;
  return [{ type: 'text', text: body }];
}

/**
 * DSH 的 RemoteError 用 `code` 区分域错误；普通 Error 没有。
 * @param {unknown} error
 * @returns {string | undefined}
 */
export function codeOf(error) {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code;
  return undefined;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 永久性失败重投也不会成功，推进游标避免卡死；其余按可重试处理。
 * @param {unknown} error
 * @returns {boolean}
 */
function isPermanent(error) {
  const code = codeOf(error);
  if (code === undefined) return false;
  return code === 'gateway/bad-request'
    || code === 'session/attachment-invalid'
    || code === 'session/invalid-time-zone'
    || code === 'agent-preset/not-found'
    || code === 'agent-preset/conflict'
    || code === 'session/conflict';
}
