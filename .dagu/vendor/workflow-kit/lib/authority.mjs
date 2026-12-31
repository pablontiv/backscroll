// Placement compares the whole identity; filesystem registration compares its host.
export function daguAuthority(identity = process.env.A4S_DAGU_AUTHORITY) {
  const match = /^([a-z0-9][a-z0-9.-]*)(?:@([1-9][0-9]{0,4}))?$/.exec(identity ?? '');
  if (match && (!match[2] || Number(match[2]) <= 65535)) return { identity, host: match[1] };
}
