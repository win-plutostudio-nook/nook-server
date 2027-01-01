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

// A finished event isn't evidence of unfinished work. Retain only clauses
// with a later clock time, never the event title or an untimed recap.
function laterPlans(body, today, now) {
  const clock =
    /(?:^|[^\d:：])(?:(上午|早上|下午|晚上|中午)\s*)?([01]?\d|2[0-3])(?:[:：]([0-5]\d)(?!\d)|[点時时](半|[0-5]?\d分?)?|(?=\s*(?:am|pm)\b))(?:\s*(am|pm)\b)?/i;
  const notes = [];
  for (const part of body.split(
    /[\n。！？；;]|[.!?](?=\s|$)|[，,](?=[^，,。；;\n\d]{0,30}\d{1,2}(?:[:：点時时]|\s*(?:am|pm)\b))/i,
  )) {
    const clause = part.trim();
    if (
      /昨天|昨日|明天|明日|后天|次日|下周|\b(yesterday|tomorrow|next week)\b/i.test(
        clause,
      )
    )
      continue;
    // A range like 11:30-12:00 contains no calendar date.
    const date =
      /(?:^|[^\d:：])(?:(\d{4})[-/.年])?(\d{1,2})[-/月](\d{1,2})日?(?![\d:：])/.exec(
        clause,
      );
    if (
      date &&
      [
        date[1] || today.slice(0, 4),
        date[2].padStart(2, "0"),
        date[3].padStart(2, "0"),
      ].join("-") !== today
    )
      continue;
    // Normalize the hour only for comparison. Preserve the original wording.
    const normalized = clause.replace(
      /(?:二十[一二三]?|十[一二三四五六七八九]?|[一二两三四五六七八九])(?=点)/g,
      (hour) => {
        const digits = "零一二三四五六七八九";
        const [tens, units] = hour.replace("两", "二").split("十");
        return String(
          units === undefined
            ? digits.indexOf(tens)
            : 10 * digits.indexOf(tens || "一") + digits.indexOf(units),
        );
      },
    );
    const match = clock.exec(normalized);
    if (!match) continue;
    const [, period, h, m, zh, suffix] = match;
    let hour = Number(h);
    if (
      hour < 12 &&
      (suffix?.toLowerCase() === "pm" || /下午|晚上|中午/.test(period))
    )
      hour += 12;
    if (
      hour === 12 &&
      (suffix?.toLowerCase() === "am" || period === "上午" || period === "早上")
    )
      hour = 0;
    const minute =
      m ??
      (zh === "半" ? "30" : (zh?.replace("分", "") || "0").padStart(2, "0"));
    if (String(hour).padStart(2, "0") + ":" + minute > now) notes.push(clause);
  }
  return notes.join("\n");
}
