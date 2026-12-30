// @vitest-environment happy-dom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ClientIcon, resolveClientIconId, type KnownClientIconId } from '../src/renderer/components/ClientIcon';

const KNOWN_CLIENTS: readonly { id: KnownClientIconId; aliases: readonly string[] }[] = [
  { id: 'agy', aliases: ['agy', 'AGY', 'Antigravity', 'acp:agy/gemini-3-pro', 'agy:gemini-3-pro'] },
  { id: 'pi', aliases: ['pi', 'Pi', 'magpie', 'pi:anthropic/claude-sonnet-4-6'] },
  { id: 'claude', aliases: ['claude', 'Claude Code', 'claude-code', 'acp:claude/claude-opus-5-5'] },
  { id: 'codex', aliases: ['codex', 'Codex', 'openai', 'openai-codex', 'codex:gpt-5-mini'] },
  { id: 'opencode', aliases: ['opencode', 'OpenCode', 'open-code', 'opencode:anthropic/claude-sonnet-4-6'] },
];

describe('ClientIcon', () => {
  it('resolves all five supported clients and falls back for unknown inputs', () => {
    for (const entry of KNOWN_CLIENTS) {
      for (const alias of entry.aliases) {
        expect(resolveClientIconId(alias)).toBe(entry.id);
      }
    }
    expect(resolveClientIconId('mybot')).toBe('unknown');
    expect(resolveClientIconId('Nova Bot')).toBe('unknown');
    expect(resolveClientIconId('')).toBe('unknown');
    expect(resolveClientIconId(undefined)).toBe('unknown');
    expect(resolveClientIconId(null)).toBe('unknown');
  });

  it('renders distinct monochrome currentColor SVGs without hardcoded colors for every client and fallback', () => {
    const renderedPaths = new Set<string>();
    for (const id of [...KNOWN_CLIENTS.map(item => item.id), 'unknown'] as const) {
      const html = renderToStaticMarkup(<ClientIcon client={id} size={16} />);
      expect(html).toContain(`data-client-icon="${id}"`);
      expect(html).toContain('width="16"');
      expect(html).toContain('height="16"');
      expect(html).toContain('viewBox="0 0 24 24"');
      expect(html).toContain('currentColor');
      // Must be strictly monochrome (no hex, rgb, or hsl color literals).
      expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}|rgb\(|hsl\(/);
      // Decorative by default.
      expect(html).toContain('aria-hidden="true"');
      expect(html).not.toContain('role="img"');

      // Extract inner markup to confirm all 6 glyphs are visually distinct.
      const inner = html.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
      renderedPaths.add(inner);
    }
    expect(renderedPaths.size).toBe(6);
  });

  it('renders the sharp geometric Pi Coding Agent mark without rounded strokes', () => {
    const html = renderToStaticMarkup(<ClientIcon client="pi" label="Pi" size={14} />);
    expect(html).toContain('data-client-icon="pi"');
    expect(html).toContain('fill-rule="evenodd"');
    expect(html).toContain('d="M4.5 2h15v10h-5v5h-5v5h-5V2Zm5 5v5h5V7h-5Z"');
    expect(html).not.toContain('stroke-linecap="round"');
  });

  it('exposes role="img" and aria-label when semantic label is provided', () => {
    const html = renderToStaticMarkup(<ClientIcon client="agy" label="Antigravity" />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Antigravity"');
    expect(html).not.toContain('aria-hidden="true"');
    // Keeps textContent empty so parent container text assertions remain unaffected.
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.textContent).toBe('');
  });
});
