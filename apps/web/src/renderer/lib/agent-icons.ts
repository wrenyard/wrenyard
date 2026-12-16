// The Pi brand mark from https://pi.dev/favicon.svg, scaled for a monochrome mask.
const pi = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M12 8H8V4H0V0H12V8Z M16 16H12V8H16V16Z M4 16H0V4H4V8H8V12H4V16Z"/></svg>';

export const AGENT_ICONS = { pi: `data:image/svg+xml,${encodeURIComponent(pi)}` } as const;
export type AgentKey = keyof typeof AGENT_ICONS;
export const AGENT_LABELS: Record<AgentKey, string> = { pi: 'Pi' };
