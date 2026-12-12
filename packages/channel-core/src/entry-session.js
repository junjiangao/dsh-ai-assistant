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
