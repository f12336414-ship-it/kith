import { isDeepStrictEqual as equal } from 'node:util';
import type { SettingsPort, SignalWatcherPort } from '../contracts/ports.js';
import type { KithSettings } from '../contracts/settings-types.js';

interface SettingsConsumers {
  settings: Pick<SettingsPort, 'get' | 'update'>;
  chatLane: { resetSession(reason: string): Promise<void> };
  signalWatcher: Pick<SignalWatcherPort, 'reload'>;
  qqBotChannel: { reload(): Promise<void> };
  weixinChannel: { reload(): Promise<void> };
}

function chatSettings(s: KithSettings) {
  return [s.chatEngine, s.chatEngine === 'acp' ? s.acp : s.modelProvider, s.network, s.persona];
}

export async function updateRuntimeSettings(patch: Partial<KithSettings>, deps: SettingsConsumers): Promise<KithSettings> {
  const before = deps.settings.get();
  const next = deps.settings.update(patch);
  if (!equal(before.radar, next.radar)) deps.signalWatcher.reload(next.radar);
  if (!equal(chatSettings(before), chatSettings(next))) await deps.chatLane.resetSession('settings updated');
  if (!equal(before.im.qqBot, next.im.qqBot)) await deps.qqBotChannel.reload();
  if (!equal(before.im.weixin, next.im.weixin)) await deps.weixinChannel.reload();
  return next;
}
