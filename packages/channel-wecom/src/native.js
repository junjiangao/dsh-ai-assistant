import { registerNativePlatform, z } from '@junjiangao/assistant-native-im/transport';
import { buildWecom } from './platform.js';

export const name = 'im-connector-wecom';
export const inject = ['imConnector'];

/** @param {any} ctx */
export function apply(ctx) {
  registerNativePlatform(ctx, {
    platform: 'wecom',
    options: z.object({
      mode: z.union(['bot', 'wecom']),
      botName: z.string(),
      port: z.number().step(1).min(1).max(65535),
      path: z.string().default('/wecom/callback'),
      msgFormat: z.union(['text', 'markdown']).default('text'),
      timeoutMs: z.number().step(1).min(1).max(300000).default(20000)
    }),
    build: buildWecom
  });
}
