import { supplyJob } from "../hooks/runtime-work.js";
import { executeMoonSleepSupplyAgentTurn } from "./moonsleep-supply-agent.js";

export default supplyJob(
  "moonsleep.supply_operations.agent_turn_v1",
  executeMoonSleepSupplyAgentTurn,
);
