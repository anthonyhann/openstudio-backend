import { cp, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const source = join(root, 'src', 'cover-capability');
const target = join(root, 'dist', 'cover-capability');

await mkdir(target, { recursive: true });
await cp(source, target, { recursive: true, force: true });
console.log(`cover-capability assets copied to ${target}`);
