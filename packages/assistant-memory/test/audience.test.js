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
  const record={sessionId:'im-1',bindings:[{chat:'bot|chat'}]};
  let thread='t1';
  host.services.set('im',{sessions:{of:id=>id===record.sessionId ? record : undefined}});
  host.services.set('assistantNativeIm',{currentTrigger:()=>({chat:{key:'bot|chat',source:'s'},thread:{id:thread}})});
  host.services.set('assistantTasks',{findChild:id=>id==='child' ? {id:'task'} : undefined,isScheduleSession:id=>id==='scheduled'});
  update('web','个人偏好');
  update('im-1','一号话题');
  record.sessionId='im-2';
  assert.equal(read('im-2'),'一号话题\n');
  thread='t2';
  assert.throws(()=>read('im-1'),/作用域/u);
  for(const id of ['im-2','child','scheduled'])assert.equal(read(id),'');
  assert.equal(read('web'),'个人偏好\n');
});
