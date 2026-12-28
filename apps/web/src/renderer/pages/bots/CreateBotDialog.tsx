import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type BotAvatarConfig,
} from '@wrenyard/protocol/agent';
import type { AgentBot } from '@/shell-contract';
import {
  BOT_AVATAR_PALETTES,
  BOT_AVATAR_SHAPE_LABELS,
  BotAvatar,
  BotAvatarPicker,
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
import { useCreateAgentMutation } from '../agents/queries';

/** Pick a random geometric shape and semantic palette for a new bot. */
export function randomBotAvatar(rng: () => number = Math.random): BotAvatarConfig {
  const shapeIndex = Math.floor(rng() * BOT_AVATAR_SHAPES.length) % BOT_AVATAR_SHAPES.length;
  const colorIndex = Math.floor(rng() * BOT_AVATAR_COLORS.length) % BOT_AVATAR_COLORS.length;
  return {
    shape: BOT_AVATAR_SHAPES[shapeIndex]!,
    color: BOT_AVATAR_COLORS[colorIndex]!,
  };
}

export interface CreateBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called immediately after creation succeeds so the shell can open the new bot conversation. */
  onCreated?: (bot: AgentBot) => void;
  /** Deterministic RNG hook for unit tests; defaults to `Math.random`. */
  rng?: () => number;
}

/**
 * Minimalist bot creation card: centered desktop Dialog (max-w 420px) or mobile
 * bottom Sheet. Contains only live avatar + name preview, a single required name
 * input, and the themed geometric avatar picker — no manual ID or path controls.
 */
export function CreateBotDialog({ open, onOpenChange, onCreated, rng = Math.random }: CreateBotDialogProps) {
  const compact = useShellLayout() === 'compact';
  const create = useCreateAgentMutation();
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState<BotAvatarConfig>(() => randomBotAvatar(rng));
  const [error, setError] = useState<string | null>(null);
  const [sheetEl, setSheetEl] = useState<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const wasOpenRef = useRef(open);
  const submittingRef = useRef(false);

  useScrollFocusedIntoContainer(sheetEl, compact && open);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setName('');
      setAvatar(randomBotAvatar(rng));
      setError(null);
      create.reset();
    }
    wasOpenRef.current = open;
    if (open) {
      const frame = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [open, rng]);

  const trimmedName = name.trim();
  const submitting = create.isPending;
  const shapeLabel = BOT_AVATAR_SHAPE_LABELS[avatar.shape];
  const colorLabel = BOT_AVATAR_PALETTES[avatar.color].label;
  const previewTitle = trimmedName || '新机器人';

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
      const result = await create.mutateAsync({ name: trimmedName, avatar });
      onOpenChange(false);
      onCreated?.(result.bot);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建失败，请稍后重试');
    } finally {
      submittingRef.current = false;
    }
  };

  const formBody = (
    <form data-create-bot-form="" className="flex flex-col gap-5" onSubmit={(event) => { void handleSubmit(event); }}>
      <div data-create-bot-preview="" className="flex flex-col items-center gap-2 pt-1 text-center">
        <BotAvatar
          bot={{ id: 'new-bot-preview', name: previewTitle, avatar }}
          size="xl"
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

      <div className="space-y-2">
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
            {submitting ? '创建中…' : '创建'}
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
            {submitting ? '创建中…' : '创建'}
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
          data-create-bot-dialog=""
          className="max-h-[min(92dvh,calc(var(--app-height,92dvh)-var(--safe-top,0px)))] gap-4 overflow-y-auto rounded-t-2xl rounded-b-none p-5 pb-[calc(1.25rem+var(--safe-bottom,0px))] [[data-keyboard=open]_&]:pb-5"
        >
          <SheetHeader className="p-0">
            <SheetTitle>新增机器人</SheetTitle>
          </SheetHeader>
          {formBody}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-create-bot-dialog=""
        className="gap-5 p-6 sm:max-w-[420px]"
      >
        <DialogHeader>
          <DialogTitle>新增机器人</DialogTitle>
        </DialogHeader>
        {formBody}
      </DialogContent>
    </Dialog>
  );
}
