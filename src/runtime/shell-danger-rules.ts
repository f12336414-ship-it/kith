interface ShellSegment {
  text: string;
  pipedFromPrev: boolean;
}

export const SENSITIVE_PATH_RE =
  /(?:^|[\s"'/:\\])(?:\.ssh[\\/](?:id_[^\\/\s]+|authorized_keys|config)\b|secrets\.env\b|\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'/:\\])|auth-profiles(?:[\\/]|$)|antigravity-oauth-token\b|oauth_creds\.json\b|\.credentials\.json\b|\.aws[\\/](?:credentials|config)\b|\.git-credentials\b|\.netrc\b|\.npmrc\b|\.pypirc\b|\.docker[\\/]config\.json\b|gh[\\/]hosts\.yml\b|\.kube[\\/]config\b|kith\.db(?:-(?:wal|shm))?\b|\/etc\/(?:shadow|sudoers)\b)/i;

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
