import * as Menu from '@radix-ui/react-dropdown-menu';
import { cn } from '../../lib/utils';

export const DropdownMenu = Menu.Root;
export const DropdownMenuTrigger = Menu.Trigger;

export function DropdownMenuContent({ className, sideOffset = 6, ...props }) {
  return (
    <Menu.Portal>
      <Menu.Content sideOffset={sideOffset} className={cn('z-[1400] min-w-44 rounded-[10px] bg-card p-1 shadow-pop animate-[pm-fade_.12s]', className)} {...props} />
    </Menu.Portal>
  );
}
export function DropdownMenuItem({ className, ...props }) {
  return <Menu.Item className={cn('flex cursor-pointer select-none items-center gap-2 rounded-md px-2.5 py-2 text-[13px] text-foreground outline-none data-[highlighted]:bg-accent [&_svg]:size-4', className)} {...props} />;
}
