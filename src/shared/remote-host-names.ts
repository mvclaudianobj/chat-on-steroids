/** Company employee seats and role identifiers must never become new remote host names. */
export const RESERVED_HOST_NAME_MESSAGE = 'This name is reserved for Company employees. Use, for example, server1.';
export const LEGACY_HOST_NAME_MESSAGE = 'Rename this host: its name is reserved for Company employees.';

export function isReservedCompanyHostName(name: string): boolean {
  // marksN covers every current and future numbered seat; marks-role covers every role.
  return /^marks(?:\d+|-[a-z]+)$/i.test(name.trim());
}
