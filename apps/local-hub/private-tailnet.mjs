import childProcess from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { tailnetIPv4 } from './tailnet-view.mjs';

const executable = 'C:\\Program Files\\Tailscale\\tailscale.exe';
const daemonSocket = '\\\\.\\pipe\\ProtectedPrefix\\Administrators\\Tailscale\\tailscaled';
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
export const hubHostname = new RegExp(`^(?:${label}\\.){2,}ts\\.net$`, 'u');
export const validTailnetLogin = value => typeof value === 'string' && /^[!-~]{1,254}$/u.test(value) && !value.includes(',');
export const validTailnetUserID = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/u.test(value);

async function daemonCommand(args, help = false) {
  if (process.platform !== 'win32') throw new Error('Private Tailnet ingress requires Windows on LLM-01');
  // Pin both the binary and the administrator-protected daemon pipe. Inherit
  // no Tailscale overrides or HTTP proxy settings from the launch environment.
  return new Promise((resolve, reject) => {
    childProcess.execFile(executable, ['--socket', daemonSocket, ...args], {
      env: { SystemRoot: process.env.SystemRoot }, windowsHide: true,
      timeout: 2000, maxBuffer: 128 * 1024, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve(help ? stdout + stderr : stdout);
    });
  });
}

function identityFromWhoIs(output, address) {
  // Tailscale uses int64 user IDs. Compare their original decimal digits.
  const who = JSON.parse(output, (key, value, context) => {
    if (key === 'User' || key === 'ID') return typeof value === 'number' ? context.source : null;
    return value;
  });
  const { Node: node, UserProfile: profile } = who ?? {};
  if (!Array.isArray(node?.Addresses) || !node.Addresses.includes(`${address}/32`) ||
      (node.Tags != null && (!Array.isArray(node.Tags) || node.Tags.length !== 0)) ||
      !validTailnetLogin(profile?.LoginName) || !validTailnetUserID(profile.ID) || node.User !== profile.ID) return null;
  return { login: profile.LoginName, userID: profile.ID };
}

// Call only after the OS has independently authenticated the arrival interface.
// The daemon can resolve an IP even when the TCP packet did not arrive via Tailscale.
export function createTailnetPeerLookup(localAddress) {
  if (!tailnetIPv4(localAddress)) throw new TypeError('Select the LLM-01 Tailnet IPv4 address');
  let pending = 0;
  return async socket => {
    const { remoteAddress, remotePort } = socket;
    if (socket.destroyed || socket.encrypted !== true || socket.localAddress !== localAddress ||
        remoteAddress === localAddress || !tailnetIPv4(remoteAddress) ||
        !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535 || pending >= 8) return null;
    pending += 1;
    try {
      const output = await daemonCommand(['whois', '--json', `${remoteAddress}:${remotePort}`]);
      return socket.destroyed ? null : identityFromWhoIs(output, remoteAddress);
    } catch {
      return null;
    } finally {
      pending -= 1;
    }
  };
}

export async function checkPrivateTailnet(address, hostname) {
  if (!tailnetIPv4(address) || typeof hostname !== 'string' || hostname.length > 253 || !hubHostname.test(hostname)) {
    throw new Error('Specify the selected Tailnet IPv4 and exact .ts.net certificate hostname');
  }
  let status;
  let help;
  try {
    status = JSON.parse(await daemonCommand(['status', '--json', '--peers=false']));
    help = await daemonCommand(['whois', '--help'], true);
  } catch {
    throw new Error('Could not verify the installed Tailscale CLI and protected Windows daemon');
  }
  const assigned = Object.values(networkInterfaces()).flat().some(entry => entry.address === address);
  if (status?.BackendState !== 'Running' || !Array.isArray(status.TailscaleIPs) || !status.TailscaleIPs.includes(address) ||
      !Array.isArray(status.CertDomains) || !status.CertDomains.includes(hostname) || !assigned ||
      !help.includes('--json') || !help.includes('ip[:port]')) {
    throw new Error('Tailscale must be Running with the selected IPv4, CertDomain and JSON WhoIs ip:port support');
  }
}

export function refuseUnverifiedPrivateTailnetStart() {
  throw new Error('Private Tailnet startup blocked before bind. Verify and enforce Windows WFP TCP arrival-interface isolation for the selected IPv4 and port. See docs/runbooks/private-tailnet-ingress.md.');
}
