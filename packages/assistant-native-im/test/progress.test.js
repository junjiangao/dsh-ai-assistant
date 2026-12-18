import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {createProgress} from '../src/progress.js';

const tool=(name,status='done')=>({kind:'tool',name,status,args:'参数原文',result:'结果原文'});
const thought={kind:'reasoning',text:'推理原文'};
const text=value=>({kind:'text',text:value});

function setup(t,policy={}) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const frames=[];
  let live=true;
  const progress=createProgress({reply:'stream',...policy},()=>live,async value=>{frames.push(value);});
  t.after(()=>progress.stop());
  return {
    frames,update:(segments,change)=>progress.update({segments,startedAt:10000},change),
    async tick(ms) {t.mock.timers.tick(ms);await setImmediate();},
    stop:progress.stop,revoke(){live=false;}
  };
}

test('短问答直接收尾，待发文本和计时器不会越过回合结束',async t=>{
  const {update,frames,tick}=setup(t);
  await update([],'start');
  await update([thought]);
  await tick(1200);
  await update([thought,text('回答')]);
  await tick(799);
  await update([],'end');
  await tick(15000);
  assert.deepEqual(frames,[]);
});

test('思考只显示阶段与耗时；重复增量不重设计时，撤销后停止',async t=>{
  const {update,frames,tick,revoke}=setup(t);
  await update([thought]);
  await tick(2000);
  await tick(4000);
  await update([thought,text(''),thought]);
  await tick(1000);
  revoke();
  await tick(5000);
  assert.deepEqual(frames,['正在思考… · 2s','正在思考… · 7s']);
});

test('首个工具即时展示，连续调用合并并限制行数，长操作更新耗时，正文替换进度',async t=>{
  const {frames,update,tick,stop}=setup(t);
  const segments=[text('检查工作区'),thought,tool('glob','running')];
  await update(segments);
  assert.equal(frames[0],'检查工作区\n● 查找文件\n共 1 次操作 · 0s');
  segments[2]=tool('glob');
  for(let n=0;n<17;n++) {
    segments.push(tool('read'));
    await update(segments);
  }
  segments.push(tool('bash','error'),tool('web_fetch','running'));
  await update(segments);
  await tick(1599);
  assert.equal(frames.length,1);
  await tick(1);
  assert.equal(frames[1],'检查工作区\n✓ 读取文件 × 17\n✗ 执行命令\n● 阅读网页\n共 20 次操作 · 1s');
  await tick(10000);
  assert.match(frames[2],/20 次操作 · 11s$/);
  await update([...segments,text('正式回答')]);
  await tick(1000);
  assert.equal(frames[3],'正式回答');
  await stop();
  await tick(20000);
  assert.equal(frames.length,4);
});

test('显示策略隔离公开正文、工具标识和状态',async t=>{
  for(const [policy,expected] of [
    [{reply:'status'},'正在执行操作…\n● 读取文件\n共 1 次操作 · 0s'],
    [{replies:'final'},'正在执行操作…\n● 读取文件\n共 1 次操作 · 0s'],
    [{steps:'compact'},'正在执行操作… · 共 1 次操作 · 0s'],
    [{steps:'detailed'},'核对文件\n● 读取文件 · read\n共 1 次操作 · 0s'],
    [{progress:'off'},undefined],
    [{reply:'final'},undefined]
  ]) await t.test(JSON.stringify(policy),async t=>{
    const {frames,update,tick}=setup(t,policy);
    await update([text('核对文件'),thought,tool('read','running')]);
    await tick(3000);
    assert.deepEqual(frames,expected ? [expected] : []);
  });
});

test('详细模式只显示规范工具名，最多五行，不合并成功与失败',async t=>{
  const {frames,update}=setup(t,{steps:'detailed'});
  await update([tool('glob'),tool('read'),tool('read','error'),tool('write'),tool('custom'),tool('invalid name')]);
  assert.equal(frames[0],'正在整理结果…\n✓ 读取文件 · read\n✗ 读取文件 · read\n✓ 写入文件 · write\n✓ 使用工具 · custom\n✓ 使用工具\n共 6 次操作 · 0s');
});
