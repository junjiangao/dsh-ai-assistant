import { registerNativePlatform, z } from '@junjiangao/assistant-native-im/transport';
import { buildTelegram } from './platform.js';
import { splitMarkdown } from './markdown.js';
import { createPreviews } from './preview.js';
import { topicCommand, observePrivateTopic } from './topics.js';
import { registerTelegramTopics } from './topics-web.js';
import { createCommandMenuPublisher, menuCleanupTargets, menuCommands } from './command-menus.js';
import { registerRoutedTelegramPlatform, resolveMtprotoCredentials } from './mtproto.js';

export const name = 'im-connector-telegram';
export const inject = ['imConnector'];

/**
 * @param {any} ctx
 * @param {{
 *   passthrough?:string[],
 *   env?:Record<string,string|undefined>,
 *   mtproto?:{loadAdapter?:()=>Promise<any>,loadStore?:()=>Promise<any>,createTransport?:typeof import('./transport.js').createHttpTransport}
 * }} [config]
 */
export function apply(ctx, {passthrough=[], env, mtproto} = {}) {
  const options = z.object({
    transport:z.union(['auto','mtproto','bot-api']).default('auto'),
    proxy:z.string().default(''),markdown:z.boolean().default(true),
    streaming:z.union(['auto','edit','off']).default('auto'),
    showThinking:z.boolean().default(true),
    groupTrigger:z.union(['mention','all','off','legacy']).default('mention'),
    reaction:z.boolean().default(true),commandMenuCleanup:z.string().default('')
  });
  const previews = createPreviews((trigger,defaults)=>
    ctx.get('assistantNativeIm')?.effectiveDisplay?.(trigger,defaults) ?? defaults);
  /** @type {Map<string,ReturnType<typeof import('./transport.js').createHttpTransport>>} */
  const connections = new Map();
  ctx.provide('assistantTelegram', {
    preview:previews.preview,finish:previews.finish,cancel:previews.cancel,
    splitFinal:(/** @type {string} */ text)=>splitMarkdown(text,4096)
  });
  ctx.inject(['commands','assistantNativeIm','assistantRuntime'],(/** @type {any} */ child)=>
    child.effect(()=>child.get('commands').register({
      name:'topic',description:'管理 Telegram 私聊话题或接回本人的会话',handler:topicCommand(child,connections)
    }),'channel-telegram: topic'));
  registerTelegramTopics(ctx,connections);
  const displayFor = (/** @type {string} */ appId) => (/** @type {string} */ chatId, /** @type {string|undefined} */ thread) => {
    const bot = 'telegram:'+appId;
    const entry = ctx.imConnector.list().find((/** @type {any} */ row)=>row.enabled && row.satoriId === bot);
    if (!entry) return {};
    const chat = {bot,source:'im-connector:'+entry.id,key:bot+'|'+chatId};
    return ctx.get('assistantNativeIm')?.effectiveDisplay?.({chat,thread:thread ? {id:thread} : undefined}) ?? {};
  };
  const build = (/** @type {any} */ config) => buildTelegram({...config,previews,
    known:id=>!!ctx.get('im')?.history.get('telegram:'+config.appId+'|'+id),
    display:displayFor(config.appId),
    observeTopic(api,message) {
      try { observePrivateTopic(ctx,connections,api,message); }
      catch { ctx.logger.warn('Telegram 私聊话题名称未记录，请核对本地话题文件。'); }
    },
    connected(api) {
      const id = 'telegram:'+config.appId;
      const publish = createCommandMenuPublisher(api,menuCleanupTargets(config.options?.commandMenuCleanup));
      connections.set(id,api);
      void publish(menuCommands(passthrough)).catch(()=>{
        if (connections.get(id) === api) ctx.logger.warn('Telegram 命令菜单未同步，消息收发保持启用。');
      });
      return ()=>{if (connections.get(id) === api) connections.delete(id);};
    }
  });
  const credentials = resolveMtprotoCredentials(env);
  if (!credentials) {
    registerNativePlatform(ctx, {
      platform:'telegram',buttons:true,albums:true,
      options,
      build
    });
    return;
  }
  /** @type {any} */
  let captured;
  registerNativePlatform({
    effect(/** @type {()=>any} */ fn) { return fn(); },
    imConnector: {
      registerPlatform(/** @type {any} */ registration) {
        captured = registration;
        return () => {};
      }
    }
  }, {
    platform:'telegram',buttons:true,albums:true,
    options,
    build
  });
  registerRoutedTelegramPlatform(ctx, {
    options,
    credentials,
    connections,
    passthrough,
    display:displayFor,
    botApiAdapter:captured.adapter,
    botApiAdapterConfig:captured.adapterConfig,
    ...mtproto
  });
}
