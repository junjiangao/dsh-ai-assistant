/**
 * 校验放在传输调用前，覆盖限速排队期间发生的 owner 撤销。
 * @param {import('./protocol.js').ChannelAdapter|undefined} adapter
 * @param {()=>boolean} allowed
 * @returns {import('./protocol.js').ChannelAdapter|undefined}
 */
export function authorizedAdapter(adapter, allowed) {
  if (!adapter) return undefined;
  const sending = new Set(['send', 'edit', 'typing', 'preview', 'sendDocument', 'sendAlbum', 'react']);
  // 使用独立目标，兼容 frozen 对象和带私有字段的 class 适配器。
  return new Proxy(/** @type {import('./protocol.js').ChannelAdapter} */ ({}), {
    get(_target, property) {
      const value = Reflect.get(adapter, property, adapter);
      if (typeof value !== 'function') return value;
      if (!sending.has(String(property))) return value.bind(adapter);
      return async (/** @type {any[]} */ ...args) => {
        if (!allowed()) throw new Error('投递入口已注销或 owner 不再被授权');
        return await Reflect.apply(value, adapter, args);
      };
    }
  });
}
