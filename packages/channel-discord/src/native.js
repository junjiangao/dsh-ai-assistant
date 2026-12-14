import { registerNativePlatform, z } from '@junjiangao/assistant-native-im/transport';
import { createTyping } from './typing.js';
import { buildDiscord } from './platform.js';

export const name = 'im-connector-discord';
export const inject = ['imConnector'];

/** @param {any} ctx */
export function apply(ctx) {
  const typing = createTyping(message => ctx.get('assistantNativeIm')?.effectiveDisplay?.(message)?.typing !== 'off');
  ctx.provide('assistantDiscord',{preview:typing.preview,finish:typing.finish,cancel:typing.cancel});
  registerNativePlatform(ctx, {
    platform:'discord', buttons:true, options:z.object({}), build:config => buildDiscord({...config,typing})
  });
}
