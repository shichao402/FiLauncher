import * as React from 'react';
import { Button as Primitive } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
const variants=cva('inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 cursor-pointer',{
  variants:{variant:{default:'bg-primary text-primary-foreground hover:opacity-90',outline:'border border-border bg-card hover:bg-accent',ghost:'hover:bg-accent',destructive:'bg-destructive text-white hover:opacity-90'},size:{default:'h-9 px-3',sm:'h-8 px-2.5 text-xs',icon:'h-9 w-9'}},defaultVariants:{variant:'outline',size:'default'}});
export function Button({className,variant,size,...props}:React.ComponentProps<typeof Primitive>&VariantProps<typeof variants>) {
  return <Primitive data-slot="button" className={twMerge(clsx(variants({variant,size}),className))} {...props}/>;
}
