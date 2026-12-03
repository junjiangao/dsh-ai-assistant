/**
 * 一适配器绑定一账号；显式核心配置（含 []）始终优先，不做并集扩权。
 * @param {Readonly<Record<string,readonly string[]>>} configured
 */
export function createOwnerPolicy(configured) {
  /** @type {Map<string,{account:string,owners:readonly string[]}>} */
  const declared = new Map();
  const empty = Object.freeze(/** @type {string[]} */ ([]));
  /** @param {readonly string[]|undefined} value */
  const normalize = (value = []) => {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) throw new Error('adapter.owners 必须为非空用户 ID 数组（或显式 []）');
    return Object.freeze([...new Set(value.map(item => item.trim()))]);
  };
  /** @param {string} id */
  const ownersFor = id => Object.hasOwn(configured, id) ? configured[id] : declared.get(id)?.owners ?? empty;
  const owners = new Proxy(/** @type {Readonly<Record<string,readonly string[]>>} */ (Object.create(null)), {
    get: (_target, key) => typeof key === 'string' ? ownersFor(key) : undefined,
    ownKeys: () => [...new Set([...Object.keys(configured), ...declared.keys()])],
    getOwnPropertyDescriptor: (_target,key) => typeof key === 'string' && (Object.hasOwn(configured,key) || declared.has(key))
      ? {configurable:true,enumerable:true,writable:false,value:ownersFor(key)} : undefined,
    preventExtensions: () => false,
    set: () => false, deleteProperty: () => false, defineProperty: () => false
  });
  return {
    owners,
    /** @param {string} id @param {string} account @param {readonly string[]|undefined} list */
    register(id, account, list) {
      const owned = { account, owners: normalize(list) };
      declared.set(id, owned);
      return {
        /** @param {readonly string[]} next */
        update(next) { if (declared.get(id) === owned) owned.owners = normalize(next); },
        dispose() { if (declared.get(id) === owned) declared.delete(id); }
      };
    },
    /** @param {{channel:string,account?:string}} route @param {string} [owner] */
    authorized(route, owner) {
      const registered = declared.get(route.channel);
      if (!registered || registered.account !== (route.account ?? registered.account)) return false;
      const list = ownersFor(route.channel);
      return owner === undefined ? list.length > 0 : list.includes(owner);
    }
  };
}
