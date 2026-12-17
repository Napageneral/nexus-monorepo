import { supplyJob } from "../hooks/runtime-work.js";
import { executeMoonSleepSupplySituation } from "./moonsleep-supply-intake.js";

export default supplyJob(
  "moonsleep.supply_operations.build_situation_v1",
  executeMoonSleepSupplySituation,
);
