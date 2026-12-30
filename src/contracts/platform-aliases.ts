export const PLATFORM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  x: ['x', 'twitter', '推特', '推文'],
  csdn: ['csdn'],
  cnblogs: ['cnblogs', '博客园'],
  juejin: ['juejin', '掘金'],
  douyin: ['douyin', '抖音'],
  zhihu: ['zhihu', '知乎'],
  email: ['email', 'mail', '邮件', '邮箱'],
  github: ['github'],
};

export type CanonicalPlatformKey = keyof typeof PLATFORM_ALIASES;
