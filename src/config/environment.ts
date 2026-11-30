/** Fail startup or connection setup explicitly when required configuration is absent. */
export function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

/** Reject missing, short or unmodified placeholder admin credentials. */
export function adminToken(): string {
  const token = required('ADMIN_TOKEN');
  if (token.length < 32 || token.startsWith('replace-with')) {
    throw new Error('Set a random ADMIN_TOKEN (32+ characters)');
  }
  return token;
}

/** Default production limits remain unchanged; an isolated capacity environment can raise them. */
export function rateLimitBudget(role: 'admin' | 'user'): number {
  const name = role === 'admin' ? 'RATE_LIMIT_ADMIN' : 'RATE_LIMIT_USER';
  const value = Number(process.env[name] ?? (role === 'admin' ? 1000 : 600));
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new Error('Invalid ' + name);
  }
  return value;
}
