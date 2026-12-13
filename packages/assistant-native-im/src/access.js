import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PidLock } from '@junjiangao/assistant-runtime/lock';
import { assertIndependent, routeFor } from './config.js';

export const name = 'assistant-native-access';
export const inject = ['assistantRuntime', 'assistantStartup'];

/** Even IM recovery waits for this service. No activation by installing/upgrading assistant.
 * @param {any} ctx */
export function apply(ctx) {
  const { dshHome:home, mode } = ctx.assistantRuntime;
  if (mode !== 'daemon' || !process.env.DSH_HOME || realpathSync(process.env.DSH_HOME) !== realpathSync(home)) {
    throw Error('assistant-native 需要独立的 DSH_HOME 和 daemon 模式');
  }
  assertIndependent(home);
  const route = routeFor(JSON.parse(readFileSync(join(home, 'native-im.json'), 'utf8')), home);
  // The runtime locks DSH_HOME. Also reject a second Profile under this OS account consuming the same bot.
  const id = createHash('sha256').update(route.platform + ':' + route.appId).digest('hex');
  const lock = new PidLock({path:join(homedir(), '.local/state/dsh-ai-assistant/native-im', id + '.pid')});
  ctx.effect(() => {
    lock.acquire();
    return () => lock.release();
  }, 'assistant-native-im: account');
  ctx.provide('assistantNativeAccess', {home, route});
}
