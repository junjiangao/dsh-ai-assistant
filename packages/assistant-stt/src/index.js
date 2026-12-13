import { accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { speechRoute } from './native.js';
import { createTranscriber, resolveSttConfig } from './transcriber.js';

export const name='assistant-stt';
export const inject=['assistantRuntime'];

/**
 * @param {{transcribe:(input:{path:string,kind:string})=>Promise<{text?:string,error?:string}>,audit:{record:(kind:string,data:Record<string,unknown>)=>void},logger:{warn:(text:string)=>void}}} deps
 * @returns {(input:Readonly<{text:string,attachments:readonly Readonly<{kind:string,path?:string,transcript?:string}>[]}>,context:{event:Readonly<{channel:string,rawId:string}>})=>Promise<{transcripts:Array<{index:number,text?:string,error?:string}>}>}
 */
export function createSttTransform({transcribe,audit,logger}) {
  return async (input,context)=>{
    /** @type {Array<{index:number,text?:string,error?:string}>} */
    const transcripts=[];
    for(const [index,attachment] of input.attachments.entries()) {
      if(!['voice','audio'].includes(attachment.kind) || !attachment.path || attachment.transcript !== undefined)continue;
      try {
        const result=await transcribe({path:attachment.path,kind:attachment.kind});
        if(typeof result?.text === 'string' && result.text.trim()) {
          const text=result.text.trim();transcripts.push({index,text});
          audit.record('transcribed',{channel:context.event.channel,rawId:context.event.rawId,kind:attachment.kind,chars:text.length});
        } else {
          const error=result?.error ?? '转写结果为空';transcripts.push({index,error});
          audit.record('transcribe-failed',{channel:context.event.channel,rawId:context.event.rawId,kind:attachment.kind,error});
        }
      } catch(error) {
        const detail=error instanceof Error ? error.message : String(error);
        transcripts.push({index,error:detail});logger.warn('assistant-stt: 转写异常，已保留附件');
        audit.record('transcribe-failed',{channel:context.event.channel,rawId:context.event.rawId,kind:attachment.kind,error:detail});
      }
    }
    return {transcripts};
  };
}

/** 读取旧 row 的有效配置；doctor 下核心虽禁用，Loader 仍保留合并后的 options。 @param {any} ctx */
function legacyConfig(ctx) {
  const core=ctx.get('channelCore');
  if(core)return core.legacyConfig?.stt ?? {};
  const entries=ctx.get('loader')?.entries?.();
  if(!entries)return {};
  for(const entry of entries) {
    if(entry.options?.id!=='channel-core' && entry.options?.name!=='@junjiangao/channel-core')continue;
    /** @param {any} value @returns {any} */
    const resolve=value=>{
      if(value && typeof value==='object' && typeof value.__jsExpr==='string')return entry.evaluate(value.__jsExpr);
      if(Array.isArray(value))return value.map(resolve);
      if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,resolve(item)]));
      return value;
    };
    return resolve(entry.options.config?.stt ?? {});
  }
  return {};
}

/** @param {string} command */
function executable(command) {
  const candidates = isAbsolute(command) || command.includes('/') ? [command]
    : (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, command));
  return candidates.some(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } });
}

/** @param {ReturnType<ReturnType<typeof speechRoute>['status']>} state */
function describeRoute(state) {
  const { native, fallback } = state;
  if (!native.configured) return fallback === 'off' ? '未启用' : fallback;
  const provider = !native.available ? '未装配' : !native.ready ? '提供方未就绪'
    : native.provider + (native.location === 'cloud' ? '（云端）' : '（本机）');
  return 'DSH ' + provider + (fallback === 'off' ? '' : '；补充：' + fallback);
}

/** @param {any} ctx @param {Record<string,unknown>} [rawConfig] */
export function apply(ctx,rawConfig={}) {
  const runtime=ctx.get('assistantRuntime');
  const logger={info:(/** @type {string} */ text)=>ctx.logger.info(text),warn:(/** @type {string} */ text)=>ctx.logger.warn(text)};
  const config=()=>resolveSttConfig(process.env,{...legacyConfig(ctx),...rawConfig});
  const engine=(selected=config())=>speechRoute({
    config:selected,speech:()=>ctx.get('speechToText'),fallback:createTranscriber({config:selected,logger})
  });
  if(runtime.mode==='doctor')ctx.effect(()=>runtime.registerDoctorCheck({id:'assistant.stt',label:'语音转写',network:false,run:()=>{
    try {
      const selected=config();
      if(selected.native){
        const state=engine(selected).status();
        const problems=[];
        if(selected.ffmpeg && !executable(selected.ffmpeg))problems.push('ffmpeg 不可执行');
        if(selected.enabled && selected.mode==='cmd' && !executable(selected.command?.[0] ?? ''))problems.push('本地转写命令不可执行');
        return {ok:state.native.ready && !problems.length,detail:[describeRoute(state),'诊断不发送音频请求',...problems].join('；')};
      }
      if(!selected.enabled)return {ok:true,skipped:true,detail:'未配置语音转写'};
      if(selected.mode==='cmd') {
        const found=executable(selected.command?.[0] ?? '');
        return {ok:found,detail:found ? '本地转写命令可执行' : '本地转写命令不存在或不可执行'};
      }
      return {ok:true,detail:'HTTP 转写已配置；诊断不发送音频请求'};
    } catch {return {ok:false,detail:'语音转写配置无效，请检查地址、命令与超时字段'};}
  }}),'assistant-stt doctor');
  if(runtime.mode==='daemon') {
    /** @param {any} target */
    const attach=target=>target.effect(()=>{
      const core=target.get('channelCore');
      const selected=config();
      const transcriber=engine(selected);
      const disposers=[core.registerStatusProvider({id:'assistant.stt',label:'语音转写',read:()=>describeRoute(transcriber.status())})];
      if(selected.native || selected.enabled)disposers.push(core.registerInboundTransform({id:'assistant.stt',order:100,
        transform:createSttTransform({transcribe:input=>transcriber.transcribe(input),audit:{record:core.recordAudit},logger})}));
      return ()=>{for(const dispose of disposers.reverse())dispose();};
    },'assistant-stt: inbound');
    if(typeof ctx.inject==='function')ctx.inject(['channelCore'],attach);else if(ctx.get('channelCore'))attach(ctx);
  }
  ctx.provide('assistantStt',{status:()=>engine().status(),transcribe:(/** @type {{path:string}} */ input)=>engine().transcribe(input)});
}
