import { cn } from '../../lib/utils';

export function Card({ className, ...props }) {
  return <div className={cn('min-w-0 rounded-[10px] border border-border bg-card shadow-card', className)} {...props} />;
}

const TAG = {
  ok: 'bg-primary-soft text-primary-ink',
  warn: 'bg-warn-soft text-warn',
  bad: 'bg-danger-soft text-danger',
  neutral: 'bg-accent text-secondary',
};
export function Tag({ tone = 'neutral', className, ...props }) {
  return <span className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-[5px] px-[7px] py-0.5 text-[11.5px] font-medium', TAG[tone], className)} {...props} />;
}

const DOT = { ok: 'bg-primary', warn: 'bg-warn-dot', bad: 'bg-danger', neutral: 'bg-muted' };
export function Dot({ tone = 'ok', className }) {
  return <span aria-hidden="true" className={cn('inline-block size-[7px] shrink-0 rounded-full', DOT[tone], className)} />;
}

export function Kbd({ className, ...props }) {
  return <kbd className={cn('rounded border border-border bg-background px-1.5 py-[3px] font-sans text-[11px] leading-none text-muted', className)} {...props} />;
}

/** 分段选择: 单选, 选中项浮起 */
export function Segmented({ value, onChange, options, label, className }) {
  return (
    <div role="radiogroup" aria-label={label} className={cn('inline-flex max-w-full overflow-x-auto rounded-[7px] border border-border bg-background p-0.5', className)}>
      {options.map((o) => (
        <button key={o.v} type="button" role="radio" aria-checked={o.v === value} title={o.title} onClick={() => onChange(o.v)}
          className={cn(
            'whitespace-nowrap rounded-[5px] px-2.5 py-[3px] text-[13px] text-secondary outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40 max-[900px]:py-1.5',
            o.v === value && 'bg-card font-medium text-foreground shadow-[0_1px_2px_rgba(0,0,0,.1)]',
          )}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Kpis({ items, className }) {
  return (
    <Card className={cn('grid grid-cols-2 overflow-hidden min-[901px]:flex', className)}>
      {items.map((k) => (
        <div key={k.label} className="-mb-px -mr-px min-w-0 flex-1 border-b border-r border-line px-4 py-3.5">
          <div className="truncate text-[12.5px] text-secondary">{k.label}</div>
          <div className={cn('mt-0.5 truncate text-[25px] font-semibold leading-tight tracking-tight tabular-nums max-[900px]:text-xl', k.tone === 'bad' && 'text-danger')}>
            {k.value}{k.unit && <span className="ml-1 text-sm font-medium text-muted">{k.unit}</span>}
          </div>
          {k.sub && <div className="truncate text-xs text-muted">{k.sub}</div>}
        </div>
      ))}
    </Card>
  );
}
