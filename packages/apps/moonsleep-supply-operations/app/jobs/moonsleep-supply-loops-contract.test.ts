import { describe, expect, it } from "vitest";
import {
  MOONSLEEP_SUPPLY_INPUT_REGISTRY,
  moonSleepSupplySenderSubscriptionId,
} from "./moonsleep-supply-inputs-contract.js";
import {
  classifyMoonSleepSupplyTopic,
  extractMoonSleepSupplySubjectRefs,
  MOONSLEEP_SUPPLY_LOOP_EVIDENCE_SOURCE_MANIFEST_SHA256,
  MOONSLEEP_SUPPLY_LOOP_PROFILE,
  MOONSLEEP_SUPPLY_SENDERS,
  moonSleepSupplyCanonicalSubjectId,
  moonSleepSupplyLoopConfigurationReceipt,
  moonSleepSupplyLoopEvidenceProfiles,
  moonSleepSupplyLoopId,
  moonSleepSupplyLoopIdentity,
  moonSleepSupplySuccessorLoopId,
} from "./moonsleep-supply-loops-contract.js";
import { loopIdForKey } from "./operations-loops-contract.js";

/** Pinned: the operator script's Python parity check computes the same digest (operate_supply_intake_test.py). */
const PINNED_SUPPLY_MANIFEST_SHA256 =
  "74e050d314cf696bb1dfc6edb240f7439f7dd1ad26358b2ef49587af252b8f20";

