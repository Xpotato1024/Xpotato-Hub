export const codexLoginAction = 'provider-codex-login';
export const codexLoginLifetime = 10 * 60_000;
export const codexLoginLease = 30_000;
export const codexLoginCode = code => typeof code === 'string' && /^[A-Z0-9-]{4,32}$/iu.test(code);
