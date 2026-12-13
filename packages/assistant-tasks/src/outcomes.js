import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** @typedef {{kind:'text'}|{kind:'file',path:string}} Artifact */
/** @typedef {'readable'|'unavailable'|'review'} Evidence */
/** @typedef {import('./tasks.js').Task} Task */

/** An explicit declaration is not a new file permission.
 * @param {Artifact} artifact */
export function validateArtifact(artifact) {
  if (artifact?.kind === 'text') return;
  if (artifact?.kind !== 'file' || typeof artifact.path !== 'string' || !artifact.path.trim() ||
      isAbsolute(artifact.path) || artifact.path.split(sep).includes('..')) {
    throw new Error('产物应声明为正文，或角色工作区内的相对文件路径。');
  }
}

/** Verify only availability at settlement, not authorship or business correctness.
 * Never read file contents or follow a reference outside the role workspace.
 * @param {Task} task @param {string} publicText @returns {Evidence|undefined} */
export function checkArtifact(task, publicText) {
  const request = task.artifact;
  if (!request) return undefined;
  if (request.kind === 'text') return publicText.trim() ? 'readable' : 'review';
  if (!task.role.cwd) return 'review';
  try {
    const root = realpathSync(task.role.cwd);
    const file = realpathSync(resolve(root, request.path));
    const rel = relative(root,file);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep) || !statSync(file).isFile()) return 'unavailable';
    accessSync(file,constants.R_OK);
    return 'readable';
  } catch { return 'unavailable'; }
}

const execution = {queued:'排队', starting:'启动中', running:'执行中', cancelling:'取消中',
  completed:'正常结束', failed:'失败', cancelled:'已取消', 'timed-out':'超时', unknown:'待核对'};
const evidence = {readable:'可读', unavailable:'不可用', review:'待核对'};
const delivery = {readback:'原会话可回读', pending:'待投递', sending:'投递中',
  sent:'已投递', unknown:'回执未知，勿重发', partial:'部分送达', rejected:'明确未达'};

/** Same read model for IM and Web. Never expose the task result or a file path in a list.
 * @param {Task} task @param {number} [activeJobs] */
export function taskOutcome(task, activeJobs = 0) {
  let state = execution[task.state] ?? '待核对';
  if (task.state === 'failed' || task.state === 'unknown') {
    if (task.stopReason === 'blocked') state = '已阻断';
    if (task.stopReason === 'interrupted') state = '已中断';
    if (task.stopReason === 'max-tokens') state = '达到输出上限，内容可能不完整';
  }
  return {
    execution:activeJobs ? state + '（' + activeJobs + ' 个后台作业未结束）' : state,
    artifact:task.artifact ? evidence[task.evidence ?? 'review'] : '未要求',
    delivery:task.delivery ? delivery[task.delivery] : '不适用'
  };
}

/** @param {Task} task @param {number} [activeJobs] */
export function describeTask(task, activeJobs) {
  const status = taskOutcome(task, activeJobs);
  return [task.id, task.role.id, status.execution, '产物'+status.artifact, status.delivery].join(' · ');
}
