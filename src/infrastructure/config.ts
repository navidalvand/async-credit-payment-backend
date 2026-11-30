/** Fail startup or connection setup explicitly when required configuration is absent. */
export function required(name: string): string {
  const value = process.env[name];
  if (!value)
    throw new Error(`Missing ${name}`);
  return value;
}

/** Reject missing, short or unmodified placeholder admin credentials. */
export function adminToken(): string {
  const token = required('ADMIN_TOKEN');
  if (token.length < 32 || token.startsWith('replace-with'))
    throw new Error('Set a random ADMIN_TOKEN (32+ characters)');
  return token;
}
