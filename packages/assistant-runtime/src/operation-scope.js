import { AsyncLocalStorage } from 'node:async_hooks';
/** @typedef {{token:symbol,valid:()=>boolean}} OperationScope */
/** @type {AsyncLocalStorage<OperationScope>} */
const operations=new AsyncLocalStorage();
export const currentOperation=()=>operations.getStore();
export const operationIsActive=()=>operations.getStore()?.valid() !== false;
export function assertOperationActive() {
  if(!operationIsActive())throw Object.assign(new Error('通道执行代次已封口'),{code:'ADAPTER_EPOCH_REVOKED'});
}
/** @template T @param {OperationScope} scope @param {()=>T} action @returns {T} */
export const inOperation=(scope,action)=>operations.run(scope,action);
/** @template T @param {()=>T} action @returns {T} */
export const outsideOperation=action=>operations.exit(action);
