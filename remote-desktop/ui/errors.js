// Messages for failed and ended connections, shared by VNC and RDP.

import { ErrorCode } from '/sdk/nodi.js';

export function classifyOpenError(err, conn, deviceName, service) {
  const code = err?.code;
  const msg = typeof err?.message === 'string' ? err.message.toLowerCase() : '';
  const where = deviceName || conn.device;
  const target = `${conn.host}:${conn.port}`;

  switch (code) {
    case ErrorCode.SYSTEM_ACCESS_OFF:
      return `System access is off on ${where}. Turn it on there to connect.`;
    case ErrorCode.LOGIN_REQUIRED:
      return err.message || `Admin login is required on ${where}.`;
    case ErrorCode.DENIED:
    case ErrorCode.CANCELED:
      return 'Sign in as admin to connect.';
    case ErrorCode.TIMEOUT:
      return `Connection to ${target} timed out. Check that the host is reachable and the ${service} service is running.`;
    case ErrorCode.NOT_FOUND:
      if (msg.includes('host not found')) {
        return `Could not find host ${conn.host}. Check the address and try again.`;
      }
      return `Remote Desktop is not available on ${where}.`;
    case ErrorCode.INVALID_INPUT:
    case ErrorCode.BAD_REQUEST:
      return 'Check the host and port settings.';
    case ErrorCode.UNAVAILABLE:
      if (msg.includes('connection refused')) {
        return `Connection refused by ${target}. Check that the ${service} server is running.`;
      }
      if (msg.includes('host unreachable')) {
        return `Could not reach ${conn.host} from ${where}. Check the network and address.`;
      }
      if (msg.includes('could not connect')) {
        return `Could not connect to ${target} from ${where}. Check the address and port.`;
      }
      return `Could not reach ${where}. Check that the device is online.`;
    case ErrorCode.UPGRADING:
      return `${where} is upgrading Nodi. Try again shortly.`;
    case ErrorCode.BUSY:
      return `${where} is busy. Try again in a moment.`;
    default:
      return `Could not connect to ${target}.`;
  }
}

/** Says how the connection to the device or the server ended, or returns null when it did not. */
export function classifyChannelEnd(channel, connected, deviceName) {
  const err = channel?.lastError;
  if (err?.code) {
    switch (err.code) {
      case ErrorCode.FAILED:
        return { kind: 'lost', message: 'The connection to the remote server was reset.' };
      case ErrorCode.UNAVAILABLE:
        return { kind: 'lost', message: `Connection lost. Check that ${deviceName || 'the device'} is online.` };
      case ErrorCode.UPGRADING:
        return { kind: 'lost', message: 'Connection closed while Nodi was upgrading.' };
      case ErrorCode.SYSTEM_ACCESS_OFF:
        return { kind: 'lost', message: `System access was turned off on ${deviceName || 'the device'}.` };
      case ErrorCode.CANCELED:
        return { kind: 'lost', message: 'Connection closed.' };
      default:
        return { kind: 'lost', message: 'Connection lost.' };
    }
  }
  if (channel?.remoteClosed) {
    return {
      kind: 'lost',
      message: connected
        ? 'The remote server closed the connection.'
        : 'The remote server closed the connection before completing setup.',
    };
  }
  return null;
}
