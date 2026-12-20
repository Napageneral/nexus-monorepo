import { defineExternalCaptureAdapter } from "@nexus-project/adapter-sdk-ts";

const { adapter, health, readRuntimeConfig, setupConfig, setupFields } = defineExternalCaptureAdapter({
  platform: "fedex_billing_online",
  service: "fedex-billing-online",
  name: "borden-fedex-billing-adapter",
  methodId: "borden_fedex_external_capture",
  label: "Borden FedEx",
  provider: "FedEx",
  confirmation: "REGISTER_BORDEN_FEDEX_EXTERNAL_CAPTURE_READ_ONLY",
  custodyPrefix: "private://borden-fedex/",
  sourceContract: "moonsleep.borden_fedex_source_capture_receipt.v1",
});

export const __test__ = { health, readRuntimeConfig, setupConfig, setupFields };
export const bordenFedexAdapter = adapter;
