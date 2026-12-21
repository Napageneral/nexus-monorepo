import { runAdapter } from "@nexus-project/adapter-sdk-ts";
import { wwexSpeedShipAdapter } from "./adapter.js";

process.exitCode = await runAdapter(wwexSpeedShipAdapter);
