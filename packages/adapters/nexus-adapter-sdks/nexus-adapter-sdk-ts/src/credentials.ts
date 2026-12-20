import type { AdapterContext } from "./run.js";

export type CredentialLookupOptions = {
  fields?: string[];
  env?: string[];
  allowValue?: boolean;
  label?: string;
};

function firstCredential(names: string[] | undefined, read: (name: string) => string | undefined) {
  for (const name of names ?? []) {
    const value = read(name)?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

export function readCredential(
  ctx: AdapterContext,
  options: CredentialLookupOptions = {},
): string | undefined {
  return (
    firstCredential(options.fields, (field) => ctx.runtime?.credential?.fields?.[field]) ||
    (options.allowValue !== false && ctx.runtime?.credential?.value?.trim()) ||
    firstCredential(options.env, (name) => process.env[name])
  );
}

export function requireCredential(
  ctx: AdapterContext,
  options: CredentialLookupOptions = {},
): string {
  const value = readCredential(ctx, options);
  if (value) {
    return value;
  }

  const label = options.label?.trim() || "credential";
  const sources = [
    options.fields?.length && `runtime credential fields ${JSON.stringify(options.fields)}`,
    options.allowValue !== false && "runtime credential value",
    options.env?.length && `environment ${JSON.stringify(options.env)}`,
  ].filter(Boolean);
  const suffix = sources.length > 0 ? ` (looked in ${sources.join(", ")})` : "";
  throw new Error(`missing ${label}${suffix}`);
}
