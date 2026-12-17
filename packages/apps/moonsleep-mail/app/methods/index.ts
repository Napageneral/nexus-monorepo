import manifest from "../app.nexus.json" with { type: "json" };
import { mailboxRegistries } from "../jobs/mailbox-registry.js";

export default {
  "moonsleep-mail.healthcheck": async () => ({
    id: manifest.id,
    version: manifest.version,
    registration: "inert",
    packaged_jobs: Object.keys(manifest.definitions.mailJobs),
    mailbox_registries: mailboxRegistries.map(({ registry_version, registry_sha256 }) => ({
      registry_version,
      registry_sha256,
    })),
  }),
};
