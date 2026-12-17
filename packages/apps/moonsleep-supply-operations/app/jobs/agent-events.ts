import { supplyJob } from "../hooks/runtime-work.js";
import { executeMoonSleepSupplyAgentEvents } from "./moonsleep-supply-agent.js";

export default supplyJob(
  "moonsleep.supply_operations.agent_events_v1",
  executeMoonSleepSupplyAgentEvents,
);
