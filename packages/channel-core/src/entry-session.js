import { stageDevicePrompt } from './device-gate.js';

/** @typedef {import('@junjiangao/assistant-runtime/role-types').AssistantRole} Role */
/** @typedef {import('./protocol.js').InboundEvent} Event */

/** A named role with no explicit cwd belongs to the default workspace.
 * An unconfigured default role may use a topic or an existing session's workspace.
 * @param {Role | undefined} role @param {string} workspaceDir */
export function roleWorkspaceDir(role, workspaceDir) {
  return role?.cwd ?? (role && role.id !== 'default' ? workspaceDir : undefined);
}

/** @param {Event['topic']} topic @param {Role | undefined} role @param {string} workspaceDir */
export function entrySessionRequest(topic, role, workspaceDir) {
  return { cwd: roleWorkspaceDir(role, workspaceDir) ?? topic?.cwd ?? workspaceDir,
    ...(topic?.preset === undefined ? {} : { agentPreset: topic.preset }) };
}

/** Route metadata describes the created session, not just the incoming topic hint.
 * @param {Event} event @param {{sessionId:string,cwd?:string,agentPreset?:string}} created
 * @param {string} requestedCwd */
export function entrySessionBinding(event, created, requestedCwd) {
  return { sessionId: created.sessionId, userId: event.userId, cwd: created.cwd ?? requestedCwd,
    ...(event.chatType === undefined ? {} : { chatType: event.chatType }),
    ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
    ...(event.topic?.name === undefined ? {} : { topic: event.topic.name }) };
}

/** DSH deduplicates inside a session. Keep existing request IDs across upgrades:
 * account isolation belongs to the route and receipt, not a second prompt queue.
 * @param {Event} event @param {boolean} [retry] */
export function entryRequestId(event, retry = false) {
  return retry ? 'retry:' + JSON.stringify([event.channel, event.account, event.rawId])
    : event.channel + ':' + event.rawId;
}

/** The only prompt boundary for normal messages, steering and explicit /retry.
 * Stage the original signed event immediately before entering DSH; never reconstruct
 * device authority from a stored message or a delivery receipt.
 * @param {{prompt:(request:any, signal:AbortSignal)=>Promise<unknown>}} controller
 * @param {Event} event
 * @param {{sessionId:string, requestId:string, content:unknown, mode:'queue'|'steer'}} request */
export async function submitEntry(controller, event, request) {
  stageDevicePrompt(event, request.sessionId, request.requestId);
  return await controller.prompt(request, new AbortController().signal);
}
