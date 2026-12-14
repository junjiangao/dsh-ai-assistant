import { registerNativePlatform, z } from '@junjiangao/assistant-native-im/transport';
import { createPreviews } from './preview.js';
import { buildWecom } from './platform.js';

export const name = 'im-connector-wecom';
export const inject = ['imConnector'];

/** @param {any} ctx */
export function apply(ctx) {
  const previews = createPreviews((trigger, defaults) =>
    ctx.get('assistantNativeIm')?.effectiveDisplay?.(trigger, defaults) ?? defaults);
  ctx.provide('assistantWecom', {preview:previews.preview, finish:previews.finish, cancel:previews.cancel, capable:previews.capable});
  registerNativePlatform(ctx, {
    platform: 'wecom',
    options: z.object({
      mode: z.union(['bot', 'wecom', 'bridge']),
      streaming: z.union(['off', 'status', 'stream']).default('off'),
      showThinking: z.boolean().default(true),
      botName: z.string(),
      port: z.number().step(1).min(1).max(65535),
      path: z.string(),
      msgFormat: z.union(['text', 'markdown']).default('text'),
      timeoutMs: z.number().step(1).min(1).max(300000).default(20000)
    }),
    build: config => buildWecom({...config, previews})
  });
}
