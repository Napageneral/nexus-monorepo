import { describe, expect, it } from "vitest";
import { asObject, asString, canonicalJson, nonRetryable, sha256 } from "./mail-evidence.js";
import { MOONSLEEP_CUSTOMER_LOOP_PROFILE as profile } from "./moonsleep-customer-loops-contract.js";
import { loopEvidenceSourceManifestSha256 } from "./operations-loops-contract.js";

// Customer vectors from Nex PR 1044's operations-loops.test.ts.
describe("operator evidence identities", () => {
  it("keeps object identity, trims only strings and marks invalid input as permanent", () => {
    const record = { id: "  mail-1  " };
    expect(asObject(record)).toBe(record);
    expect(asString(record.id)).toBe("mail-1");
    for (const value of [null, ["mail-1"], 42]) {
      expect(asObject(value)).toEqual({});
      expect(asString(value)).toBe("");
    }
    expect(asString(record)).toBe("");
    expect(nonRetryable("bad input")).toMatchObject({ message: "bad input", retryable: false });
  });

  it("preserves the operator source manifest and the older locale-ordered mail digest", () => {
    expect(loopEvidenceSourceManifestSha256(profile)).toBe(
      "065289fb2b26d8f70b723744846b28b8f6bdbbe29ad5bf3efa12970abe04821b",
    );
    expect(sha256(canonicalJson({ Z: 1, alpha: 1, _: 1, a: 1 }))).toBe(
      "0b3db324733984010abf764fd208d3189312a62a44da74027935116d5bd289f5",
    );
  });

  it("keys a successor from the closed predecessor in the same order on retry", () => {
    const input = { participantEmail: "s2@surewal.com", subject: "Shipping update" };
    const original = profile.loopId(input);
    expect(original).toBe("loop_bdcfeaba86cafa1758def0ab62132a32499fbc3d");
    const first = profile.successorLoopId(input, original);
    expect(first).toBe("loop_fb4939a714858c1c14eab7ecf5627d1dee52821a");
    expect(profile.successorLoopId(input, original)).toBe(first);
    expect(profile.successorLoopId(input, first)).not.toBe(first);
  });
});
