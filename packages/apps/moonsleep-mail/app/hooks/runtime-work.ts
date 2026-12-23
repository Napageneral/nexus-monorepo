import manifest from "../app.nexus.json" with { type: "json" };

// Package metadata only. Do not register these names over the internal owner.
// The module boundary enforces the same per-job methods and worker services.
export const mailJobs = manifest.definitions.mailJobs;

type Row = Record<string, unknown>;
type Reader = { list(params: Row): Promise<unknown> };
type HookContext = {
  app: { id: string };
  nex: { jobs: Reader; schedules: Reader; events: { subscriptions: Reader } };
};

function rows(value: unknown, field: string): Row[] {
  const response = value as Row | null;
  const payload = (response?.payload ?? response) as Row | null;
  const list = payload?.[field];
  if (
    !Array.isArray(list) ||
    list.some((row) => !row || typeof row !== "object" || Array.isArray(row))
  ) {
    throw new Error(`Invalid Nex ${field} list`);
  }
  return list;
}

// No job creation, rebinding, enable/disable, or deletion at this stage. In
// particular the old deactivate hook must leave nothing to undo if upgrade fails.
export async function leaveMailWorkUntouched({ app }: HookContext): Promise<void> {
  if (app.id !== manifest.id) throw new Error("Unexpected mail app identity");
}

export async function verifyInertMailWork(ctx: HookContext): Promise<void> {
  await leaveMailWorkUntouched(ctx);
  for (const spec of Object.values(mailJobs)) {
    if (
      spec.status !== "inactive" ||
      spec.schedules.length ||
      spec.subscriptions.length ||
      !spec.runtime_method_allowlist.length
    ) {
      throw new Error("Expected inactive mail contract without triggers");
    }
  }

  // jobs.list filters internal jobs after pagination. A short page can
  // precede another page. The release census remains authoritative (NX-P21).
  const seen = new Set<string>();
  const limit = 1000;
  for (let offset = 0; offset < 20 * limit; offset += limit) {
    const page = (await ctx.nex.jobs.list({ limit, offset })) as Row;
    const jobs = rows(page, "jobs");
    const full = ((page?.payload ?? page) as Row)?.page_full;
    if (typeof full !== "boolean") throw new Error("Incomplete jobs page");
    for (const { name, id } of jobs) {
      if (typeof name !== "string" || !name) throw new Error("Invalid Nex job name");
      if (!Object.hasOwn(mailJobs, name)) continue;
      if (typeof id !== "string" || !id || seen.has(name)) {
        throw new Error(`Ambiguous mail job ${name}`);
      }
      seen.add(name);
      // Ask for existence only. No disabled rows to page past or restore.
      const query = { job_definition_id: id, enabled: true, limit: 1, offset: 0 };
      if (
        rows(await ctx.nex.schedules.list(query), "schedules").length ||
        rows(await ctx.nex.events.subscriptions.list(query), "subscriptions").length
      ) {
        throw new Error(`Enabled trigger on ${name}. Existing owner left unchanged.`);
      }
    }
    if (!full) return;
  }
  throw new Error("Incomplete mail job census at page bound");
}
