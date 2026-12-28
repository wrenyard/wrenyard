import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { BotAvatarConfig } from '@wrenyard/protocol/agent';
import type { AgentBot } from '@/shell-contract';
import {
  BOT_AVATAR_PALETTES,
  BOT_AVATAR_SHAPE_LABELS,
  BotAvatar,
  BotAvatarPicker,
  resolveBotAvatar,
} from '@/renderer/components/bot-avatar';
import { Button } from '@/renderer/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/renderer/components/ui/dialog';
import { Input } from '@/renderer/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/renderer/components/ui/sheet';
import { useShellLayout } from '@/renderer/lib/layout';
import { useScrollFocusedIntoContainer } from '@/renderer/lib/viewport';
import { useUpdateAgentMutation } from '../agents/queries';

export interface EditBotDialogProps {
  bot: AgentBot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called immediately after saving succeeds with the updated bot summary. */
  onSaved?: (bot: AgentBot) => void;
}

/**
 * Centered desktop Dialog (max-w 420px) / mobile bottom Sheet for editing a
 * bot's geometric avatar shape, semantic palette, display name, and optional
 * one-line description. Never exposes raw bot IDs or filesystem paths.
 */
export function EditBotDialog({ bot, open, onOpenChange, onSaved }: EditBotDialogProps) {
  const compact = useShellLayout() === 'compact';
  const update = useUpdateAgentMutation();
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description ?? '');
  const [avatar, setAvatar] = useState<BotAvatarConfig>(() => resolveBotAvatar(bot));
  const [error, setError] = useState<string | null>(null);
  const [sheetEl, setSheetEl] = useState<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const wasOpenRef = useRef(open);
  const lastBotIdRef = useRef(bot.id);
  const submittingRef = useRef(false);

  useScrollFocusedIntoContainer(sheetEl, compact && open);

  useEffect(() => {
    const openedNow = open && !wasOpenRef.current;
    const switchedBotWhileOpen = open && lastBotIdRef.current !== bot.id;
    if (openedNow || switchedBotWhileOpen) {
      setName(bot.name);
      setDescription(bot.description ?? '');
      setAvatar(resolveBotAvatar(bot));
      setError(null);
      update.reset();
    }
    wasOpenRef.current = open;
    lastBotIdRef.current = bot.id;
    if (open) {
      const frame = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [open, bot]);

  const trimmedName = name.trim();
  const trimmedDescription = description.trim();
  const initialDescription = (bot.description ?? '').trim();
  const submitting = update.isPending;
  const shapeLabel = BOT_AVATAR_SHAPE_LABELS[avatar.shape];
  const colorLabel = BOT_AVATAR_PALETTES[avatar.color].label;
  const previewTitle = trimmedName || bot.name || '机器人';

  const handleOpenChange = (next: boolean) => {
    if (!next && (submitting || submittingRef.current)) return;
    onOpenChange(next);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmedName || submitting || submittingRef.current) return;
    submittingRef.current = true;
    setError(null);
    try {
      const descriptionChanged = trimmedDescription !== initialDescription;
      const result = await update.mutateAsync({
        id: bot.id,
        name: trimmedName,
        avatar,
        ...(descriptionChanged ? { description: trimmedDescription === '' ? null : trimmedDescription } : {}),
      });
      onOpenChange(false);
      onSaved?.(result.bot);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请稍后重试');
    } finally {
      submittingRef.current = false;
    }
  };

  const formBody = (
    <form
      data-edit-bot-form=""
      className="flex flex-col gap-5"
      onSubmit={(event) => { void handleSubmit(event); }}
    >
      <div data-edit-bot-preview="" className="flex flex-col items-center gap-2 pt-1 text-center">
        <BotAvatar
          bot={{ id: bot.id, name: previewTitle, avatar, primary: bot.primary }}
          size="xl"
          className="size-20 rounded-2xl"
          label={`头像预览：${shapeLabel} · ${colorLabel}`}
        />
        <div className="flex min-w-0 max-w-full flex-col items-center gap-0.5">
          <span className="max-w-full truncate text-base font-semibold text-foreground">
            {previewTitle}
          </span>
          <span className="text-xs text-muted-foreground">
            {`${shapeLabel} · ${colorLabel}`}
          </span>
        </div>
      </div>

      <div className="space-y-3">
        <div className="space-y-1.5">
          <Input
            ref={inputRef}
            type="text"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(null);
            }}
            placeholder="给机器人起个名字"
            aria-label="机器人名称"
            maxLength={200}
            autoFocus
            required
            disabled={submitting}
            className="h-10 text-base md:text-sm"
          />
        </div>
        <div className="space-y-1.5">
          <Input
            type="text"
            value={description}
            onChange={(event) => {
              setDescription(event.target.value);
              if (error) setError(null);
            }}
            placeholder="一句话简介（可选）"
            aria-label="机器人简介"
            maxLength={200}
            disabled={submitting}
            className="h-10 text-base md:text-sm"
          />
        </div>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>

      <BotAvatarPicker
        value={avatar}
        onChange={setAvatar}
        showPreview={false}
        disabled={submitting}
      />

      {compact ? (
        <SheetFooter className="flex-row gap-2 p-0 pt-1">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 flex-1"
            disabled={submitting}
            onClick={() => handleOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            className="min-h-11 flex-1"
            disabled={!trimmedName || submitting}
          >
            {submitting ? '保存中…' : '保存'}
          </Button>
        </SheetFooter>
      ) : (
        <DialogFooter className="pt-1">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => handleOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            disabled={!trimmedName || submitting}
          >
            {submitting ? '保存中…' : '保存'}
          </Button>
        </DialogFooter>
      )}
    </form>
  );

  if (compact) {
    return (
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetContent
          ref={setSheetEl}
          side="bottom"
          data-edit-bot-dialog=""
          className="max-h-[min(92dvh,calc(var(--app-height,92dvh)-var(--safe-top,0px)))] gap-4 overflow-y-auto rounded-t-2xl rounded-b-none p-5 pb-[calc(1.25rem+var(--safe-bottom,0px))] [[data-keyboard=open]_&]:pb-5"
        >
          <SheetHeader className="p-0">
            <SheetTitle>编辑机器人</SheetTitle>
          </SheetHeader>
          {formBody}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-edit-bot-dialog=""
        className="gap-5 p-6 sm:max-w-[420px]"
      >
        <DialogHeader>
          <DialogTitle>编辑机器人</DialogTitle>
        </DialogHeader>
        {formBody}
      </DialogContent>
    </Dialog>
  );
}
