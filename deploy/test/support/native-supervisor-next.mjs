import { boot as start } from './native-supervisor-worker.mjs';

export async function boot(input) {
  const host=await start(input);
  host.assistant='release:v1@sha256:'+'b'.repeat(64);
  return host;
}
