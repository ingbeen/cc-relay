import type { Menu } from './menu';

export const MENU_COMMAND = 'cc-relay.menu';

export const COMMANDS: Readonly<Record<string, (menu: Menu) => Promise<void>>> = {
  [MENU_COMMAND]: menu => menu.open(),
  'cc-relay.addAccount': menu => menu.remedy({ kind: 'add' }),
  'cc-relay.swap': menu => menu.actOnAccount('swap', '지금 교체할 계정'),
  'cc-relay.pause': menu => menu.actOnAccount('pause', '보류하거나 재개할 계정'),
  'cc-relay.thresholds': menu => menu.actOnAccount('thresholds', '임계를 조정할 계정'),
  'cc-relay.order': menu => menu.actOnAccount('order', '순서를 바꿀 계정'),
  'cc-relay.alias': menu => menu.actOnAccount('alias', '별칭을 붙일 계정'),
  'cc-relay.login': menu => menu.actOnAccount('login', '다시 로그인할 계정'),
  'cc-relay.remove': menu => menu.actOnAccount('remove', '삭제할 계정'),
  'cc-relay.refresh': menu => menu.remedy({ kind: 'refresh' }),
  'cc-relay.recheck': menu => menu.remedy({ kind: 'recheck' }),
  'cc-relay.defaultThresholds': menu => menu.setDefaultThresholds(),
  'cc-relay.handoffPercent': menu => menu.setHandoffPercent(),
  'cc-relay.pollMinutes': menu => menu.setPollMinutes(),
};
