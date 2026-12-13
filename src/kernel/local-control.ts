import { PROFILE_PORT_END, PROFILE_PORT_START } from '../contracts/browser-profiles.js';

function protectedPort(port: number): boolean {
  return (port >= PROFILE_PORT_START && port <= PROFILE_PORT_END) ||
    [3190, 9222, 9223, Number(process.env.KITH_PORT), Number(process.env.KITH_BROWSER_CDP_PORT),
      Number(process.env.KITH_BROWSER_WIN_CDP_PORT)].includes(port);
}

// Match literal endpoints before any permission preset. URL normalizes numeric IPv4 and IPv6 aliases.
export function targetsLocalControl(input: string): boolean {
  for (const match of input.matchAll(/(?:^|[^\w.-])(\[[\da-f:%.]+\]|[a-z\d._-]+):(\d{1,5})\b/gi)) {
    if (!protectedPort(Number(match[2]))) continue;
    try {
      const host = new URL('http://' + match[1]).hostname.replace(/\.$/, '');
      if (/^(?:127\.|0\.0\.0\.0$|(?:.*\.)?localhost$|\[::(?:1|ffff:7f[0-9a-f]{2}:\w+)?\]$|host\.docker\.internal$)/i.test(host)) return true;
    } catch { /* Not a network address. */ }
  }
  return false;
}
