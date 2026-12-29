import { escapeHtml as esc } from '../domain/html.js';
import { formatMoney } from '../domain/money.js';
import type { MarketIdentityFacts, OfferMoneyFact } from './market-projection.js';

/** Keep the minor-unit integer exact all the way to the printed decimal. */
function groupedWhole(whole: bigint): string {
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function sheetMoney(money: OfferMoneyFact): string {
  if (money.currency === 'RUB') return formatMoney(money.minor, money.currency);
  const value = BigInt(money.minor);
  if (value < 0n) throw new Error('Negative price sheet amount');
  if (money.currency === 'USD') {
    const whole = groupedWhole(value / 100n);
    const cents = (value % 100n).toString().padStart(2, '0');
    return `$${whole}.${cents}`;
  }
  if (money.currency === 'TWD') {
    const whole = groupedWhole(value / 100n);
    const cents = value % 100n;
    return cents === 0n ? `NT$${whole}` : `NT$${whole}.${cents.toString().padStart(2, '0')}`;
  }
  if (money.currency === 'KRW') return `₩${groupedWhole(value)}`;
  if (money.currency === 'JPY') return `¥${groupedWhole(value)}`;
  throw new Error('Unexpected price sheet currency');
}

/** Ordinary prices are one typographic unit. Only unusually large amounts need
 * optional breaks. Keep the final digits, fraction and ₽ together in either case. */
export function printedAmount(money: OfferMoneyFact): string {
  const amount = sheetMoney(money);
  if (amount.length <= 12) return esc(amount).replaceAll(' ', '&#160;');
  if (money.currency !== 'USD' && money.currency !== 'RUB') {
    return esc(amount).replaceAll(' ', '&#160;');
  }
  const dollars = money.currency === 'USD';
  const groups = (dollars ? amount : amount.slice(0, -2)).split(dollars ? ',' : ' ');
  const tail = groups.pop() ?? '';
  const lead = groups.map((part) => `${esc(part)}${dollars ? ',' : ' '}<wbr>`).join('');
  return `${lead}<span class="amount-end">${esc(tail)}${dollars ? '' : ' ₽'}</span>`;
}

interface LocalStamp {
  readonly date: string;
  readonly clock: string;
}

function localFormatter(russian: boolean, zone: string): (iso: string) => LocalStamp {
  const formatter = new Intl.DateTimeFormat(russian ? 'ru-RU' : 'en-US', {
    timeZone: zone, year: 'numeric', month: 'long', day: 'numeric',
    hour: russian ? '2-digit' : 'numeric', minute: '2-digit',
    hourCycle: russian ? 'h23' : 'h12', timeZoneName: 'short',
  });
  return (iso) => {
    const parts = formatter.formatToParts(new Date(iso));
    const part = (type: Intl.DateTimeFormatPartTypes): string => {
      const value = parts.find((item) => item.type === type)?.value;
      if (!value) throw new Error('Missing local date component');
      return value;
    };
    const day = part('day');
    const month = part('month');
    const year = part('year');
    const hm = `${part('hour')}:${part('minute')}`;
    return russian
      ? { date: `${day} ${month} ${year}`, clock: `${hm} МСК` }
      : { date: `${month} ${day}, ${year}`, clock: `${hm} ${part('dayPeriod')} ${part('timeZoneName')}` };
  };
}

function timeMarkup(iso: string, stamp: LocalStamp, showDate: boolean): string {
  const date = showDate
    ? `${esc(stamp.date)}, `
    : `<span class="sr">${esc(stamp.date)}, </span>`;
  return `<time datetime="${esc(iso)}">${date}<span class="clock">${esc(stamp.clock)}</span></time>`;
}

/** Only collapse dates against this market's own civil day, never the build day. */
export function marketClock(market: MarketIdentityFacts, asOf: string) {
  const local = localFormatter(market.key === 'ru-moscow', market.timezone);
  const edition = local(asOf);
  return {
    dateline: timeMarkup(asOf, edition, true),
    verification(iso: string): string {
      const stamp = local(iso);
      return timeMarkup(iso, stamp, stamp.date !== edition.date);
    },
  };
}

export function generatedTime(iso: string): string {
  const stamp = localFormatter(false, 'UTC')(iso);
  return timeMarkup(iso, stamp, true);
}

/** The undelivered manual notice has an editorial date, not a publication clock. */
export function manualDate(iso: string, zone: string): string {
  return esc(localFormatter(true, zone)(iso).date);
}
