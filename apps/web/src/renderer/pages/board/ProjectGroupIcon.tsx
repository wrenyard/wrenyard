import {
  Atom,
  Bird,
  Blocks,
  Code2,
  Compass,
  Database,
  FolderOpen,
  Gamepad2,
  Globe,
  Layers,
  Orbit,
  Package,
  Rocket,
  Server,
  Shield,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import { cn } from 'cn';

interface ProjectIconEntry {
  name: string;
  icon: LucideIcon;
}

const UNASSIGNED_ICON: ProjectIconEntry = { name: 'folder-open', icon: FolderOpen };

/** Dedicated theme-matched icons for known root projects (distinct from Epic/Story/未分类 icons). */
const KNOWN_PROJECT_ICONS: Readonly<Record<string, ProjectIconEntry>> = {
  wrenyard: { name: 'bird', icon: Bird },
  gol: { name: 'gamepad-2', icon: Gamepad2 },
  saa: { name: 'compass', icon: Compass },
};

/** Deterministic fallback icon pool for arbitrary projects; disjoint from ticket type and known icons. */
const FALLBACK_PROJECT_ICONS: readonly ProjectIconEntry[] = [
  { name: 'blocks', icon: Blocks },
  { name: 'rocket', icon: Rocket },
  { name: 'terminal', icon: Terminal },
  { name: 'globe', icon: Globe },
  { name: 'database', icon: Database },
  { name: 'shield', icon: Shield },
  { name: 'layers', icon: Layers },
  { name: 'atom', icon: Atom },
  { name: 'orbit', icon: Orbit },
  { name: 'package', icon: Package },
  { name: 'code-2', icon: Code2 },
  { name: 'server', icon: Server },
];

function hashProjectId(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function resolveProjectIcon(project: string): ProjectIconEntry {
  const normalized = project.trim().toLowerCase();
  if (!normalized) return UNASSIGNED_ICON;
  const known = KNOWN_PROJECT_ICONS[normalized];
  if (known) return known;
  return FALLBACK_PROJECT_ICONS[hashProjectId(normalized) % FALLBACK_PROJECT_ICONS.length]!;
}

export function formatProjectGroupTitle(project: string): string {
  const trimmed = project.trim();
  return trimmed ? trimmed.toUpperCase() : '无项目';
}

export function ProjectGroupIcon({ project, className }: { project: string; className?: string }) {
  const unassigned = !project.trim();
  const { name, icon: Icon } = resolveProjectIcon(project);
  return <span
    aria-hidden="true"
    data-project-icon={name}
    className={cn(
      'inline-flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors',
      unassigned
        ? 'border-dashed border-border bg-surface-container-low text-muted-foreground group-hover/project:border-foreground/25 group-hover/project:text-foreground'
        : 'border-border/80 bg-surface-container text-foreground/80 group-hover/project:border-foreground/20 group-hover/project:text-foreground',
      className,
    )}
  >
    <Icon size={12} strokeWidth={2} className="shrink-0 text-current" aria-hidden="true" />
  </span>;
}
