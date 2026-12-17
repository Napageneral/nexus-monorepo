// Keep the original evidence vocabulary and the automatic replies out of the reply clock.
const AUTOMATIC_OUTBOUND =
  /^(?:moonsleep\s*-\s*we['’](?:ve got your message|ll get back to you)|moonsleep order #?\d+ (?:is on the way|has shipped|confirmed)|your moonsleep verification code)/i;

function isAutomaticOutbound(input: { direction: string; subject: unknown }): boolean {
  return (
    input.direction === "outbound" &&
    AUTOMATIC_OUTBOUND.test(typeof input.subject === "string" ? input.subject.trim() : "")
  );
}

export const MOONSLEEP_LOOP_POLICY = {
  organization: "MoonSleep",
  ballValues: ["us", "them", "tyler"],
  isAutomaticOutbound,
} as const;
