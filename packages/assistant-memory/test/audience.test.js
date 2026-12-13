import { attachIm } from './support/im.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from '../src/index.js';
import { createMemoryHost } from './support/fake.js';

test('隔离个人库、IM 话题、任务与调度；退役的 dispatcher 不读个人库', t=>{
  const host=createMemoryHost();
  t.after(()=>host.disposeAll());
  apply(host.ctx,{home:host.base});
  const update=(id,content)=>host.tool('memory_update').execute({mode:'append',target:'user',content},{agent:{id}});
  const read=id=>host.tool('memory_read').execute({target:'user'},{agent:{id}}).files[0].content;
  const {bind,routes}=attachIm(host);
  bind('im-1',{thread:'t1'});
  host.services.set('assistantTasks',{findChild:id=>id==='child' ? {id:'task'} : undefined,isScheduleSession:id=>id==='scheduled'});
  update('web','个人偏好');
  update('im-1','一号话题');
  routes.delete('im-1');
  bind('im-2',{thread:'t1'});
  assert.equal(read('im-2'),'一号话题\n');
  bind('im-2',{thread:'t2'});
  assert.throws(()=>read('im-1'),/作用域/u);
  for(const id of ['im-2','child','scheduled'])assert.equal(read(id),'');
  assert.equal(read('web'),'个人偏好\n');
});


test('私聊按机器人、来源、发送者、话题和角色分区；不确认身份不回退个人库', t=>{
  const host=createMemoryHost();
  t.after(()=>host.disposeAll());
  const {bind}=attachIm(host);
  apply(host.ctx,{home:host.base});
  bind('im-a');
  const exec={agent:{session:{id:'im-a'}}};
  host.tool('memory_update').execute({mode:'append',target:'user',content:'默认构建工具'},exec);
  const read=id=>host.tool('memory_read').execute({target:'user'},{agent:{session:{id}}}).files[0];
  bind('im-b');
  assert.match(read('im-b').scope,/私聊/u);
  assert.equal(read('im-b').content,'默认构建工具\n');
  for(const options of [{sender:'u2'},{type:'group'},{source:'second'},{cwd:'/second'},{bot:'second'},{role:'qa'},{thread:'t'}]) {
    bind('im-b',options);
    assert.equal(read('im-b').content,'');
  }
  const {record}=bind('im-b');
  record.bindings.push({chat:'bot|second'});
  assert.throws(()=>read('im-b'),/作用域/u);
  assert.equal(host.sections[0].text({session:{id:'im-b'}}),'');
});

test('已核对的 /whoami 仅预览记忆范围，不获得读写或注入资格',t=>{
  const host=createMemoryHost();
  t.after(()=>host.disposeAll());
  const {bind}=attachIm(host);
  const {message}=bind('im-private');
  const native=host.services.get('assistantNativeIm');
  native.commandTrigger=()=>message;
  native.currentTrigger=()=>undefined;
  apply(host.ctx,{home:host.base});
  assert.match(host.services.get('assistantMemory').scopeLabel('im-private'),/私聊/u);
  const exec={agent:{session:{id:'im-private'}}};
  assert.throws(()=>host.tool('memory_read').execute({},exec),/作用域/u);
  assert.throws(()=>host.tool('memory_update').execute({mode:'append',target:'user',content:'note'},exec),/作用域/u);
  assert.equal(host.sections[0].text({session:exec.agent.session}),'');
});
