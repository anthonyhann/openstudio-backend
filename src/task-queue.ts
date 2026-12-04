import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureDir, now, readJsonOrNull, uid, writeJson } from './util.js';

export type TaskState = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';

export type TaskRetryDescriptor = {
  method: string;
  url: string;
  body?: unknown;
};

export type TaskRecord = {
  id: string;
  label: string;
  state: TaskState;
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  retry?: TaskRetryDescriptor;
  retriedAt?: string;
};

type TaskJournal = {
  version: 1;
  records: TaskRecord[];
};

type CurrentTask = {
  label: string;
  startedAt: string;
};

export function defaultTaskFile() {
  return (
    process.env.OPENSTUDIO_TASKS_FILE ??
    join(process.env.OPENSTUDIO_HOME ?? join(homedir(), '.openstudio'), 'tasks.json')
  );
}

export class TaskQueue {
  private chain: Promise<void> = Promise.resolve();
  private current: CurrentTask | null = null;
  private waiting = 0;
  private records: TaskRecord[] = [];
  private recovered = 0;
  private initialized = false;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly file?: string;
  private readonly maxRecords: number;

  constructor(options: { file?: string; maxRecords?: number } = {}) {
    this.file = options.file;
    this.maxRecords = Math.max(20, options.maxRecords ?? 100);
  }

  async init() {
    if (this.initialized) return;
    this.initialized = true;
    if (!this.file) return;
    const journal = await readJsonOrNull<TaskJournal>(this.file);
    if (!journal || !Array.isArray(journal.records)) return;
    this.records = journal.records
      .filter((record): record is TaskRecord =>
        Boolean(record && typeof record.id === 'string' && typeof record.label === 'string'),
      )
      .slice(-this.maxRecords);
    const interrupted = this.records.filter(
      (record) => record.state === 'queued' || record.state === 'running',
    );
    for (const record of interrupted) {
      record.state = 'interrupted';
      record.endedAt = now();
      record.error = 'backend restarted before the task completed';
    }
    this.recovered = interrupted.length;
    if (interrupted.length) await this.persist();
  }

  private persist() {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    this.persistChain = this.persistChain.then(async () => {
      await ensureDir(dirname(file));
      await writeJson(file, { version: 1, records: this.records.slice(-this.maxRecords) } satisfies TaskJournal);
    });
    return this.persistChain;
  }

  async run<T>(
    label: string,
    task: () => Promise<T>,
    options: { retry?: TaskRetryDescriptor } = {},
  ): Promise<T> {
    const record: TaskRecord = {
      id: uid(),
      label,
      state: 'queued',
      queuedAt: now(),
      ...(options.retry ? { retry: options.retry } : {}),
    };
    this.records.push(record);
    this.records = this.records.slice(-this.maxRecords);
    this.waiting++;
    await this.persist();

    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.chain;
    this.chain = previous.then(() => turn);
    await previous;
    this.waiting--;
    this.current = { label, startedAt: now() };
    record.state = 'running';
    record.startedAt = this.current.startedAt;
    await this.persist();
    try {
      const result = await task();
      record.state = 'completed';
      record.endedAt = now();
      await this.persist();
      return result;
    } catch (error) {
      record.state = 'failed';
      record.endedAt = now();
      record.error = error instanceof Error ? error.message : String(error);
      await this.persist();
      throw error;
    } finally {
      this.current = null;
      release();
    }
  }

  status() {
    return {
      current: this.current,
      waiting: this.waiting,
      busy: Boolean(this.current),
      recovered: this.recovered,
      recent: [...this.records]
        .slice(-20)
        .reverse()
        .map(({ retry, ...record }) => ({
          ...record,
          retryable: Boolean(retry),
        })),
    };
  }

  get(id: string) {
    return this.records.find((record) => record.id === id) ?? null;
  }

  async markRetried(id: string) {
    const record = this.get(id);
    if (!record) return null;
    record.retriedAt = now();
    await this.persist();
    return record;
  }
}
