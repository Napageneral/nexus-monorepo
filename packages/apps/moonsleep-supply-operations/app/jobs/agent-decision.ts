import { supplyJob } from "../hooks/runtime-work.js";
import { executeMoonSleepSupplyAgentDecision } from "./moonsleep-supply-agent.js";

export default supplyJob(
  "moonsleep.supply_operations.agent_decision_v1",
  executeMoonSleepSupplyAgentDecision,
);
