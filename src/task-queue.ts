import { now } from './util.js';

type CurrentTask = {
  label: string;
  startedAt: string;
};

export class TaskQueue {
  private chain: Promise<void> = Promise.resolve();
  private current: CurrentTask | null = null;
  private waiting = 0;

  async run<T>(label: string, task: () => Promise<T>): Promise<T> {
    this.waiting++;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.chain;
    this.chain = previous.then(() => turn);
    await previous;
    this.waiting--;
    this.current = { label, startedAt: now() };
    try {
      return await task();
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
    };
  }
}
