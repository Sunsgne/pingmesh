import { forwardRef } from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva } from 'class-variance-authority';
import { cn } from '../../lib/utils';

const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[7px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-primary text-white hover:bg-primary-ink',
        outline: 'border border-border bg-card text-foreground shadow-card hover:bg-accent',
        ghost: 'text-secondary hover:bg-accent hover:text-foreground',
      },
      size: {
        default: 'h-[30px] px-3 text-[13px] max-[900px]:h-9',
        icon: 'size-8',
      },
    },
    defaultVariants: { variant: 'outline', size: 'default' },
  },
);

export const Button = forwardRef(function Button({ className, variant, size, asChild = false, ...props }, ref) {
  const Comp = asChild ? Slot : 'button';
  return <Comp ref={ref} {...(asChild ? {} : { type: 'button' })} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
});
