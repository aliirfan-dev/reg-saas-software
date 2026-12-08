export function referralCode(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value
    : undefined;
}
export function signupDestination(hash: string) {
  const code = referralCode(new URLSearchParams(hash.replace(/^#/, '')).get('ref'));
  return code ? '/dashboard/workspace?ref=' + code : '/dashboard';
}
