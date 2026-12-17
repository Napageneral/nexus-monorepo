import { supplyJob } from "../hooks/runtime-work.js";
import { executeMoonSleepSupplyTurn } from "./moonsleep-supply-turn.js";

export default supplyJob("moonsleep.supply_operations.turn_v1", executeMoonSleepSupplyTurn);
