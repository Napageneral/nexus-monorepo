// Match automated mailbox names, including tagged variants. Addresses like hello@ and
// support@ can be staffed. A name alone says nothing about an existing contact's owner.
const AUTOMATED_SENDER_LOCAL_PART =
  /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?|receipts?|billing|invoices?)(?:[-+._].*)?$/u;

// Only these transports carry the corresponding form fields. Other contact@
// addresses may be staffed. Keep the relay distinct from a submitted address.
export function contactFormRelay(email: string | null): "moonsleep" | "web3forms" | null {
  switch (email?.toLowerCase()) {
    case "contact@mail.moonsleep.co":
      return "moonsleep";
    case "notify@web3forms.com":
      return "web3forms";
    default:
      return null;
  }
}

export function isWeb3FormsRelayAddress(email: string | null): boolean {
  return email?.toLowerCase().endsWith("@app.web3forms.com") === true;
}

export function isAutomatedSenderEmail(email: string | null): boolean {
  if (!email) {
    return false;
  }
  const localPart = email.toLowerCase().split("@")[0] ?? "";
  return (
    AUTOMATED_SENDER_LOCAL_PART.test(localPart) ||
    contactFormRelay(email) !== null ||
    isWeb3FormsRelayAddress(email)
  );
}

/** Our own mail domains: a sender here is never a counterparty. */
export const MOONSLEEP_INTERNAL_MAIL_DOMAINS = ["moonsleep.co", "intent-systems.com"] as const;
export function isMoonSleepInternalEmail(email: string | null): boolean {
  const domain = (email ?? "").toLowerCase().split("@")[1] ?? "";
  return MOONSLEEP_INTERNAL_MAIL_DOMAINS.some(
    (ours) => domain === ours || domain.endsWith(`.${ours}`),
  );
}
