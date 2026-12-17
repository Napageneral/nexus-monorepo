const patterns = [
  /invalid[_ ]?api[_ ]?key/,
  "incorrect api key",
  "invalid token",
  "authentication",
  "re-authenticate",
  "oauth token refresh failed",
  // codex-cli, ChatGPT login: "Your access token could not be refreshed because your refresh
  // token was already used. Please log out and sign in again." (2026-09-18)
  "token could not be refreshed",
  "refresh token was already used",
  "log out and sign in again",
  "unauthorized",
  "forbidden",
  "access denied",
  "expired",
  "token has expired",
  /\b401\b/,
  /\b403\b/,
  "no credentials found",
  "no api key found",
];

export function isAuthErrorMessage(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const value = raw.toLowerCase();
  return patterns.some((pattern) =>
    pattern instanceof RegExp ? pattern.test(value) : value.includes(pattern),
  );
}
