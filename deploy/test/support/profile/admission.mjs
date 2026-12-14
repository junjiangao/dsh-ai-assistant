// Loader injects this before the Web and Schedule entry points.
export const inject = ['agents']
export { holdNativeHostBeforeStartup as apply } from '../../../native-host-admission.mjs'
