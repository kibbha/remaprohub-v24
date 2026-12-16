// Deployment opt-in: missing config keeps paid AI unavailable.
export function optionalAiEnabled(config = globalThis) {
  return config?.REMAPRO_OPTIONAL_AI_ENABLED === true;
}

export function requireOptionalAi() {
  if (!optionalAiEnabled()) throw new Error('OPTIONAL_AI_DISABLED');
}
