import { cp, mkdir, copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const source = join(root, 'src', 'cover-capability');
const target = join(root, 'dist', 'cover-capability');
const styleTarget = join(root, 'dist', 'style-packs');

await mkdir(target, { recursive: true });
await cp(source, target, { recursive: true, force: true });
await mkdir(styleTarget, { recursive: true });
await copyFile(
  join(root, 'src', 'style-packs', 'catalog.json'),
  join(styleTarget, 'catalog.json'),
);
console.log(`cover-capability assets copied to ${target}`);
console.log(`style-pack catalog copied to ${styleTarget}`);
