export function cloneConfigObject<T>(value: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function serializeConfigForm(form: Record<string, unknown>): string {
  return `${JSON.stringify(form, null, 2).trimEnd()}\n`;
}

type ConfigContainer = Record<string, unknown> | unknown[];

function pathParent(obj: ConfigContainer, path: Array<string | number>, create: boolean) {
  let current: unknown = obj;
  for (let i = 0; i < path.length; i++) {
    const key = path[i];
    if (typeof key === "number" && !Array.isArray(current)) {
      return;
    }
    if (typeof current !== "object" || current === null) {
      return;
    }
    const parent = current as Record<string, unknown>;
    if (i === path.length - 1) {
      return { parent, key };
    }
    if (create && parent[key] == null) {
      parent[key] = typeof path[i + 1] === "number" ? [] : {};
    }
    current = parent[key];
  }
}

export function setPathValue(
  obj: Record<string, unknown> | unknown[],
  path: Array<string | number>,
  value: unknown,
) {
  const target = pathParent(obj, path, true);
  if (target) {
    target.parent[target.key] = value;
  }
}

export function removePathValue(
  obj: Record<string, unknown> | unknown[],
  path: Array<string | number>,
) {
  const target = pathParent(obj, path, false);
  if (!target) {
    return;
  }
  const { parent, key } = target;
  if (typeof key === "number" && Array.isArray(parent)) {
    parent.splice(key, 1);
  } else {
    delete parent[key];
  }
}
