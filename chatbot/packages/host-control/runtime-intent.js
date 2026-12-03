// Replace repository-managed trees while retaining host-owned metadata.
export function mergeRuntimeIntent(canonical, live) {
  const intent = structuredClone(canonical), managed = new Set(intent._managed);
  delete intent._managed;
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const merge = (desired, current) => {
    const out = structuredClone(current);
    for (const key of Object.keys(out)) if (managed.has(key) && !(key in desired)) delete out[key];
    for (const [key, value] of Object.entries(desired)) {
      out[key] = managed.has(key) || !object(value) || !object(current[key])
        ? structuredClone(value) : merge(value, current[key]);
    }
    return out;
  };
  return merge(intent, live);
}
