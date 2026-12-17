import { validateRuntimeWork } from "../hooks/runtime-work.js";

export default {
  "moonsleep-customer-operations.healthcheck": async () => {
    validateRuntimeWork();
    return { stage: "inert", registered_by_package: false, provider_write_authority: false };
  },
};
