export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
export function adminToken(): string {
  const token = required('ADMIN_TOKEN');
  if (token.length < 32 || token.startsWith('replace-with')) throw new Error('Set a random ADMIN_TOKEN (32+ characters)');
  return token;
}
