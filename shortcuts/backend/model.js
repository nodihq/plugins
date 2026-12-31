export const steps = {
  command: 'Run a command', copy: 'Copy files', notify: 'Send a notification', wait: 'Wait',
};
export const triggers = {
  daily: 'Daily', weekly: 'Weekly', interval: 'Every', online: 'Device comes online', offline: 'Device goes offline',
};
export const groups = { main: 'Steps', success: 'When it succeeds', failure: 'When it fails' };
export const units = { seconds: 1000, minutes: 60000, hours: 3600000, days: 86400000 };
export const duration = item => item.amount * units[item.unit];
export const calendar = trigger => ['daily', 'weekly'].includes(trigger.type);
export const byDevice = trigger => ['online', 'offline'].includes(trigger.type);
const filled = value => typeof value === 'string' && !!value.trim() && !value.includes('\0');
const template = /\{\{(output|error|shortcut)\}\}/;

export function validate(config, host) {
  if (!filled(config?.name)) return 'Enter a shortcut name.';
  if (!filled(host)) return 'Choose where to run the shortcut.';
  if (typeof config.paused !== 'boolean' || !Array.isArray(config.triggers)) return 'Invalid shortcut.';
  for (const t of config.triggers) {
    if (typeof t?.type !== 'string' || !Object.hasOwn(triggers, t.type)) return 'Choose a trigger.';
    if (byDevice(t)) {
      if (!filled(t.device) || t.device === host) return 'Choose another device for this trigger.';
    } else if (t.type === 'interval') {
      if (!['minutes', 'hours', 'days'].includes(t.unit) || !Number.isSafeInteger(t.amount) ||
          t.amount < 1 || duration(t) + Date.now() > 253402300799999) return 'Enter an interval of at least one minute.';
    } else {
      if (typeof t.at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.at)) return 'Choose a time.';
      if (t.type === 'weekly' && (!Array.isArray(t.days) || !t.days.length ||
        !t.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6))) return 'Choose at least one day.';
    }
  }
  if (!config.main?.length) return 'Add a step.';
  for (const group of Object.keys(groups)) {
    if (!Array.isArray(config[group])) return 'Invalid steps.';
    for (const s of config[group]) {
      if (typeof s?.type !== 'string' || !Object.hasOwn(steps, s.type)) return 'Choose an action.';
      if (s.type === 'command') {
        if (!filled(s.device) || !filled(s.command)) return 'Choose a device and enter a command.';
        if (template.test(s.command)) return 'Placeholders only work in notifications.';
      } else if (s.type === 'copy') {
        for (const side of [s.from, s.to]) {
          if (!filled(side?.device) || !filled(side.path)) return 'Choose a source and destination.';
          if (template.test(side.path)) return 'Placeholders only work in notifications.';
        }
        if (typeof s.replace !== 'boolean') return 'Choose how to handle existing files.';
      } else if (s.type === 'notify') {
        if (!['nodi', 'notify'].includes(s.via)) return 'Choose how to send the notification.';
        if (s.via === 'notify' && (!filled(s.device) || typeof s.channel !== 'string' ||
            (s.channel && !/^[a-z0-9-]{1,64}$/.test(s.channel))))
          return 'Choose a notification device and channel.';
        if (!filled(s.title) || /[\r\n]/.test(s.title) || typeof s.text !== 'string') return 'Enter a notification title.';
      } else if (!['seconds', 'minutes', 'hours'].includes(s.unit) || !Number.isSafeInteger(s.amount) ||
                 s.amount < 1 || duration(s) > units.days) return 'Enter a wait of 1 second to 24 hours.';
    }
  }
}

export function createErrors(ErrorCode) {
  function errorText(error) {
    switch (error.code) {
      case ErrorCode.DENIED: return 'Permission denied.';
      case ErrorCode.LOGIN_REQUIRED: return error.message || 'Admin login required on the device running this shortcut.';
      case ErrorCode.SYSTEM_ACCESS_OFF: return 'System access is off on this device.';
      case ErrorCode.TIMEOUT: return 'The device did not respond in time.';
      case ErrorCode.UNAVAILABLE: return 'Could not reach the device.';
      case ErrorCode.BUSY: return 'The device is busy.';
      case ErrorCode.NOT_FOUND: return 'The file or folder could not be found.';
      case ErrorCode.INVALID_INPUT: return 'Check the path and try again.';
      case ErrorCode.CANCELED: return 'The request was canceled.';
      case ErrorCode.TOO_LARGE: return 'There is too much data to save.';
      default: return error.code ? 'The operation failed.' : error.message;
    }
  }

  function notifyError(error) {
    if (error.code === ErrorCode.DENIED) return 'Enable Notify and check access on the selected device.';
    if (error.code === ErrorCode.NOT_FOUND) return 'Notify is unavailable on this system.';
    if (error.code === ErrorCode.UNAVAILABLE) return 'The notification device is offline or unreachable.';
    return errorText(error);
  }

  return { errorText, notifyError };
}

export function join(folder, name) {
  const sep = folder.startsWith('/') ? '/' : '\\';
  return folder + (folder.endsWith(sep) ? '' : sep) + name;
}
