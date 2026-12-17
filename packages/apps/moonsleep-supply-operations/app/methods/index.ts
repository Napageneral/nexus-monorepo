import manifest from "../app.nexus.json" with { type: "json" };

export default {
  "moonsleep-supply-operations.healthcheck": async () => ({
    app_id: manifest.id,
    version: manifest.version,
    stage: "inert",
    candidates: Object.keys(manifest.definitions),
    provider_write_authority: false,
    registers_runtime_work: false,
  }),
};
