import { CronExpressionParser } from 'cron-parser';

/** The next time a five-field cron expression fires, strictly after `from`. */
export function nextRun(cron: string, timezone: string, from: Date = new Date()): Date {
  if (cron.trim().split(/\s+/).length !== 5) throw new Error('Use five fields: minute hour day month weekday');
  return CronExpressionParser.parse(cron, { tz: timezone, currentDate: from }).next().toDate();
}
