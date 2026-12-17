import { supplyJob } from "../hooks/runtime-work.js";
import { executeMoonSleepSupplyIntake } from "./moonsleep-supply-intake.js";

export default supplyJob("moonsleep.supply_operations.intake_v1", executeMoonSleepSupplyIntake);
