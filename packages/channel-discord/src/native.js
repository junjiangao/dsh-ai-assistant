import { registerNativePlatform, z } from '@junjiangao/assistant-native-im/transport';
import { buildDiscord } from './platform.js';

export const name = 'im-connector-discord';
export const inject = ['imConnector'];

/** @param {any} ctx */
export function apply(ctx) {
  registerNativePlatform(ctx, {
    platform:'discord', options:z.object({}), build:buildDiscord
  });
}
