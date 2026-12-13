// Platform names, hosts, and browser requirements share one vocabulary.
const browsers = [
  ['博客园', 'cnblogs', 'cnblogs.com'], ['CSDN', 'csdn.net'], ['稀土掘金', 'juejin.cn', 'juejin', '掘金'],
  ['X', 'twitter', 'twitter.com', 'x.com'], ['抖音', 'douyin.com', 'douyin'], ['知乎', 'zhihu', 'zhihu.com'],
  ['微博', 'weibo', 'weibo.com'], ['小红书', 'xiaohongshu', 'xiaohongshu.com'], ['哔哩哔哩', 'bilibili', 'bilibili.com'],
  ['github', 'github.com'], ['gitee', 'gitee.com'], ['youtube', 'youtube.com'], ['reddit', 'reddit.com'],
  ['web', '网页', '浏览器', 'browser'],
];
const aliases = new Map(browsers.flatMap(group => group.map(name => [name.toLowerCase(), group[0]] as const)));

export function platformName(name: string): string {
  return aliases.get(name.trim().toLowerCase()) ?? name.trim();
}

export function hostPlatform(host: string): string | undefined {
  for (const [suffix, name] of aliases) {
    if (suffix.includes('.') && (host === suffix || host.endsWith('.' + suffix))) return name;
  }
  return undefined;
}

export function webPlatform(name: string): boolean {
  const label = name.trim().toLowerCase();
  return aliases.has(label) || [...aliases.keys()].some(a => a === 'x' ? /\bx\b/i.test(label) : label.includes(a));
}

export function profileName(value: string): string {
  const profile = value.trim();
  if (profile && !/^[\w.-]{1,64}$/.test(profile)) throw new Error('请填写浏览器档案标识或留空');
  return profile;
}

export function browserTag(tag: string): boolean {
  return tag === 'browser' || tag === 'web' || /^browser:[\w.-]{1,64}$/.test(tag);
}
