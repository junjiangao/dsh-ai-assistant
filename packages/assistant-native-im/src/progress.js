/** @typedef {{kind:'text'|'reasoning',text:string}|{kind:'tool',name:string,status:string}} Segment */
/** @typedef {{reply:string,progress?:string,replies?:string,steps?:string}} Display */
/** @typedef {{text:string,body?:boolean,tools?:number,heartbeat?:number,queued?:boolean}} Frame */

const labels = new Map(Object.entries({
  read:'读取文件', read_file:'读取文件', read_image:'查看图片', grep:'搜索内容', glob:'查找文件',
  write:'写入文件', edit:'修改文件', apply_patch:'应用修改', str_replace_editor:'编辑文件',
  bash:'执行命令', pwsh:'执行命令', shell:'执行命令', terminal_read:'查看终端',
  web_search:'搜索网络资料', web_fetch:'阅读网页', skill:'加载技能',
  spawn_agent:'启动子任务', wait_agent:'等待子任务', team_task_create:'创建团队任务',
  schedule_create:'创建定时任务', schedule_edit:'修改定时任务', schedule_list:'查询定时任务',
  schedule_view:'查看定时任务', ask_user_question:'等待用户回答'
}));

/** 只摘取公开文本和工具状态。定时刷新不持有原始活动、参数、结果或推理片段。
 * @param {readonly Segment[]} segments @param {Display} policy @returns {Frame|undefined} */
function snapshot(segments,policy) {
  const last=segments.at(-1);
  const stream=policy.reply==='stream' && policy.replies!=='final';
  if (stream && last?.kind==='text' && last.text.trim()) return {text:last.text,body:true};
  if (policy.progress==='off') return;

  const detailed=policy.steps==='detailed';
  const limit=detailed ? 5 : 3;
  /** @type {{name:string,status:string,count:number}[]} */
  const rows=[];
  let tools=0,running=0,title='';
  for (const item of segments) {
    if (item.kind!=='tool') {
      if (stream && item.kind==='text' && item.text.trim()) title=item.text;
      continue;
    }
    tools++;
    if (item.status==='running') running++;
    const row=rows.at(-1);
    if (row && row.name===item.name && row.status===item.status) row.count++;
    else {
      rows.push({name:item.name,status:item.status,count:1});
      if (rows.length>limit) rows.shift();
    }
  }
  const phase=running ? '正在执行操作' : last?.kind==='reasoning' ? '正在思考' :
    tools ? '正在整理结果' : '正在处理';
  const heartbeat=running ? 10000 : 5000;
  if (!tools || policy.steps==='compact') return {text:phase+'…',tools,heartbeat};

  // 只在允许正文预览时复用简短的工具前说明，避免把长文或代码块当作标题。
  const line=title.trim();
  const heading=line && line.length<=64 && !/[\r\n`]/u.test(line) ? line : phase+'…';
  const lines=rows.map(({name,status,count})=>{
    const icon=status==='done' ? '✓' : status==='error' ? '✗' : '●';
    const suffix=detailed && /^[\w.-]{1,64}$/u.test(name) ? ' · '+name : '';
    return icon+' '+(labels.get(name) ?? '使用工具')+suffix+(count>1 ? ' × '+count : '');
  });
  return {text:[heading,...lines].join('\n'),tools,heartbeat};
}

/** 每轮最多一个待发快照、一个计时器和一次在途写入。终稿仍由原生 IM 发布。
 * @param {Display} policy @param {()=>boolean} active
 * @param {(text:string,body:boolean)=>Promise<void>} publish */
export function createProgress(policy,active,publish) {
  let start=Date.now(),last=-Infinity,previous='',closed=false;
  /** @type {Frame|undefined} */
  let frame;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** @type {Promise<void>|undefined} */
  let busy;

  /** @param {number} delay */
  function schedule(delay) {
    timer=setTimeout(flush,delay).unref();
  }

  /** @returns {Promise<void>|undefined} */
  function flush() {
    clearTimeout(timer);
    if (closed || busy || !frame || !active()) return busy;
    const now=Date.now();
    const interval=frame.tools ? 1600 : 1000;
    // 短回合不闪过占位消息。已排队或开始执行工具时，立即反馈。
    const first=frame.queued || frame.tools ? now : start+2000;
    const due=previous ? last+interval : first;
    if (now<due) { schedule(due-now); return; }
    const {text,tools,body,heartbeat}=frame;
    const elapsed=Math.max(0,Math.floor((now-start)/1000));
    const footer=tools ? '共 '+tools+' 次操作 · '+elapsed+'s' : elapsed+'s';
    const value=heartbeat ? text+(tools && policy.steps!=='compact' ? '\n' : ' · ')+footer : text;
    if (value===previous) {
      if (heartbeat) schedule(heartbeat);
      return;
    }
    previous=value;
    last=now;
    const sent=frame;
    busy=publish(value,!!body).catch(()=>{closed=true;}).finally(()=>{
      busy=undefined;
      if (closed || !active()) return;
      if (frame!==sent) void flush();
      else if (heartbeat) schedule(heartbeat);
    });
    return busy;
  }

  return {
    /** @param {{segments:readonly Segment[],startedAt?:number}} activity @param {string} [change] */
    update(activity,change) {
      if (closed || policy.reply==='final') return;
      if (change==='end') return stop();
      if (activity.startedAt!==undefined) start=activity.startedAt;
      if (change==='claimed') start=Date.now();
      const next=change==='queued' && policy.progress!=='off' ? {text:'排队中…',queued:true} :
        snapshot(activity.segments,policy);
      if (next?.text===frame?.text && next?.tools===frame?.tools && next?.heartbeat===frame?.heartbeat &&
          next?.body===frame?.body) return busy;
      frame=next;
      return flush();
    },
    stop
  };

  function stop() {
    closed=true;
    clearTimeout(timer);
    frame=undefined;
    return busy;
  }
}
