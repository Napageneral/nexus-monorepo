/** The agent's day in Central time: the session rolls at midnight there, before Tyler's morning. */
export function centralDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
