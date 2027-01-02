import { ProviderCapacity, readProviderCapacity } from '../dashboard/providerCapacity';
import type { UsageCheck } from './jobStore';
import type { SessionProvider } from './providerSession';

/** The last live reading per provider. A single failed reading says nothing about the allowance. */
export type LastReadings = Map<string, ProviderCapacity>;
export function rememberReadings(file: string, last: LastReadings): void {
  try { for (const row of readProviderCapacity(file)) if (row.status === 'live') last.set(row.name, row); } catch { /* checkCapacity reports it. */ }
}
/**
 * Included usage only. Unknown, stale or expired readings are not capacity:
 * the job pauses instead of risking paid usage.
 */
export function checkCapacity(file: string, provider: SessionProvider, maxAgeMinutes: number, now = Date.now(), last?: LastReadings): UsageCheck {
  const result = (allowed: boolean, reason: string, observedAt: string | null = null, usedPercent: number | null = null): UsageCheck =>
    ({ checkedAt: new Date(now).toISOString(), provider: provider.id, allowed, reason, observedAt, usedPercent });
  let row;
  try { row = readProviderCapacity(file).find(p => p.name === provider.capacityName); }
  catch { return result(false, 'The capacity snapshot cannot be read.'); }
  if (row?.status === 'unavailable') {
    // The earlier reading counts only while it is itself recent enough to start a session on.
    const earlier = last?.get(row.name), age = earlier?.checkedAt ? now - Date.parse(earlier.checkedAt) : NaN;
    if (age >= 0 && age <= maxAgeMinutes * 60000) row = earlier!;
  }
  if (!row) return result(false, 'No capacity reading exists for this provider.');
  if (row.status !== 'live' && row.status !== 'manual') return result(false, 'The provider is reported as ' + row.status + '.', row.checkedAt);
  const age = row.checkedAt ? now - Date.parse(row.checkedAt) : NaN;
  if (!(age >= -120000 && age <= maxAgeMinutes * 60000)) return result(false, 'The capacity reading is too old.', row.checkedAt);
  const windows = row.windows.filter(w => w.unit === 'percent');
  if (!windows.length) return result(false, 'No usage window is reported.', row.checkedAt);
  const used: number[] = [];
  for (const w of windows) {
    const value = w.used ?? (w.available === null ? null : 100 - w.available);
    if (value === null) return result(false, 'Usage is unknown for ' + w.name + '.', row.checkedAt);
    if (w.resetsAt && Date.parse(w.resetsAt) <= now) return result(false, 'The reading for ' + w.name + ' predates its reset.', row.checkedAt);
    used.push(value);
  }
  const highest = Math.max(...used), limit = provider.maxUsedPercent ?? 90;
  return highest > limit
    ? result(false, highest + '% of the included usage is spent; the limit for new work is ' + limit + '%.', row.checkedAt, highest)
    : result(true, 'Included usage is available.', row.checkedAt, highest);
}
