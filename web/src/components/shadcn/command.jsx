import * as Dialog from '@radix-ui/react-dialog';
import { Command as Cmdk } from 'cmdk';
import { Search } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Kbd } from './primitives';

export function CommandDialog({ open, onOpenChange, title, children }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[1500] bg-foreground/30 animate-[pm-fade_.12s]" />
        <Dialog.Content aria-describedby={undefined}
          className="fixed left-1/2 top-[12vh] z-[1501] w-[min(620px,calc(100vw-24px))] -translate-x-1/2 overflow-hidden rounded-xl bg-card shadow-pop outline-none max-[600px]:top-[max(12px,env(safe-area-inset-top))]">
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          <Cmdk shouldFilter={false} loop label={title}>{children}</Cmdk>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function CommandInput(props) {
  return (
    <div className="flex items-center gap-2.5 border-b border-border px-4">
      <Search className="size-[18px] shrink-0 text-muted" />
      <Cmdk.Input className="h-[50px] min-w-0 flex-1 bg-transparent text-[15px] outline-none! placeholder:text-muted" {...props} />
      <Kbd className="max-[600px]:hidden">ESC</Kbd>
    </div>
  );
}
export function CommandList(props) {
  return <Cmdk.List className="max-h-[min(420px,60vh)] overflow-y-auto overscroll-contain p-1.5" {...props} />;
}
export function CommandGroup(props) {
  return <Cmdk.Group className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-2.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:text-muted" {...props} />;
}
export function CommandItem({ className, ...props }) {
  return <Cmdk.Item className={cn('group flex h-[38px] cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] data-[selected=true]:bg-accent [&_svg]:size-4 [&_svg]:text-secondary', className)} {...props} />;
}
export function CommandEmpty(props) {
  return <Cmdk.Empty className="py-8 text-center text-[13px] text-muted" {...props} />;
}
