import { targetsLocalControl } from '../../kernel/local-control.js';
import { SENSITIVE_PATH_RE } from './permission-paths.js';

interface ShellAssessment {
  rule: 'protected' | 'restricted' | 'outside' | 'shellRead' | 'workspaceWrite' | 'deleteFile' | 'unverifiedShell';
  reason: string;
}

interface ShellSegment {
  text: string;
  pipedFromPrev: boolean;
}

const DANGER_RULES: Array<[RegExp, string]> = [
  [
    /(?<![-\w/])rm\s+(?:[^\n]*\s)?["']?(?:\/(?:\*|\s|$|["'])|\/(?:etc|usr|var|boot|root|bin|sbin|lib|sys|proc|mnt\/[a-z])(?:\/|\*|\s|$|["'])|\/home\/[^/\s"']+(?:\/\*|\/)?(?=\s|$|["'])|\/home\/[^/\s"']+\/kith(?:\/(?:src|workspace(?:\/memory)?))?(?:\/\*|\/)?(?=\s|$|["'])|(?:~|\$\{?HOME\}?)(?:\/\*|\/)?(?=\s|$|["'])|\.\.?(?:\/\*|\/)?(?=\s|$|["'])|\*(?=\s|$|["']))/i,
    '删除系统/关键目录',
  ],
  [/\b(?:shred|wipefs|mkfs(?:\.[a-z0-9]+)?|fdisk|parted)\b|\bdd\s+if=/i, '磁盘/数据不可逆操作'],
  [
    /\bfind\s+["']?(?:\/(?=\s|$|["'])|\/(?:etc|usr|var|boot|root|home)(?:\/[^\s"']*)?(?=\s|$|["'])|~(?:\/[^\s"']*)?(?=\s|$|["'])|\$\{?HOME\}?(?:\/[^\s"']*)?(?=\s|$|["']))[^\n]*\s-(?:delete|exec(?:dir)?\s+(?:rm|shred|unlink)\b)/i,
    '批量删除系统/主目录文件',
  ],
  [
    /\bremove-item\b[^\n]*-(?:recurse|force)\b[^\n]*(?:[a-z]:\\(?:\s|$|\*|windows|users|program\s+files)|~|\$env:userprofile)/i,
    '删除系统/关键目录',
  ],
  [/\b(?:sudo|doas|pkexec)\b|\bsu\s+-/i, '提权操作'],
  [/\bchmod\s+(?:-R\s+)?0*777\b|\bchown\s+-R\b|\b(?:chattr|iptables|ufw|reboot|shutdown|poweroff|halt)\b|\binit\s+[06]\b/i, '系统级变更/关机'],
  [/\bsystemctl\s+(?:--user\s+)?(?:stop|disable|mask|restart|daemon-reload)\b/i, '服务启停操作'],
  [/\bgit(?:[\s_-]+push|\s+(?:-[a-zA-Z]+\s+\S+\s+)*push)\b/i, 'Git 推送远端'],
  [/\bgit\s+(?:-[a-zA-Z]+\s+\S+\s+)*(?:reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|filter-branch|filter-repo)\b/i, 'Git 历史/工作区破坏性操作'],
  [/\bdocker\s+(?:system\s+prune|volume\s+(?:rm|prune))\b|\bdocker\s+compose\s+down\b[^\n]*(?:-v|--volumes)\b/i, '容器数据卷破坏性操作'],
  [/\b(?:drop\s+(?:database|table|schema|index)|truncate\s+table|flushall|flushdb)\b/i, '数据库破坏性操作'],
  [/\bdelete\s+from\b(?![^\n]*\bwhere\b)/i, '无条件删除数据表记录'],
  [/(?<![>=<\-])>>?\s*\/(?:etc|usr|bin|sbin|boot|sys|proc|root)\//i, '写入系统目录'],
  [/\b(?:npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bgh\s+(?:pr\s+merge|release\s+create|repo\s+delete)\b/i, '外部发布/仓库变更'],
];

const HAS_SHELL_REDIRECT = /(?<![>=<\-])>>?\s*\S+/;
const HAS_WATCHDOG_REDIRECT = /(?<![>=<\-])>>?\s*(?:[^\s"'`]*[\\/])?src[\\/]watchdog(?:[\\/]|\b)/i;
const PURE_LOOKUP_CMD_RE = /^(?:which|whereis|type|command\s+-[vV]|uname|id|whoami|pwd|hostname|arch|nproc)\b/i;
const PURE_INSPECTION_CMD_RE = /^(?:e?grep|fgrep|rg|ag|ack|echo|printf|git\s+(?:-[a-zA-Z]+\s+\S+\s+)*(?:log|grep|show|diff|status))\b/i;
const HARMLESS_SUDO_PROBE_RE = /^sudo\s+(?:-n\s+(?:true|-[vl])|-[vlV]|--version|--help)\s*$/i;
const HAS_MUTATION_CMD =
  /\b(?:tee|sed\s+-i|perl\s+-i|mv|cp|rm|rmdir|unlink|shred|chmod|chown|touch|truncate|dd|install|ln|writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|write_bytes|rename(?:Sync)?|copyFile(?:Sync)?)\b|\bopen\([^)]*['"][wax+]/i;

function splitShellSegments(input: string): ShellSegment[] {
  const out: ShellSegment[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let pipedFromPrev = false;
  const push = (nextPiped: boolean) => {
    const text = cur.trim();
    if (text) out.push({ text, pipedFromPrev });
    cur = '';
    pipedFromPrev = nextPiped;
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < input.length) {
        cur += input[i + 1];
        i += 1;
      } else if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      cur += ch + input[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      push(false);
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      push(false);
      continue;
    }
    if (ch === '|') {
      push(true);
      continue;
    }
    cur += ch;
  }
  push(false);
  return out;
}

function stripQuoted(seg: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < seg.length) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += '""';
      continue;
    }
    out += ch;
  }
  return out;
}

function stripEnvPrefix(seg: string): string {
  return seg.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'[^']*'|\S*)\s+)+/, '');
}

function stripSafeRedirects(text: string): string {
  return text
    .replace(/(?<!>)\d*>\s*\/dev\/null(?=$|[\s;|&)])/g, '')
    .replace(/(?:^|(?<=\s))\d*>&\d+(?=$|[\s;|&)])/g, '');
}

export function classifyDangerousShellCommand(fullCommand: string): ShellAssessment | null {
  let danger: string | undefined;
  if (targetsLocalControl(fullCommand) || /\b(?:npm\s+(?:run(?:-script)?\s+)?pair|pair-web\.mjs|web-sessions\.js|wsl_proxy_bridge\.py|wsl-cdp-bridge)\b/i.test(fullCommand)) {
    return { rule: 'protected', reason: '禁止直接访问本机管理端或浏览器调试端' };
  }
  const cmdForMutation = stripSafeRedirects(fullCommand);
  let prevHead = '';
  for (const seg of splitShellSegments(fullCommand)) {
    const head = stripEnvPrefix(seg.text);
    const unquoted = stripQuoted(seg.text);
    const hasSubshell = seg.text.includes('$(') || seg.text.includes('`');
    const hasFileRedirect = HAS_SHELL_REDIRECT.test(stripSafeRedirects(unquoted));
    const headClean = stripSafeRedirects(head).trim();
    const isPureLookup = !hasSubshell && !hasFileRedirect && PURE_LOOKUP_CMD_RE.test(headClean);
    const isHarmlessSudoProbe = !hasSubshell && !hasFileRedirect && HARMLESS_SUDO_PROBE_RE.test(headClean);
    const isPureInspection =
      isPureLookup ||
      isHarmlessSudoProbe ||
      (!hasSubshell && !hasFileRedirect && PURE_INSPECTION_CMD_RE.test(headClean));
    if (seg.pipedFromPrev && /^(?:curl|wget)\b/i.test(prevHead) && /^(?:sudo\s+)?(?:ba|z|da)?sh\b/i.test(head)) {
      danger ??= '远程脚本管道直接执行';
    }
    const checkText = isPureInspection ? unquoted : seg.text;
    if (!isPureLookup && !isHarmlessSudoProbe) {
      for (const [re, reason] of DANGER_RULES) {
        if (re.test(checkText)) danger ??= reason;
      }
    }
    const withoutExclude = seg.text.replace(/--exclude(?:-dir)?=(?:"[^"]*"|'[^']*'|\S+)/gi, '');
    if (SENSITIVE_PATH_RE.test(withoutExclude)) {
      return { rule: 'protected', reason: '访问敏感凭据/系统认证文件' };
    }
    if (
      !isPureInspection &&
      /(?:^|[\\/\s])src[\\/]watchdog(?:[\\/]|\b)/i.test(checkText) &&
      (HAS_MUTATION_CMD.test(cmdForMutation) ||
        HAS_SHELL_REDIRECT.test(stripQuoted(cmdForMutation)) ||
        HAS_WATCHDOG_REDIRECT.test(cmdForMutation))
    ) {
      return { rule: 'protected', reason: '涉及 watchdog 受保护目录' };
    }
    prevHead = head;
  }
  return danger ? { rule: 'restricted', reason: danger } : null;
}

export function isNativeShell(name: string): boolean {
  return /^(?:run_command|run_shell(?:_command)?|shell(?:_command)?|bash|exec_command|execute_command|terminal)$/i.test(name.trim());
}

const READ_ONLY_SHELL_TOOLS = new Set([
  'arch', 'cat', 'df', 'du', 'find', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'head',
  'id', 'ls', 'nproc', 'pwd', 'sort', 'stat', 'tail', 'type', 'uname', 'wc', 'whereis', 'which', 'whoami', 'true', 'false',
]);
const LOCAL_WRITE_TOOLS = new Set(['cp', 'mkdir', 'mv', 'rm', 'rmdir', 'touch']);

// Match the complete names-only probe, never grant env or cut in isolation.
const ENV_NAME_PROBE = /^(?:ls -la (sandbox\/workstreams\/[a-z0-9_-]+\/?) && )?env \| grep -i -E '[a-zA-Z][a-zA-Z0-9_]*(?:\|[a-zA-Z][a-zA-Z0-9_]*)*' \| cut -d= -f1$/;

// Command profiles describe verifiable operations. Unknown programs never inherit
// a grant from a matching word, interpreter, URL, task title or script filename.
const INSPECTIONS = [
  /^(?:date|hostname|uniq|docker ps|ffprobe -version)$/,
  /^date (?:-u )?\+[%\w.:-]+$/,
  /^jq (?:-r )?'\.[\w.]*' [\w./-]+$/,
];
const MUTATION = /^(?:kill(?:all)?\s|pkill (?!-f\b)|(?:\S+\s+)(?:install|publish|copy|upload|delete|remove|deploy|start|stop|restart)\b|(?:curl|wget)\b.*\s(?:-[XdTFoO]|--(?:data|upload|form|request|output|post|method)))/;
const UNSAFE_OPTION = /^(?:-(?:exec(?:dir)?|ok(?:dir)?|delete|fprint[fl]?|fls)\b|--(?:pre|hostname-bin|output|files0-from|compress-program|ext-diff|textconv|exec-path)\b|-o)/;
const READ: ShellAssessment = { rule: 'shellRead', reason: '只读命令' };
const WRITE: ShellAssessment = { rule: 'workspaceWrite', reason: '工作区内文件变更' };
const UNKNOWN: ShellAssessment = { rule: 'unverifiedShell', reason: '无法验证命令的全部副作用' };

function classifySegment(text: string, allowsWrite: (target: string) => boolean): ShellAssessment {
  const clean = stripSafeRedirects(text).trim();
  if (MUTATION.test(clean)) return { rule: 'restricted', reason: '修改系统、进程或外部资源' };
  if (HARMLESS_SUDO_PROBE_RE.test(clean) || /^echo\s+"PATH=\$PATH"$/.test(clean)) return READ;
  if (!clean || /[<>&(){}\\]/.test(stripQuoted(clean)) || /[$\x60]/.test(clean)) {
    return UNKNOWN;
  }
  if (INSPECTIONS.some(pattern => pattern.test(clean))) return READ;
  const words = clean.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
  if (words.join(' ') !== clean.replace(/\s+/g, ' ') && words.some(word => /['"]/.test(word))) {
    return UNKNOWN;
  }
  const tool = words[0] ?? '';
  const args = words.slice(1).map(arg => arg.replace(/^(['"])(.*)\1$/, '$2'));
  if (/^command\s+-[vV]\s+[\w.-]+(?:\s+[\w.-]+)*$/.test(clean)) return READ;
  if (/^sw_vers(?: +-(?:productVersion|buildVersion|productName))?$/.test(clean)) return READ;
  if (/^sysctl +-n +(?:machdep\.cpu\.brand_string|hw\.(?:memsize|ncpu|optional\.arm64))$/.test(clean)) return READ;
  if (tool === 'echo' || tool === 'printf') return READ;
  if (tool === 'git' && /^(?:status|log|show|diff|rev-parse|ls-files)$/.test(args[0] ?? '') &&
      !args.some(arg => UNSAFE_OPTION.test(arg) || arg === '-c')) return READ;
  if (READ_ONLY_SHELL_TOOLS.has(tool) && !args.some(arg => UNSAFE_OPTION.test(arg) || (!arg.startsWith('-') && /[?*[\]]/.test(arg)))) return READ;
  if (LOCAL_WRITE_TOOLS.has(tool)) {
    const paths = args.filter(arg => !arg.startsWith('-'));
    const knownOptions = args.filter(arg => arg.startsWith('-')).every(arg => /^-(?:[afinpRrv]+|-)$/.test(arg));
    if (!knownOptions || !paths.length || !paths.every(target => !/[?*[\]]/.test(target) && allowsWrite(target))) {
      return { rule: 'outside', reason: '修改工作区外或无法确认位置的文件' };
    }
    return WRITE;
  }
  return UNKNOWN;
}

export function classifyHostShellBoundary(command: string, allowsWrite: (target: string) => boolean, fullWorkstream = false): ShellAssessment[] {
  const probe = fullWorkstream && ENV_NAME_PROBE.exec(command.trim());
  if (probe && (!probe[1] || allowsWrite(probe[1]))) return [READ];
  const segments = splitShellSegments(command);
  return segments.length ? segments.flatMap(({ text }) => {
    const row = classifySegment(text, allowsWrite);
    return row.rule === 'workspaceWrite' && /^(?:rm|rmdir)(?:\s|$)/.test(stripSafeRedirects(text).trim())
      ? [row, { rule: 'deleteFile' as const, reason: '删除本次工作区文件' }] : [row];
  }) : [UNKNOWN];
}
