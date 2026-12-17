import { describe, expect, it } from "vitest";
import {
  counterpartyClassForEmail,
  MOONSLEEP_COUNTERPARTY_DOMAINS_CONTRACT,
  moonSleepCounterpartyDomains,
  moonSleepLoopId,
  normalizeMoonSleepLoopSubject,
  type MoonSleepCounterpartyClass,
  type MoonSleepCounterpartyDomains,
} from "./moonsleep-customer-loops-contract.js";

describe("MoonSleep customer loops contract", () => {
  it("classes counterparties from configured domains, keeps the carrier floor, and validates the config map", () => {
    const domains = moonSleepCounterpartyDomains({
      counterparty_domains: {
        contract: MOONSLEEP_COUNTERPARTY_DOMAINS_CONTRACT,
        partner: ["lapillow.com", "bordentextile.com", "softtexpillows.com"],
        supplier: ["surewal.com", "maker.co.example"],
        carrier: ["wwex.com", "ups.com", "freightco.example"],
      },
    });
    expect(domains).not.toBeNull();
    expect(domains?.partner).toEqual(
      new Set(["lapillow.com", "bordentextile.com", "softtexpillows.com"]),
    );
    expect(domains?.supplier).toEqual(new Set(["surewal.com", "maker.co.example"]));
    expect(domains?.carrier).toEqual(new Set(["wwex.com", "ups.com", "freightco.example"]));

    const rows: ReadonlyArray<
      [string | null, MoonSleepCounterpartyDomains | null, MoonSleepCounterpartyClass]
    > = [
      ["orders@lapillow.com", domains, "partner"],
      ["Orders@BordenTextile.com", domains, "partner"],
      ["ops@softtexpillows.com", domains, "partner"],
      ["shipping@mail.lapillow.com", domains, "partner"],
      ["claims@wwex.com", domains, "carrier"],
      ["noreply@ups.com", domains, "carrier"],
      ["dispatch@freightco.example", domains, "carrier"],
      ["sales@surewal.com", domains, "supplier"],
      ["ops@mail.maker.co.example", domains, "supplier"],
      ["someone@gmail.com", domains, "customer"],
      ["wrong-company@example.org", domains, "customer"],
      ["", domains, "unknown"],
      [null, domains, "unknown"],
      ["orders@lapillow.com", null, "customer"],
      ["Orders@BordenTextile.com", null, "customer"],
      ["ops@softtexpillows.com", null, "customer"],
      ["sales@surewal.com", null, "customer"],
      ["dispatch@freightco.example", null, "customer"],
      ["noreply@ups.com", null, "carrier"],
      ["alerts@fedex.com", null, "carrier"],
    ];
    for (const [email, map, expected] of rows) {
      expect(counterpartyClassForEmail(email, map)).toBe(expected);
    }

    const invalidConfigs: ReadonlyArray<unknown> = [
      {},
      {
        counterparty_domains: {
          contract: "moonsleep_counterparty_domains_v0",
          partner: [],
          supplier: [],
          carrier: [],
        },
      },
      {
        counterparty_domains: {
          contract: MOONSLEEP_COUNTERPARTY_DOMAINS_CONTRACT,
          partner: ["LaPillow.com"],
          supplier: [],
          carrier: [],
        },
      },
      {
        counterparty_domains: {
          contract: MOONSLEEP_COUNTERPARTY_DOMAINS_CONTRACT,
          partner: Array.from({ length: 501 }, (_, i) => `d${i}.example.com`),
          supplier: [],
          carrier: [],
        },
      },
      {
        counterparty_domains: {
          contract: MOONSLEEP_COUNTERPARTY_DOMAINS_CONTRACT,
          partner: [],
          supplier: [],
        },
      },
    ];
    for (const config of invalidConfigs) {
      expect(moonSleepCounterpartyDomains(config)).toBeNull();
    }
  });

  it("keeps one loop per counterparty and subject across mailboxes and reply prefixes", () => {
    const a = moonSleepLoopId({
      participantEmail: "Jane@Example.com",
      subject: "Re: Re: order #12345 ",
    });
    const b = moonSleepLoopId({
      participantEmail: "jane@example.com",
      subject: "Fwd: Order #12345",
    });
    const c = moonSleepLoopId({
      participantEmail: "jane@example.com",
      subject: "Cancel my order",
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^loop_[0-9a-f]{40}$/u);
    expect(normalizeMoonSleepLoopSubject("RE: FW: Re:   Where is  my order?")).toBe(
      "where is my order?",
    );
    expect(normalizeMoonSleepLoopSubject(null)).toBe("");
  });

  it("strips every reply and forward prefix and never truncates the key", () => {
    expect(normalizeMoonSleepLoopSubject("Re: Re: Re: Re: Re: order")).toBe("order");
    expect(normalizeMoonSleepLoopSubject("RE[2]: Fwd: AW: WG: Order #1")).toBe("order #1");
    const long = "order status for the champagne pillow and the deep plum cover from last week";
    expect(long.length).toBeGreaterThan(60);
    expect(
      moonSleepLoopId({
        participantEmail: "a@b.co",
        subject: `${long} #12345`,
      }),
    ).not.toBe(
      moonSleepLoopId({
        participantEmail: "a@b.co",
        subject: `${long} #12346`,
      }),
    );
  });
});
