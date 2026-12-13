import { PUBLIC_BLOG_URL } from '../contracts/public-blog.js';
interface ShellSegment {
  text: string;
  pipedFromPrev: boolean;
}

export const SENSITIVE_PATH_RE =
  /(?:^|[\s"'/:\\])(?:\.ssh[\\/](?:id_[^\\/\s]+|authorized_keys|config)\b|secrets\.env\b|\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'/:\\])|auth-profiles(?:[\\/]|$)|antigravity-oauth-token\b|oauth_creds\.json\b|application_default_credentials\.json\b|rclone\.conf\b|colab-cli[\\/]sessions\.json\b|huggingface[\\/](?:stored_tokens|token)\b|\.credentials\.json\b|\.aws[\\/](?:credentials|config)\b|\.git-credentials\b|\.netrc\b|\.npmrc\b|\.pypirc\b|\.docker[\\/]config\.json\b|gh[\\/]hosts\.yml\b|\.kube[\\/]config\b|kith\.db(?:-(?:wal|shm))?\b|\/etc\/(?:shadow|sudoers)\b)/i;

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

export function classifyDangerousShellCommand(fullCommand: string): string | null {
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
      return '远程脚本管道直接执行';
    }
    const checkText = isPureInspection ? unquoted : seg.text;
    if (!isPureLookup && !isHarmlessSudoProbe) {
      for (const [re, reason] of DANGER_RULES) {
        if (re.test(checkText)) return reason;
      }
    }
    const withoutExclude = seg.text.replace(/--exclude(?:-dir)?=(?:"[^"]*"|'[^']*'|\S+)/gi, '');
    if (SENSITIVE_PATH_RE.test(withoutExclude)) {
      return '访问敏感凭据/系统认证文件';
    }
    if (
      !isPureInspection &&
      /(?:^|[\\/\s])src[\\/]watchdog(?:[\\/]|\b)/i.test(checkText) &&
      (HAS_MUTATION_CMD.test(cmdForMutation) ||
        HAS_SHELL_REDIRECT.test(stripQuoted(cmdForMutation)) ||
        HAS_WATCHDOG_REDIRECT.test(cmdForMutation))
    ) {
      return '涉及 watchdog 受保护目录';
    }
    prevHead = head;
  }
  return null;
}


export const DYNAMIC_SHELL = '需确认包含动态求值或重定向的 Shell 命令';
export const UNKNOWN_SHELL = '需确认无法验证副作用的 Shell 命令';

export function isNativeShell(name: string): boolean {
  return /^(?:run_command|run_shell(?:_command)?|shell(?:_command)?|bash|exec_command|execute_command|terminal)$/i.test(name.trim());
}

const READ_ONLY_SHELL_TOOLS = new Set([
  'arch', 'cat', 'df', 'du', 'find', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'head', 'hostname',
  'id', 'ls', 'nproc', 'pwd', 'sort', 'stat', 'tail', 'type', 'uname', 'uniq', 'wc', 'whereis', 'which', 'whoami', 'true', 'false',
]);
const LOCAL_WRITE_TOOLS = new Set(['cp', 'mkdir', 'mv', 'rm', 'rmdir', 'touch']);

// Match the complete names-only probe, never grant env or cut in isolation.
const ENV_NAME_PROBE = /^(?:ls -la (sandbox\/workstreams\/[a-z0-9_-]+\/?) && )?env \| grep -i -E '[a-zA-Z][a-zA-Z0-9_]*(?:\|[a-zA-Z][a-zA-Z0-9_]*)*' \| cut -d= -f1$/;

export function classifyHostShellBoundary(command: string, allowsWrite: (target: string) => boolean, fullWorkstream = false): string | null {
  const probe = fullWorkstream && ENV_NAME_PROBE.exec(command.trim());
  if (probe && (!probe[1] || allowsWrite(probe[1]))) return null;
  for (const { text } of splitShellSegments(command)) {
    const clean = stripSafeRedirects(text).trim();
    if (!clean || HARMLESS_SUDO_PROBE_RE.test(clean) || /^echo\s+"PATH=\$PATH"$/.test(clean)) continue;
    if (/[<>&(){}]/.test(stripQuoted(clean)) || /[$`]/.test(clean)) return DYNAMIC_SHELL;
    const words = clean.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
    const tool = words[0]?.toLowerCase() ?? '';
    const args = words.slice(1);
    if (/^command\s+-[vV]\s+[\w.-]+(?:\s+[\w.-]+)*$/.test(clean)) continue;
    if (tool === 'echo' || tool === 'printf') continue;
    if (tool === 'git' && /^(?:status|log|show|diff|rev-parse|ls-files)$/.test(args[0] ?? '') &&
        !args.some((arg) => /^(?:--(?:ext-diff|textconv|output|exec-path)\b|-c$)/.test(arg))) continue;
    if (READ_ONLY_SHELL_TOOLS.has(tool) &&
        !args.some((arg) => /^(?:-(?:exec(?:dir)?|ok(?:dir)?|delete|fprint[fl]?|fls)|--(?:pre|hostname-bin|output|files0-from)|-o)(?:=|$)/.test(arg))) continue;
    if (LOCAL_WRITE_TOOLS.has(tool)) {
      const paths = args.filter((arg) => !arg.startsWith('-')).map((arg) => arg.replace(/^(['"])(.*)\1$/, '$2'));
      const knownOptions = args.filter((arg) => arg.startsWith('-')).every((arg) => /^-(?:[afinpRrv]+|-)$/.test(arg));
      if (knownOptions && paths.length && paths.every((target) => !/[?*[\]]/.test(target) && allowsWrite(target))) continue;
      return '修改工作区外或无法确认位置的文件';
    }
    return UNKNOWN_SHELL;
  }
  return null;
}

// This heuristic may only refuse a script, never authorize it or execute any part of it.
export function isPublicBlogFetch(command: string): boolean {
  if (!/^(?:python3?\s+-c\s+[\s\S]*?(?:urllib\.request|requests\.get)|curl\b|wget\b)/.test(command.trim())) return false;
  if (/\b(?:POST|PUT|PATCH|DELETE|requests\.post|data\s*=)|\s(?:-[XdTF]|--(?:data|upload|form|request))/.test(command)) return false;
  const urls = command.match(/https?:\/\/[^\s'"\x60]+/g);
  return !!urls && urls.every(url => PUBLIC_BLOG_URL.test(url));
}
