import { runAdapter } from "@nexus-project/adapter-sdk-ts";
import { bordenFedexAdapter } from "./adapter.js";

process.exitCode = await runAdapter(bordenFedexAdapter);
