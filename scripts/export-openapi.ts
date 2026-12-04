import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createOpenApiDocument } from '../src/openapi.js';

const file = join(process.cwd(), 'openapi.json');
await writeFile(file, `${JSON.stringify(createOpenApiDocument(), null, 2)}\n`);
console.log(`wrote ${file}`);
