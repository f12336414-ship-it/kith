import { CdpSessionClient } from './cdp-session.js';

export async function verifyProfile(response: Response, directory: string): Promise<boolean> {
  const { webSocketDebuggerUrl } = await response.json() as { webSocketDebuggerUrl: string };
  const debuggerPath = new URL(webSocketDebuggerUrl).pathname;
  if (!debuggerPath.startsWith('/devtools/browser/')) return false;
  const client = await CdpSessionClient.connect(new URL(response.url).origin.replace('http:', 'ws:') + debuggerPath);
  try {
    const result = await client.send('Browser.getBrowserCommandLine') as { arguments: string[] };
    return result.arguments.includes('--user-data-dir=' + directory);
  } finally { client.close(); }
}
