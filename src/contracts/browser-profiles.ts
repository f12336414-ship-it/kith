// Reserve adjacent WSL and Windows loopback ports. Empty/default is the shared login.
export const PROFILE_PORT_START = 19100;
export const PROFILE_PORT_END = 21099;

export function profileName(value: string): string {
  const name = value.trim().toLowerCase();
  if (name && (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || /^(con|aux|prn|nul|com\d|lpt\d)$/.test(name))) {
    throw new Error('浏览器档案名请用 1–32 位英文小写、数字、短横线或下划线，以字母或数字开头');
  }
  return name === 'default' ? '' : name;
}
