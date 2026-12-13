import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isImAdmin } from '@junjiangao/assistant-runtime/im-admin';

test('explicit DSH admins: live resolved config only, reject defaults and ambiguous rows', () => {
  const message = {chat:{bot:'one'}, sender:{id:'u'}};
  const config = {allow:'admins', admins:['one|u']};
  const entry = {options:{name:'@deepseek-ai/dsh-im-session-commands'},fiber:{state:2,effectiveConfig:config,config:{allow:'all'}}};
  const list = [entry];
  const ctx = {get: () => ({entries: () => list.values()})};
  assert.ok(isImAdmin(ctx,message));
  entry.fiber.config = config;
  entry.fiber.effectiveConfig = undefined;
  assert.equal(isImAdmin(ctx,message),false);
  entry.fiber.effectiveConfig = config;
  message.chat.bot = 'two';
  assert.equal(isImAdmin(ctx,message),false);
  config.admins = ['u'];
  assert.ok(isImAdmin(ctx,message));
  config.allow = 'all';
  assert.equal(isImAdmin(ctx,message),false);
  config.allow = 'admins';
  list.push({...entry});
  assert.equal(isImAdmin(ctx,message),false);
  entry.fiber.state = 0;
  assert.equal(isImAdmin(ctx,message),false);
  assert.equal(isImAdmin({get:()=>undefined},message),false);
});
