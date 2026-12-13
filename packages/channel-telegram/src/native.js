import { registerNativePlatform, z } from '@junjiangao/assistant-native-im/transport';
import { buildTelegram } from './platform.js';

export const name = 'im-connector-telegram';
export const inject = ['imConnector'];

/** @param {any} ctx */
export function apply(ctx) {
  registerNativePlatform(ctx, {
    platform:'telegram',
    options:z.object({ proxy:z.string().default(''), markdown:z.boolean().default(true) }),
    build:buildTelegram
  });
}
