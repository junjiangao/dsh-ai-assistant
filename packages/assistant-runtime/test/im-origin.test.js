import assert from 'node:assert/strict';
import { it } from 'node:test';
import { imChatOrigin, imChatScope } from '../src/im-origin.js';

it('uses the Thread-as-Chat key and isolates chat, sender, role, and workspace', () => {
  const origin = imChatOrigin({chat:{key:'thread-chat',source:'im',bot:'telegram:1',ref:{type:'thread'},parent:'parent-chat',rootMessage:'root'},senderId:'user',roleId:'ops',cwd:process.cwd()});
  assert.equal(origin.chatKey,'thread-chat');
  assert.equal(origin.parentChatKey,'parent-chat');
  assert.equal(origin.rootMessageKey,'root');
  assert.equal(imChatScope(origin),imChatScope({...origin}));
  assert.notEqual(imChatScope(origin),imChatScope({...origin,senderId:'other'}));
  assert.notEqual(imChatScope(origin),imChatScope({...origin,roleId:'default'}));
});
