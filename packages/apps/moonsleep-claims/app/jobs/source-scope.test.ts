import { describe, expect, it } from "vitest";
import {
  MOONSLEEP_CLAIMS_DEFAULT_PARTNER_SENDER_DOMAINS,
  moonSleepClaimsSourceAdmission,
  normalizeMoonSleepClaimsPartnerDomains,
} from "./source-scope.js";

function scope(overrides: Partial<Parameters<typeof moonSleepClaimsSourceAdmission>[1]> = {}) {
  return {
    partnerSenderDomains: new Set(MOONSLEEP_CLAIMS_DEFAULT_PARTNER_SENDER_DOMAINS),
    includedThreadIds: new Set<string>(),
    includedSourceRecordIds: new Set<string>(),
    ...overrides,
  };
}

describe("MoonSleep Claims source scope", () => {
  it("excludes ordinary Gmail records outside configured or explicit scope", () => {
    expect(
      moonSleepClaimsSourceAdmission(
        {
          id: "gmail:message:ordinary",
          metadata: { from: "person@example.com", thread_id: "thread-ordinary" },
        },
        scope(),
      ),
    ).toBeNull();
  });

  it("fails closed on an explicitly empty or malformed partner-domain configuration", () => {
    expect(() => normalizeMoonSleepClaimsPartnerDomains([])).toThrow(
      "must contain at least one valid domain",
    );
    expect(() => normalizeMoonSleepClaimsPartnerDomains(["not a domain"])).toThrow(
      "must contain at least one valid domain",
    );
  });
});

it("matches whole sender domains and prioritizes exact record then thread", () => {
  const record = { id: "gmail:message:a", thread_id: "t", metadata: { from: "x@alerts.ups.com" } };
  expect(moonSleepClaimsSourceAdmission(record, scope())?.admission_reference).toBe("alerts.ups.com");
  const options = scope({ includedThreadIds: new Set(["t"]) });
  expect(moonSleepClaimsSourceAdmission(record, options)?.admission_basis).toBe("explicit_thread");
  expect(moonSleepClaimsSourceAdmission(record, {
    ...options, includedSourceRecordIds: new Set([record.id]),
  })?.admission_basis).toBe("explicit_source_record");
  for (const from of ["x@fakeups.com", "x@ups.com.example.org"]) {
    expect(moonSleepClaimsSourceAdmission({ ...record, metadata: { from } }, scope())).toBeNull();
  }
});
