import { runAdapter } from "@nexus-project/adapter-sdk-ts";
import { linkedinAdapter } from "./adapter.js";

process.exitCode = await runAdapter(linkedinAdapter);