describe("MoonSleep supply loop profile", () => {
  it("pins the supply domain, facet, receipt and evidence digest", () => {
    expect(MOONSLEEP_SUPPLY_LOOP_EVIDENCE_SOURCE_MANIFEST_SHA256).toMatch(/^[0-9a-f]{64}$/u);
    expect(MOONSLEEP_SUPPLY_LOOP_EVIDENCE_SOURCE_MANIFEST_SHA256).toBe(
      PINNED_SUPPLY_MANIFEST_SHA256,
    );
    expect(MOONSLEEP_SUPPLY_LOOP_PROFILE.stateFacet.id).toBe(
      "moonsleep.supply_operations.loop_state",
    );
    expect(MOONSLEEP_SUPPLY_LOOP_PROFILE.domain).toBe("moonsleep.supply_operations");
    expect(moonSleepSupplyLoopConfigurationReceipt("entity_observed_supply").id).toBe(
      "cfgrcpt_moonsleep_supply_operations_loops_2026_09_17_1_entity_observed_supply",
    );
    for (const profile of moonSleepSupplyLoopEvidenceProfiles()) {
      expect(profile.sourceManifestSha256).toBe(PINNED_SUPPLY_MANIFEST_SHA256);
      expect(String(profile.profileId)).toMatch(/^moonsleep\.supply_operations\./u);
    }
  });

  it("extracts supplier references strongest first and classifies the topic", () => {
    const refs = extractMoonSleepSupplySubjectRefs(
      "Re: PO 6-1 shipping — container MSKU1234567 under MBL COSU6312345678, invoice SWRC26013-2 balance due; also PO#9",
    );
    expect(refs).toEqual([
      { type: "pi", value: "SWRC26013-2" },
      { type: "po", value: "6-1" },
      { type: "po", value: "9" },
      { type: "container", value: "MSKU1234567" },
      { type: "mbl", value: "COSU6312345678" },
      { type: "invoice", value: "SWRC26013-2" },
    ]);
    expect(moonSleepSupplyCanonicalSubjectId({ refs, threadKey: "cid-1", subject: "x" })).toBe(
      "pi:swrc26013-2",
    );
    expect(
      moonSleepSupplyCanonicalSubjectId({
        refs: [],
        threadKey: "$2$41442601924$PNM@icbu",
        subject: "x",
      }),
    ).toBe("thread:$2$41442601924$PNM@icbu");
    expect(
      moonSleepSupplyCanonicalSubjectId({
        refs: [],
        threadKey: null,
        subject: "Re: Fwd: Polybag quote",
      }),
    ).toBe("subject:polybag quote");
    expect(classifyMoonSleepSupplyTopic("Please see the deposit invoice for SWRC26013")).toBe(
      "payment",
    );
    expect(classifyMoonSleepSupplyTopic("The vessel ETD is Sep 30, container loading Friday")).toBe(
      "shipping",
    );
    expect(classifyMoonSleepSupplyTopic("HQTS inspection report attached, 2 defects")).toBe(
      "quality",
    );
    expect(classifyMoonSleepSupplyTopic("polybag plate proof for the 43x67 printed bags")).toBe(
      "packaging",
    );
    expect(classifyMoonSleepSupplyTopic("fabric arrived at the mill, cutting starts Monday")).toBe(
      "production",
    );
    expect(classifyMoonSleepSupplyTopic("hello Rebecca, happy new year")).toBe("general");
  });

  it("keys a loop by supplier, canonical subject and topic, never by the display subject", () => {
    const identity = moonSleepSupplyLoopIdentity({
      supplier: "surewal",
      canonicalSubjectId: "pi:swrc26013",
      topic: "payment",
    });
    const input = { participantEmail: "s2@surewal.com", subject: "Re: hello", identity };
    expect(moonSleepSupplyLoopId(input)).toBe(loopIdForKey("supply|surewal|pi:swrc26013|payment"));
    // Same supplier, same PI, another topic: another loop. Another subject line: the same loop.
    expect(
      moonSleepSupplyLoopId({ ...input, identity: { ...identity, topic: "shipping" } }),
    ).not.toBe(moonSleepSupplyLoopId(input));
    expect(moonSleepSupplyLoopId({ ...input, subject: "Fwd: something else" })).toBe(
      moonSleepSupplyLoopId(input),
    );
    // Opaque provider ids keep their bytes: two Alibaba conversations differing in case are two loops.
    const upper = {
      ...input,
      identity: { ...identity, canonical_subject_id: "thread:$2$ABC@icbu" },
    };
    const lower = {
      ...input,
      identity: { ...identity, canonical_subject_id: "thread:$2$abc@icbu" },
    };
    expect(moonSleepSupplyLoopId(upper)).not.toBe(moonSleepSupplyLoopId(lower));
    expect(
      moonSleepSupplyCanonicalSubjectId({ refs: [], threadKey: "$2$ABC@icbu", subject: "x" }),
    ).toBe("thread:$2$ABC@icbu");
    // Without an identity map (a caller outside the intake) the address and subject stand in.
    expect(
      moonSleepSupplyLoopId({ participantEmail: "ar@greatampack.com", subject: "Re: INV 41" }),
    ).toBe(loopIdForKey("supply|gap|subject:inv 41|general"));
    const successor = moonSleepSupplySuccessorLoopId(input, moonSleepSupplyLoopId(input));
    expect(successor).toMatch(/^loop_[0-9a-f]{40}$/u);
    expect(successor).not.toBe(moonSleepSupplyLoopId(input));
    expect(MOONSLEEP_SUPPLY_LOOP_PROFILE.loopId(input)).toBe(moonSleepSupplyLoopId(input));
  });

  it("registers one subscription id per sender and lists every input once", () => {
    expect(moonSleepSupplySenderSubscriptionId("ernestoc@greatampack.com")).toBe(
      "eventsub_moonsleep_supply_intake_gmail_ernestoc_greatampack_com_v1",
    );
    const ids = MOONSLEEP_SUPPLY_SENDERS.map((row) =>
      moonSleepSupplySenderSubscriptionId(row.sender),
    );
    expect(new Set(ids).size).toBe(ids.length);
    const inputs = MOONSLEEP_SUPPLY_INPUT_REGISTRY.map((row) => row.input);
    expect(new Set(inputs).size).toBe(inputs.length);
    expect(inputs).toContain("alibaba");
    expect(inputs).toContain("gmail:s2@surewal.com");
    expect(inputs).toContain("gmail:casey@moonsleep.co");
  });
});
