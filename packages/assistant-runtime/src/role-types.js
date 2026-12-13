/** @typedef {{id:string,name?:string,description?:string,persona?:string,preset?:string,presetLocked?:boolean,cwd?:string,model?:{provider:string,model:string,reasoningEffort?:string}}} AssistantRole */

/** @param {AssistantRole} role */
export function describeRole(role) {
  const label=role.name === undefined ? role.id : `${role.id}（${role.name}）`;
  return role.description === undefined ? label : `${label} · ${role.description}`;
}
