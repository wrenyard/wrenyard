import type { ComponentProps } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from 'cn';

export function NativeSelect({ className, wrapperClassName, ...props }: ComponentProps<'select'> & {
  wrapperClassName?: string;
}) {
  return <span data-slot="native-select" className={cn('relative inline-grid min-w-0 max-w-full align-middle text-muted-foreground', wrapperClassName)}>
    <select {...props} className={cn('border border-transparent', className,
      'block w-full min-w-0 appearance-none truncate ps-2 pe-7 focus-visible:outline-2 focus-visible:outline-ring')} />
    <span aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-end border border-transparent pe-2">
      <ChevronDown className="size-[13px] shrink-0" />
    </span>
  </span>;
}
