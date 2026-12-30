/** Shared observation of native direct and PTC nested tool calls. */
export const IM_PUBLICATION_TOOLS = new Set(['im_send','im_reply','im_send_file']);

/** Return the structured canonical result value, or a legacy single JSON text block. @param {any} result */
export function structuredToolResult(result) {
  if (!result || result.isError) return undefined;
  if (result.value && typeof result.value === 'object' && !Array.isArray(result.value)) return result.value;
  const content = result.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' ||
      typeof content[0].text !== 'string' || content[0].text.length > 32_768) return undefined;
  try {
    const parsed = JSON.parse(content[0].text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Native IM publication status. Declared error values are known failures; missing values stay unknown. @param {any} result @param {any} value */
export function publicationStatus(result, value) {
  if (result?.isError) return 'uncertain';
  if (!value || typeof value !== 'object') return 'unknown';
  if (value.status === 'error') return 'failed';
  return ['confirmed','failed','uncertain','partial'].includes(value.status) ? value.status : 'unknown';
}

/** Session id from a native tools/result execution. @param {any} exec */
export function executionSessionId(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === 'string' && id ? id : undefined;
}
