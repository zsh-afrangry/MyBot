// Published CN reset calendar, not a claim about account purchases or observed expiry.
import {fail} from './policy.js';
const offset = 8 * 3600000, day = 86400000;
export function resetCalendar(rules, {at, period = 'daily', firstMonthSkip = false}) {
  if (rules.sg !== 'Asia/Shanghai' || typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/u.test(at)) fail('invalid_input');
  const now = Date.parse(at); if (!Number.isFinite(now)) fail('invalid_input');
  const local = new Date(now + offset), year = local.getUTCFullYear(), month = local.getUTCMonth(), date = local.getUTCDate();
  const spec = {daily: rules.ej, weekly: rules.oI, monthly: rules.a7}[period]; if (!spec) fail('invalid_input');
  let next = period === 'daily' ? Date.UTC(year, month, date, spec.hour) - offset
    : period === 'weekly' ? Date.UTC(year, month, date + (spec.day - local.getUTCDay() + 7) % 7, spec.hour) - offset
      : Date.UTC(year, month, spec.day, spec.hour) - offset;
  if (next <= now) next = period === 'daily' ? next + day : period === 'weekly' ? next + 7 * day : Date.UTC(year, month + 1, spec.day, spec.hour) - offset;
  const shiftMonth = (time, delta) => {const d = new Date(time + offset); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + delta, d.getUTCDate(), d.getUTCHours()) - offset;};
  const skipped = period === 'monthly' && firstMonthSkip ? spec.firstSkippedResetAt : undefined;
  if (next === skipped) next = shiftMonth(next, 1);
  let previous = period === 'daily' ? next - day : period === 'weekly' ? next - 7 * day : shiftMonth(next, -1);
  if (previous === skipped) previous = shiftMonth(previous, -1);
  return {at: new Date(now).toISOString(), period, timezone: rules.sg, firstMonthSkip, firstMonthSkipStatus: firstMonthSkip ? '开启' : '关闭', nextReset: next, nextResetAt: new Date(next).toISOString(), cycleKey: new Date(previous).toISOString(),
    secondsUntilReset: (next - now) / 1000, notice: '同版Wiki国服配置日历，不读取购买记录或账号剩余次数；首月跳过规则仅在明确选择时计入。'};
}
