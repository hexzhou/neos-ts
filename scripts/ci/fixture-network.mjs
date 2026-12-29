function tryParseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Offline browser fixtures can reach loopback test servers but never a remote origin. */
export function isLocalFixtureUrl(value) {
  const url = tryParseUrl(value);
  return (
    !!url &&
    ["http:", "https:", "ws:", "wss:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

export function offlineRequest(value) {
  if (isLocalFixtureUrl(value)) return "local";
  if (tryParseUrl(value)?.pathname === "/api/v0/idChangelog.jsonp")
    return "changelog";
  return "blocked";
}
