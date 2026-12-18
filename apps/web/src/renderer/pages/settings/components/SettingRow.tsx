import type { ReactNode } from 'react';
import { Copy, RotateCcw } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/renderer/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/renderer/components/ui/context-menu';
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from '@/renderer/components/ui/field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/renderer/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/renderer/components/ui/toggle-group';
import { copyText } from '@/renderer/lib/desktop';
import {
  SETTING_COPY_ID_LABEL,
  SETTING_COPY_JSON_LABEL,
  SETTING_RESET_LABEL,
} from '../model/describe.js';
import type { CustomControlKey, SettingControl, SettingDefinition } from '../model/registry.js';
import { highlightText } from '../model/search.js';
import { WebNotificationControl } from './WebNotificationControl';
import { CUSTOM_CONTROLS } from './custom-controls.js';

/**
 * The live value binding for a single setting row. Standard controls read and
 * write it; a row with no binding is read-only or manages its own state.
 */
export interface SettingBinding {
  value: unknown;
  modified: boolean;
  readonly: boolean;
  pending?: boolean;
  error?: string;
  onChange: (value: unknown) => void;
  onReset?: () => void;
}

export interface SettingRowProps {
  definition: SettingDefinition;
  binding?: SettingBinding;
  /** Lowercased search terms to wrap in `mark`. */
  highlightTerms?: readonly string[];
  /** Briefly true after a deep-link; paints the row background once. */
  flashed?: boolean;
}

function HighlightedText({ text, terms }: { text: string; terms: readonly string[] }): ReactNode {
  const segments = highlightText(text, terms);
  return segments.map((segment, index) => (
    segment.match
      ? <mark key={index} className="rounded-sm bg-primary/15 px-0.5 text-foreground">{segment.text}</mark>
      : <span key={index}>{segment.text}</span>
  ));
}

/**
 * Forms and node lists use the whole card width. Single controls use the
 * standard label-left / control-right row.
 */
const STACKED_CUSTOM_CONTROLS: ReadonlySet<CustomControlKey> = new Set([
  'botAlerts',
  'connectionNodes',
  'connectionCustom',
  'workspace',
]);

function EnumControl({ control, value, disabled, onChange }: {
  control: Extract<SettingControl, { kind: 'enum' }>;
  value: unknown;
  disabled: boolean;
  onChange: (value: unknown) => void;
}) {
  const current = value === undefined || value === null ? '' : String(value);
  if (control.presentation === 'toggle') {
    return (
      <ToggleGroup
        variant="outline"
        value={current === '' ? [] : [current]}
        onValueChange={(next) => {
          const chosen = next[0];
          if (chosen !== undefined) onChange(chosen);
        }}
        disabled={disabled}
      >
        {control.options.map((option) => (
          <ToggleGroupItem key={option.value} value={option.value}>{option.label}</ToggleGroupItem>
        ))}
      </ToggleGroup>
    );
  }
  return (
    <Select
      value={current}
      onValueChange={(next) => { if (next !== null) onChange(next); }}
      disabled={disabled}
    >
      <SelectTrigger className="max-w-80">
        <SelectValue>
          {(selected) => control.options.find((option) => option.value === selected)?.label ?? selected}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {control.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * One settings row. Inside a single category page the category prefix on the
 * label would only repeat the page heading, so it is dropped; the label and
 * description sit on the left and the control on the right on wide layouts,
 * stacking in narrow ones. A genuinely complex custom control takes the full
 * row width and owns its own persistence.
 */
export function SettingRow({ definition, binding, highlightTerms = [], flashed = false }: SettingRowProps) {
  const readonly = definition.readonly === true || binding?.readonly === true;
  const modified = binding?.modified === true && !readonly;
  const canReset = definition.default !== undefined && binding?.onReset !== undefined;
  // Only a genuinely complex custom control stacks full-width; a simple one
  // keeps the responsive label-left / control-right layout.
  const stackControl = definition.control.kind === 'custom' && STACKED_CUSTOM_CONTROLS.has(definition.control.render);
  const disabled = readonly || binding?.pending === true;

  function renderControl() {
    if (definition.control.kind === 'custom') {
      const CustomControl = CUSTOM_CONTROLS[definition.control.render];
      return <CustomControl />;
    }
    if (binding === undefined || definition.control.kind !== 'enum') return null;
    return <EnumControl control={definition.control} value={binding.value} disabled={disabled} onChange={binding.onChange} />;
  }

  const title = (
    <span className="font-medium">
      <HighlightedText text={definition.title} terms={highlightTerms} />
    </span>
  );
  const content = (
    <FieldContent className="@md/field-group:min-w-24">
      <FieldLabel>
        {definition.control.kind === 'custom' ? title : (
          <ContextMenu>
            <ContextMenuTrigger render={title} />
            <ContextMenuContent>
              <ContextMenuItem onClick={() => void copyText(definition.id)}>
                <Copy />
                {SETTING_COPY_ID_LABEL}
              </ContextMenuItem>
              <ContextMenuItem onClick={() => void copyText(JSON.stringify({ id: definition.id, value: binding?.value ?? null }, null, 2))}>
                <Copy />
                {SETTING_COPY_JSON_LABEL}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        )}
      </FieldLabel>
      {definition.description !== undefined && (
        <FieldDescription>
          <HighlightedText text={definition.description} terms={highlightTerms} />
        </FieldDescription>
      )}
      {binding?.error && <FieldError>{binding.error}</FieldError>}
    </FieldContent>
  );
  const reset = modified && canReset && (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={SETTING_RESET_LABEL}
      title={SETTING_RESET_LABEL}
      disabled={disabled}
      onClick={binding.onReset}
    >
      <RotateCcw />
    </Button>
  );

  return (
    <div
      id={`setting-${definition.id}`}
      data-setting-id={definition.id}
      data-flash={flashed ? 'true' : undefined}
      tabIndex={-1}
      className="relative px-4 py-3 outline-none transition-colors hover:bg-surface-container/70 focus-within:bg-surface-container/70 data-[flash=true]:bg-primary/10"
    >
      {modified && <span aria-hidden="true" className="absolute inset-y-3 left-0 w-1 rounded-md bg-primary" />}
      {definition.control.kind === 'notifications' && binding ? (
        <WebNotificationControl
          label={content}
          reset={reset}
          enabled={binding.value === true}
          disabled={disabled}
          onChange={binding.onChange}
        />
      ) : (
        <Field
          orientation={stackControl ? 'vertical' : 'responsive'}
          className={cn(
            'min-w-0',
            !stackControl && '@md/field-group:has-[>[data-slot=field-content]]:items-center @md/field-group:justify-between',
          )}
          data-invalid={binding?.error ? true : undefined}
        >
          {content}
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {renderControl()}
            {reset}
          </div>
        </Field>
      )}
    </div>
  );
}
