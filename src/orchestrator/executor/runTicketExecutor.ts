import { readExecutorConfig } from './config';
import { TicketExecutor } from './ticketExecutor';

/** Runs the executor until it is told to stop, or for one full pass with `once`. */
export async function runTicketExecutor(configFile: string, once: boolean): Promise<void> {
  const config = readExecutorConfig(configFile);
  const executor = new TicketExecutor(config, { log: text => console.error(new Date().toISOString() + ' ' + text) });
  executor.start();
  let stopping = false, wake: (() => void) | undefined;
  const stop = () => { stopping = true; wake?.(); void executor.stop(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    do {
      await executor.tick();
      if (once) await executor.settle();
      else if (!stopping) await new Promise<void>(resolve => { const timer = setTimeout(resolve, (config.pollSeconds ?? 30) * 1000); wake = () => { clearTimeout(timer); resolve(); }; });
    } while (!once && !stopping);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await executor.stop();
  }
}
