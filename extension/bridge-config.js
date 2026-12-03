// 两个扩展入口使用同一个地址和握手标识。
export const BRIDGE_PORTS = [18999];
export const BRIDGE_PRODUCT = 'personal-charming';

export function isBridgeWelcome(message) {
  return message?.type === 'welcome' && message.product === BRIDGE_PRODUCT;
}
