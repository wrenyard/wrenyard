const RETIRED_PACKAGES = new Set([
  'providers', 'clients', 'auto-routing', 'gateway', 'quota', 'provider-service',
  'client-claude', 'client-codebuddy', 'client-codex', 'client-cursor',
  'client-dsh', 'client-grok', 'client-kimi', 'client-opencode',
].map((name) => `@wrenyard/${name}`));

export function isolationViolation(spec) {
  return RETIRED_PACKAGES.has(spec.split('/').slice(0, 2).join('/'));
}
