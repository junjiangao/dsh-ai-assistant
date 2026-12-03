/**
 * 读取 Loader 合并后的旧插件配置，供拆包期间兼容旧 Profile。
 * 只解释指定 row；不把未指定插件重新激活。
 * @param {any} ctx @param {string} id @param {string} name
 * @returns {Record<string,any>}
 */
export function legacyPluginConfig(ctx,id,name) {
  const entries=ctx.get('loader')?.entries?.();
  if(!entries)return {};
  for(const entry of entries) {
    if(entry.options?.id!==id && entry.options?.name!==name)continue;
    /** @param {any} value @returns {any} */
    const resolve=value=>{
      if(value && typeof value==='object' && typeof value.__jsExpr==='string')return entry.evaluate(value.__jsExpr);
      if(Array.isArray(value))return value.map(resolve);
      if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,resolve(item)]));
      return value;
    };
    return resolve(entry.options.config ?? {});
  }
  return {};
}
