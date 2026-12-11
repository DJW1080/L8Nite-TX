export function browserName(agent = '') {
  if (/Edg(?:e|A|iOS)?\//i.test(agent)) return 'Edge';
  if (/OPR\/|Opera\//i.test(agent)) return 'Opera';
  if (/SamsungBrowser\//i.test(agent)) return 'Samsung Internet';
  if (/Firefox\/|FxiOS\//i.test(agent)) return 'Firefox';
  if (/Chrome\/|CriOS\//i.test(agent)) return 'Chrome';
  if (/Safari\//i.test(agent)) return 'Safari';
  return 'Other client';
}
