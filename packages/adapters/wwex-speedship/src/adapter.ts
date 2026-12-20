import { defineExternalCaptureAdapter } from "@nexus-project/adapter-sdk-ts";

const { adapter, health, readRuntimeConfig, setupConfig, setupFields } = defineExternalCaptureAdapter({
  platform: "speedship",
  service: "speedship",
  name: "wwex-speedship-invoice-adapter",
  methodId: "wwex_speedship_external_capture",
  label: "WWEX SpeedShip",
  provider: "SpeedShip",
  confirmation: "REGISTER_WWEX_SPEEDSHIP_EXTERNAL_CAPTURE_READ_ONLY",
  custodyPrefix: "private://wwex-speedship/",
  sourceContract: "moonsleep.wwex_speedship_capture.v1",
  connectionId: "moonsleep-wwex-speedship",
});

export const __test__ = { health, readRuntimeConfig, setupConfig, setupFields };
export const wwexSpeedShipAdapter = adapter;
