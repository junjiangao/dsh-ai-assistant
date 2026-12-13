import { registerNativePlatform, z } from '@junjiangao/assistant-native-im/transport';
import { buildTelegram } from './platform.js';
import { splitMarkdown } from './markdown.js';
import { createPreviews } from './preview.js';
import { topicCommand, observePrivateTopic } from './topics.js';
import { registerTelegramTopics } from './topics-web.js';
import { createCommandMenuPublisher, menuCleanupTargets, menuCommands } from './command-menus.js';

export const name = 'im-connector-telegram';
export const inject = ['imConnector'];

/** @param {any} ctx @param {{passthrough?:string[]}} [config] */
export function apply(ctx, {passthrough=[]} = {}) {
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
  registerNativePlatform(ctx, {
    platform:'telegram',buttons:true,albums:true,
    options:z.object({
      proxy:z.string().default(''),markdown:z.boolean().default(true),
      streaming:z.union(['auto','edit','off']).default('auto'),
      showThinking:z.boolean().default(true),
      groupTrigger:z.union(['mention','all','off','legacy']).default('mention'),
      reaction:z.boolean().default(false),commandMenuCleanup:z.string().default('')
    }),
    build:config=>buildTelegram({...config,previews,
      known:id=>!!ctx.get('im')?.history.get('telegram:'+config.appId+'|'+id),
      display(chatId,thread) {
        const bot = 'telegram:'+config.appId;
        const entry = ctx.imConnector.list().find((/** @type {any} */ row)=>row.enabled && row.satoriId === bot);
        if (!entry) return {};
        const chat = {bot,source:'im-connector:'+entry.id,key:bot+'|'+chatId};
        return ctx.get('assistantNativeIm')?.effectiveDisplay?.({chat,thread:thread ? {id:thread} : undefined}) ?? {};
      },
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
    })
  });
}
