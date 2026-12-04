import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensureDir, exists, inside, now, readJsonOrNull, uid, writeJson } from './util.js';

export type ProjectTransactionFile = {
  path: string;
  data: string | Uint8Array;
  mode?: number;
};

type JournalFile = {
  target: string;
  staged: string;
  backup?: string;
  existed: boolean;
};

type Journal = {
  version: 1;
  id: string;
  state: 'prepared' | 'committed';
  startedAt: string;
  files: JournalFile[];
};

const TX_REL = join('.studio', 'transactions');

function transactionRoot(projectDir: string) {
  return join(projectDir, TX_REL);
}

async function writeJournal(projectDir: string, journal: Journal) {
  await writeJson(join(transactionRoot(projectDir), journal.id, 'journal.json'), journal);
}

export async function writeProjectTransaction(
  projectDir: string,
  files: ProjectTransactionFile[],
) {
  if (!files.length) return;
  const root = transactionRoot(projectDir);
  const id = uid();
  const txDir = join(root, id);
  await ensureDir(join(txDir, 'new'));
  await ensureDir(join(txDir, 'old'));

  const journal: Journal = {
    version: 1,
    id,
    state: 'prepared',
    startedAt: now(),
    files: [],
  };

  for (const [index, file] of files.entries()) {
    const relative = file.path.replace(/^\/+/, '');
    const target = join(projectDir, relative);
    if (!inside(projectDir, target)) throw new Error(`transaction target escapes project: ${file.path}`);
    const existed = await exists(target);
    const staged = join(txDir, 'new', String(index));
    await fs.writeFile(staged, file.data, { mode: file.mode ?? 0o600 });
    let backup: string | undefined;
    if (existed) {
      backup = join(txDir, 'old', String(index));
      await fs.copyFile(target, backup);
    }
    journal.files.push({ target: relative, staged: `new/${index}`, backup: backup ? `old/${index}` : undefined, existed });
  }
  await writeJournal(projectDir, journal);

  for (const file of journal.files) {
    const target = join(projectDir, file.target);
    await ensureDir(dirname(target));
    await fs.rename(join(txDir, file.staged), target);
  }

  journal.state = 'committed';
  await writeJournal(projectDir, journal);
  await fs.rm(txDir, { recursive: true, force: true });
}

export async function recoverProjectTransactions(projectDir: string) {
  const root = transactionRoot(projectDir);
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  let recovered = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const txDir = join(root, entry.name);
    const journal = await readJsonOrNull<Journal>(join(txDir, 'journal.json'));
    if (!journal || !Array.isArray(journal.files)) {
      await fs.rm(txDir, { recursive: true, force: true });
      continue;
    }
    if (journal.state !== 'committed') {
      for (const file of journal.files) {
        const target = join(projectDir, file.target);
        if (file.existed && file.backup) {
          const backup = join(txDir, file.backup);
          if (await exists(backup)) {
            await ensureDir(dirname(target));
            await fs.copyFile(backup, target);
          }
        } else if (!file.existed) {
          await fs.rm(target, { force: true });
        }
      }
      recovered++;
    }
    await fs.rm(txDir, { recursive: true, force: true });
  }
  return recovered;
}
