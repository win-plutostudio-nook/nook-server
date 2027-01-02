import { laterPlans } from "nook-ai-core/agenda";
// Calendar values are wall dates in the brief's zone. UTC here is only
// calendar arithmetic: a day always advances one date, including across DST.
const dayMs = 86400000;
const iso = (ms) => new Date(ms).toJSON()?.slice(0, 10) ?? "";
const validDay = (day) =>
  typeof day === "string" &&
  /^\d{4}-\d\d-\d\d$/.test(day) &&
  iso(Date.parse(day)) === day;
export const addDays = (day, n) => iso(Date.parse(day) + n * dayMs);
const clock = (value) =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
    ? value
    : undefined;
const text = (value) =>
  typeof value === "string" ? value.slice(0, 1200) : undefined;

// Find the first overlapping occurrence directly, even for old daily series.
// Clamp from the original day each time so Jan 31 -> Feb 28 -> Mar 31.
function* dates(day, repeat, from, through) {
  if (!repeat) {
    if (day >= from) yield day;
    return;
  }
  const { interval, unit, until } = repeat;
  if (
    !Number.isSafeInteger(interval) ||
    interval < 1 ||
    !["day", "week", "month", "year"].includes(unit) ||
    (until && !validDay(until))
  )
    return;
  const monthly = unit === "month" || unit === "year";
  const step = interval * (unit === "year" ? 12 : unit === "week" ? 7 : 1);
  const start = new Date(day);
  const target = new Date(from);
  const distance = monthly
    ? (target.getUTCFullYear() - start.getUTCFullYear()) * 12 +
      target.getUTCMonth() -
      start.getUTCMonth()
    : (target.getTime() - start.getTime()) / dayMs;
  // Include the next date even for sparse series outside the coming week.
  // Bound expansion of malformed or very long overlapping series.
  let emitted = false;
  let n = Math.max(0, Math.floor(distance / step));
  for (let i = 0; i < 16; i++, n++) {
    let date;
    if (monthly) {
      const d = new Date(day);
      d.setUTCMonth(start.getUTCMonth() + n * step + 1, 0);
      d.setUTCDate(Math.min(start.getUTCDate(), d.getUTCDate()));
      date = iso(d.getTime());
    } else date = addDays(day, n * step);
    if (!validDay(date) || (until && date > until)) return;
    if (date < from) continue;
    if (date > through && emitted) return;
    yield date;
    emitted = true;
    if (date >= through) return;
  }
}

export function* calendarRows(value, now) {
  if (value.kind === "reminder") {
    // Only one outstanding slot. A one-off edit replaces its date and text.
    const slot = value.once ?? value;
    const day = value.once ? slot.day : (value.next ?? value.day);
    if (validDay(day))
      yield {
        kind: "reminder",
        day,
        time: clock(slot.time),
        title: text(slot.title),
        body: text(slot.body),
      };
    return;
  }
  if (value.kind !== "event" || !validDay(value.day)) return;
  const endDay = value.endDay ?? value.day;
  if (!validDay(endDay) || endDay < value.day) return;
  const span = (Date.parse(endDay) - Date.parse(value.day)) / dayMs;
  const from = addDays(now.day, -span);
  const endTime = clock(value.endTime);
  for (const day of dates(value.day, value.repeat, from, addDays(now.day, 6))) {
    const last = addDays(day, span);
    if (last === now.day && endTime && endTime <= now.time) {
      const body =
        typeof value.body === "string"
          ? text(laterPlans(value.body, now.day, now.time))
          : undefined;
      if (body) yield { kind: "laterPlan", day: now.day, body };
      continue;
    }
    yield {
      kind: "event",
      day,
      time: clock(value.time),
      endDay: last,
      endTime,
      title: text(value.title),
      body: text(value.body),
    };
  }
}
