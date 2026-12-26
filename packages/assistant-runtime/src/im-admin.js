// Cordis Fiber: config is raw candidate input; only effectiveConfig of the
// active fiber was applied (FiberState.ACTIVE === 2).
const ACTIVE = 2;

/** @param {any} ctx */
function livePolicy(ctx) {
  const entries = ctx.get('loader')?.entries?.();
  if (!entries) return;
  const live = [...entries].filter(entry => !entry.disabled && entry.fiber?.state === ACTIVE &&
    entry.options?.name === '@deepseek-ai/dsh-im-session-commands');
  return live.length === 1 ? live[0].fiber.effectiveConfig : undefined;
}

/** Button continuations must still be available to this sender under the active
 * IM command policy. This is not an admin grant (notably allow: all).
 * @param {any} ctx @param {any} message @param {string} name */
export function allowsImPassthrough(ctx,message,name) {
  const policy = livePolicy(ctx);
  return Array.isArray(policy?.passthrough) && policy.passthrough.includes(name) &&
    (policy.allow === 'all' || explicitAdmin(policy,message));
}

/**
 * A privileged IM action requires an explicit native admin, not merely a
 * passthrough permitted by the host's default allow:'all'. Match the two
 * forms accepted by im-session-commands/src/commands.ts (permitted).
 * @param {any} ctx @param {any} message @param {string} [passthrough]
 */
export function isImAdmin(ctx, message, passthrough) {
  const policy = livePolicy(ctx);
  return explicitAdmin(policy,message) &&
    (passthrough === undefined || (Array.isArray(policy.passthrough) && policy.passthrough.includes(passthrough)));
}

/** @param {any} policy @param {any} message */
function explicitAdmin(policy,message) {
  const bot = message?.chat?.bot, sender = message?.sender?.id;
  if (typeof bot !== 'string' || !bot || typeof sender !== 'string' || !sender) return false;
  return policy?.allow === 'admins' && Array.isArray(policy.admins) &&
    (policy.admins.includes(sender) || policy.admins.includes(`${bot}|${sender}`));
}
