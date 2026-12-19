/**
 * Resolves the external payment deep link. Spin never processes payments; if
 * PAY_DEEPLINK_URL is not configured we fall back to the platform app store.
 */
import type { PublicConfigResponse } from '@spin/shared';

export function payAppUrl(
  config: Pick<PublicConfigResponse, 'payDeeplinkUrl'>,
  userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : '',
): string {
  if (config.payDeeplinkUrl) return config.payDeeplinkUrl;
  const isAndroid = /Android/i.test(userAgent);
  return isAndroid
    ? 'https://play.google.com/store/apps'
    : 'https://apps.apple.com/';
}
