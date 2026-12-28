import { useEffect, useState } from 'react';
import type { Routine } from '@/shell-contract';
import { prefillBotDraft } from './BotComposer';
import { BotRoutineDetailPage } from './BotRoutineDetailPage';
import { BotRoutineHistoryPage } from './BotRoutineHistoryPage';
import { BotRoutinesListPage } from './BotRoutinesListPage';
import {
  routineCreateDraft,
  routineEditDraft,
  routineTitle,
} from './routine-shared';

type RoutineStackEntry =
  | { kind: 'list' }
  | { kind: 'detail'; routineId: string; snapshot?: Routine }
  | { kind: 'history'; routineId: string; title: string };

export interface BotRoutinesStackProps {
  botId: string;
  botName?: string;
  /** Exit the routines stack back to the parent view (profile or DM). */
  onBack?: () => void;
  /**
   * Called when the user triggers conversational create/edit. Receives the
   * prefill text and should return to the bot's main DM. When omitted, falls
   * back to calling `prefillBotDraft(botId, text, { conflict: 'confirm' })`
   * and `onBack?.()`.
   */
  onPrefillDraft?: (text: string) => void;
  className?: string;
}

/**
 * Reusable self-contained 3-level drill-down stack for one bot's routines:
 * List -> Detail -> History. Used for standalone embedding outside `SidePanel`.
 */
export function BotRoutinesStack({
  botId,
  botName,
  onBack,
  onPrefillDraft,
  className,
}: BotRoutinesStackProps) {
  const [view, setView] = useState<RoutineStackEntry>({ kind: 'list' });

  useEffect(() => {
    setView({ kind: 'list' });
  }, [botId]);

  const triggerPrefill = (text: string) => {
    if (onPrefillDraft) {
      onPrefillDraft(text);
      return;
    }
    onBack?.();
    prefillBotDraft(botId, text, { conflict: 'confirm' });
  };

  if (view.kind === 'history') {
    return (
      <BotRoutineHistoryPage
        routineId={view.routineId}
        routineTitle={view.title}
        onBack={() => setView({ kind: 'detail', routineId: view.routineId })}
        className={className}
      />
    );
  }

  if (view.kind === 'detail') {
    return (
      <BotRoutineDetailPage
        botId={botId}
        routineId={view.routineId}
        initialRoutine={view.snapshot}
        onBack={() => setView({ kind: 'list' })}
        onOpenHistory={(routine) =>
          setView({ kind: 'history', routineId: routine.id, title: routineTitle(routine) })
        }
        onEdit={(routine) => triggerPrefill(routineEditDraft(routine))}
        onDeleted={() => setView({ kind: 'list' })}
      />
    );
  }

  return (
    <BotRoutinesListPage
      botId={botId}
      botName={botName}
      onBack={onBack}
      onSelectRoutine={(routine) =>
        setView({ kind: 'detail', routineId: routine.id, snapshot: routine })
      }
      onCreate={() => triggerPrefill(routineCreateDraft())}
      className={className}
    />
  );
}
