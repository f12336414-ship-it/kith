import { DEFAULT_QQBOT_CONFIG } from '../../contracts/settings-types.js';
import { QqBotChannel } from './qqbot-channel.js';
import { QqQrBindManager } from './qqbot-qr.js';
import { WeixinChannel, type WeixinChannelDeps } from './weixin-channel.js';

export function createImChannels(deps: WeixinChannelDeps & {
  sendMessage: (text: string, requestId?: string) => Promise<{ messageId: string; reply: string }>;
}) {
  const { settings, secrets, sendMessage, stopActive, tryHandleApproval } = deps;
  const qqBotChannel = new QqBotChannel({ settings, secrets, sendMessage, stopActive, tryHandleApproval });
  const qqQrBind = new QqQrBindManager({
    onBound: async (appId, secret) => {
      const cur = settings.get();
      const prev = cur.im.qqBot ?? DEFAULT_QQBOT_CONFIG;
      secrets.set(prev.appSecretName || 'QQBOT_APP_SECRET', secret);
      settings.update({ im: { ...cur.im, qqBot: { ...prev, enabled: true, mode: 'websocket', allowedOpenIds: prev.appId === appId ? prev.allowedOpenIds : [], appId } } });
      await qqBotChannel.reload();
    },
  });
  return { qqBotChannel, qqQrBind, weixinChannel: new WeixinChannel(deps) };
}
