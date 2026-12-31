export interface RuntimeIdentity {
  sandboxName: string;
  sandboxGeneration: number;
  harness: string;
  runtimeVersion: string;
  bootId: string;
}

export function health(identity: Partial<RuntimeIdentity>) {
  const { harness = "", sandboxName = "", sandboxGeneration = 0, runtimeVersion = "", bootId = "" } = identity;
  const ready = harness === "codex" && [sandboxName, runtimeVersion, bootId].every(value => value.trim().length > 0)
    && Number.isSafeInteger(sandboxGeneration) && sandboxGeneration > 0;
  return { ready, harness, sandboxName, sandboxGeneration, runtimeVersion, bootId };
}
