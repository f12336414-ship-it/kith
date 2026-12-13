import path from 'node:path';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';

if (!process.stdout.isTTY || !process.stdin.isTTY) {
  throw new Error('请在本机交互式终端中运行配对命令');
}
const workspace = path.resolve(process.env.KITH_WORKSPACE_DIR || 'workspace');
const code = new WebSessions(workspace).issue();
console.log('Kith 本机配对码（5 分钟内有效，仅使用一次）\n' + code);
