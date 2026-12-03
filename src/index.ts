import { buildApp } from './app.js';
import { ProjectStore } from './project-store.js';
import { CONTRACT_VERSION } from './contract.js';

const port = Number(process.env.OPENSTUDIO_PORT ?? 4317);
const host = process.env.OPENSTUDIO_HOST ?? '127.0.0.1';
const token = process.env.OPENSTUDIO_TOKEN ?? 'dev-local-token';
const store = new ProjectStore();
await store.init();
const app = await buildApp({ store, token });
await app.listen({ host, port });
console.log(`OpenStudio backend listening on http://${host}:${port}`);
console.log(`Contract ${CONTRACT_VERSION} · projects: ${store.root}`);

const parentPid = Number(process.env.OPENSTUDIO_PARENT_PID ?? 0);
if (parentPid > 0) {
  const watchdog = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      process.exit(0);
    }
  }, 2_000);
  watchdog.unref();
}

let closing = false;
async function close(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`OpenStudio backend closing (${signal})`);
  await app.close().catch(() => undefined);
  process.exit(0);
}

process.once('SIGINT', () => void close('SIGINT'));
process.once('SIGTERM', () => void close('SIGTERM'));
