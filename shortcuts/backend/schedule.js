import { byDevice, duration, units } from './model.js';

export function validZone(zone) {
  return typeof zone?.name === 'string' && zone.name.length > 0 && zone.name.length <= 128 &&
    Array.isArray(zone.offsets) && zone.offsets.length > 0 && zone.offsets.every((entry, i) =>
      Array.isArray(entry) && Number.isSafeInteger(entry[0]) && Number.isInteger(entry[1]) &&
      Math.abs(entry[1]) <= 1440 && (!i || entry[0] > zone.offsets[i - 1][0]));
}

function offsetAt(zone, time) {
  let value = zone.offsets[0][1];
  for (const [at, offset] of zone.offsets) {
    if (at > time) break;
    value = offset;
  }
  return value * units.minutes;
}

// Interpret a wall clock once on fall-back days. In a spring gap, advance by the gap.
function fromWall(zone, wall) {
  const before = offsetAt(zone, wall - units.days);
  const after = offsetAt(zone, wall + units.days);
  const first = wall - before;
  return offsetAt(zone, first) === before || offsetAt(zone, wall - after) !== after
    ? first : wall - after;
}

export function nextTime(t, zone, now, previous) {
  if (t.type === 'interval') {
    const period = duration(t);
    return previous ? previous + (Math.floor((now - previous) / period) + 1) * period : now + period;
  }
  const [hour, minute] = t.at.split(':').map(Number);
  const today = Math.floor((now + offsetAt(zone, now)) / units.days);
  for (let day = today; day <= today + 7; day++) {
    if (t.type === 'weekly' && !t.days.includes((day + 4) % 7)) continue;
    const at = fromWall(zone, day * units.days + hour * units.hours + minute * units.minutes);
    if (at > now) return at;
  }
}

export function schedule(config, zone, devices, previous) {
  if (config.paused) return [];
  return config.triggers.map((trigger, i) => {
    const old = previous?.schedule[i];
    if (old && previous.zone?.name === zone?.name &&
        JSON.stringify(previous.config.triggers[i]) === JSON.stringify(trigger)) return old;
    if (!byDevice(trigger)) return { due: nextTime(trigger, zone, Date.now()) };
    return { online: devices.find(d => d.id === trigger.device)?.online };
  });
}

export function nextDue(item, scheduledOnly = false) {
  let next = null;
  for (const [i, state] of item.schedule.entries()) {
    if (scheduledOnly && byDevice(item.config.triggers[i])) continue;
    if (state.due && (!next || state.due < next)) next = state.due;
  }
  return next;
}

// Return at most one catch-up run even if several schedules are overdue.
export function advance(item, devices, start, now) {
  let reason;
  const schedule = item.schedule.map((state, i) => {
    const t = item.config.triggers[i];
    if (!byDevice(t)) {
      if (state.due > now) return state;
      reason ||= { type: t.type, at: state.due };
      return { due: nextTime(t, item.zone, now, state.due) };
    }
    const online = devices.find(d => d.id === t.device)?.online;
    if (start || online === undefined || state.online === undefined || state.online === online) {
      return { online };
    }
    if (!state.due) return { ...state, due: now + 30000 };
    if (now < state.due) return state;
    if (online === (t.type === 'online')) reason ||= { type: t.type, device: t.device };
    return { online };
  });
  return { schedule, reason };
}
