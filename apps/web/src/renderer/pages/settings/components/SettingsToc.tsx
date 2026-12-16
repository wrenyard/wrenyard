import {
  Bell,
  Bot,
  ChevronRight,
  HardDrive,
  Info,
  Keyboard,
  LayoutGrid,
  Layers,
  MessageSquare,
  Network,
  Server,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { SETTINGS_CATEGORIES, type SettingsCategoryId } from '../model/categories.js';

const CATEGORY_ICONS: Readonly<Record<SettingsCategoryId, LucideIcon>> = {
  general: LayoutGrid,
  notifications: Bell,
  session: MessageSquare,
  models: Layers,
  bot: Bot,
  shortcuts: Keyboard,
  runtime: Server,
  connection: Network,
  storage: HardDrive,
  about: Info,
};

export function MobileSettingsDirectory({ onSelect }: { onSelect: (category: SettingsCategoryId) => void }) {
  return <nav aria-label="设置分类" className="flex-1 overflow-y-auto p-4"><div className="divide-y divide-border-soft rounded-lg bg-surface-container-low">
    {SETTINGS_CATEGORIES.map(({ id, label }) => {
      const Icon = CATEGORY_ICONS[id];
      return <button key={id} type="button" className="flex min-h-11 w-full items-center gap-3 px-4 py-3 text-left active:bg-surface-container" onClick={() => onSelect(id)}>
        <Icon size={20} /><span className="flex-1">{label}</span><ChevronRight size={16} />
      </button>;
    })}
  </div></nav>;
}

export interface TocCategory {
  id: SettingsCategoryId;
  label: string;
  /** Number of settings in this category matching the current search. */
  count: number;
}

export interface SettingsTocProps {
  categories: readonly TocCategory[];
  activeCategory: SettingsCategoryId | null;
  onSelectCategory: (id: SettingsCategoryId) => void;
}

const directoryRow = 'flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-sidebar-accent aria-current:bg-secondary-container [&_svg]:size-4 [&_svg]:shrink-0';

function countBadge(count: number) {
  return (
    <span className="ml-auto rounded-md bg-sidebar-accent/60 px-1.5 py-px text-[11px] font-medium tabular-nums text-sidebar-foreground/70">
      {count}
    </span>
  );
}

export function SettingsToc({ categories, activeCategory, onSelectCategory }: SettingsTocProps) {
  return <ul className="space-y-1">
    {categories.map(category => {
      const Icon = CATEGORY_ICONS[category.id];
      return <li key={category.id}>
        <button type="button" className={directoryRow} aria-current={activeCategory === category.id ? 'page' : undefined}
          onClick={() => onSelectCategory(category.id)}>
          <Icon /><span>{category.label}</span>
          {category.id !== 'bot' && category.id !== 'models' && countBadge(category.count)}
        </button>
      </li>;
    })}
  </ul>;
}
