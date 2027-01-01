import { BellOff, Play, Volume2, VolumeX } from 'lucide-react';
import { VOLUMES, useAlarm } from '../lib/alarm';
import { cn } from '../lib/utils';
import { Button } from './shadcn/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './shadcn/dropdown-menu';
import { Dot, Segmented } from './shadcn/primitives';

export default function AlarmButton({ config }) {
  const a = useAlarm(config);
  const ringing = a.on && !a.paused && a.active.length > 0;
  const needTap = a.on && !a.paused && a.blocked;
  const label = !a.on ? '报警音已关闭' : a.paused ? '报警通知已暂停，不会响' : needTap ? '报警音待开启：点一下页面即可' : ringing ? '正在报警' : '报警音已开启';
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="报警音" title={label} className={cn('relative max-[900px]:size-9', ringing && 'text-danger', (!a.on || a.paused) && 'text-muted')}>
          {a.on && !a.paused ? <Volume2 className={ringing ? 'animate-pulse' : ''} /> : <VolumeX />}
          {needTap && <Dot tone="warn" className="absolute right-1 top-1" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <div className="flex flex-col gap-2.5 border-b border-line px-2.5 pb-3 pt-2 text-[13px]">
          <label className="flex cursor-pointer items-center justify-between font-semibold">报警音<input type="checkbox" className="size-4 accent-primary" checked={a.on} onChange={(e) => a.update({ on: e.target.checked })} /></label>
          <div className="flex items-center justify-between"><span>音量</span><Segmented label="音量" value={a.volume} onChange={(volume) => a.update({ volume })} options={VOLUMES} /></div>
          <p className="text-xs leading-relaxed text-muted">{a.paused ? '报警通知总开关已关闭，报警音同时暂停。' : needTap ? '浏览器要求先点一下页面才能出声，打开页面后点一次即可。' : '有新报警时响铃，严重报警每分钟提醒一次，恢复时轻响一声。已确认或已屏蔽的不响。'}</p>
        </div>
        {ringing && <DropdownMenuItem className="text-danger" onSelect={a.silence}><BellOff />当前 {a.active.length} 个报警不再响</DropdownMenuItem>}
        <DropdownMenuItem onSelect={(e) => { e.preventDefault(); a.test('critical'); }}><Play />试听报警音</DropdownMenuItem>
        <DropdownMenuItem onSelect={(e) => { e.preventDefault(); a.test('recover'); }}><Play />试听恢复音</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
