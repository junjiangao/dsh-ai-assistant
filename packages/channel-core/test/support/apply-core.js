export * from '../../src/index.js';
import {apply as core} from '../../src/index.js';
export function apply(ctx,config={}){return core(ctx,{adapterDrainTimeoutMs:25,adapterStopTimeoutMs:100,...config});}
