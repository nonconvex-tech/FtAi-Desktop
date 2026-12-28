// QuickJS 没有 Intl，自带的 toLocaleString 不分千分位、悄悄忽略 timeZone，会给出看着对、其实错的结果。
// 这里补上脚本里常用的写法，输出与 V8 一致：
// - 数字：千分位、小数位数、百分比；货币一律写代码（USD 1,234.50），不带货币符号；
// - 日期：en-US、zh-CN 的常用部件与 timeZone；其他语言一律给没有歧义的 2024-01-02 03:04:05。
// zoneOffset(毫秒时间戳, 时区名) 由宿主语言一侧提供，返回偏移秒数，不认识的时区返回 undefined。
(function (zoneOffset) {
  'use strict';

  const define = (proto, name, value) =>
    Object.defineProperty(proto, name, { value, writable: true, configurable: true });
  const group = (digits) => digits.replace(/\B(?=(\d{3})+$)/g, ',');
  // 按十进制写法移动小数点，避开二进制浮点的误差（1.005 保留两位应得 1.01）
  const shift = (value, by) => {
    const [mantissa, exponent = 0] = String(value).split('e');
    return Number(mantissa + 'e' + (Number(exponent) + by));
  };
  const WHOLE_CURRENCIES = ['JPY', 'KRW', 'VND'];

  function fractionDigits(options, low, high) {
    const { minimumFractionDigits: min, maximumFractionDigits: max } = options;
    const least = min ?? Math.min(low, max ?? low);
    const most = max ?? Math.max(high, least);
    if (!(least >= 0 && least <= most && most <= 100)) {
      throw new RangeError('minimumFractionDigits or maximumFractionDigits is out of range');
    }
    return [Math.floor(least), Math.floor(most)];
  }

  function formatNumber(value, options) {
    if (Number.isNaN(value)) return 'NaN';
    const { style, currency } = options;
    if (style === 'currency' && typeof currency !== 'string') {
      throw new TypeError('Currency code is required with currency style.');
    }
    const code = style === 'currency' ? currency.toUpperCase() : '';
    const digits = code ? (WHOLE_CURRENCIES.includes(code) ? 0 : 2) : 0;
    const [least, most] = fractionDigits(options, digits, code ? digits : style === 'percent' ? 0 : 3);
    const size = shift(Math.abs(value), style === 'percent' ? 2 : 0);

    let whole = '∞';
    let fraction = '';
    if (Number.isFinite(size)) {
      const scaled = shift(size, most);
      // 超过 2^53 的部分已经没有小数可舍
      const rounded = scaled < Number.MAX_SAFE_INTEGER ? shift(Math.round(scaled), -most) : size;
      if (rounded >= 1e21) {
        whole = String(BigInt(rounded));
      } else {
        [whole, fraction = ''] = rounded.toFixed(most).split('.');
      }
      while (fraction.length > least && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
      if (options.useGrouping !== false) whole = group(whole);
    }
    const sign = value < 0 || Object.is(value, -0) ? '-' : '';
    const text = fraction ? whole + '.' + fraction : whole;
    return sign + (code ? code + ' ' : '') + text + (style === 'percent' ? '%' : '');
  }

  define(Number.prototype, 'toLocaleString', function toLocaleString(_locales, options) {
    return formatNumber(Number.prototype.valueOf.call(this), options ?? {});
  });
  define(BigInt.prototype, 'toLocaleString', function toLocaleString() {
    const digits = BigInt.prototype.toString.call(this);
    return digits.startsWith('-') ? '-' + group(digits.slice(1)) : group(digits);
  });

  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const DATE_PARTS = ['weekday', 'year', 'month', 'day'];
  const TIME_PARTS = ['hour', 'minute', 'second'];
  const pad = (value, style) => (style === '2-digit' ? String(value).padStart(2, '0') : String(value));

  function formatDatePart(at, wanted, language) {
    const month = at.getUTCMonth() + 1;
    const year = wanted.year && (wanted.year === '2-digit' ? pad(at.getUTCFullYear() % 100, '2-digit') : String(at.getUTCFullYear()));
    const day = wanted.day && pad(at.getUTCDate(), wanted.day);
    const named = wanted.month === 'long' || wanted.month === 'short';
    const weekday = WEEKDAYS[at.getUTCDay()];
    const join = (parts, separator) => parts.filter(Boolean).join(separator);
    if (language === 'zh') {
      const text = named
        ? join([year && year + '年', month + '月', day && day + '日'], '')
        : join([year, wanted.month && pad(month, wanted.month), day], '/');
      return text + (wanted.weekday ? (wanted.weekday === 'long' ? '星期' : '周') + '日一二三四五六'[at.getUTCDay()] : '');
    }
    if (language === 'en') {
      const name = named && (wanted.month === 'long' ? MONTHS[month - 1] : MONTHS[month - 1].slice(0, 3));
      const text = named
        ? join([join([name, day], ' '), year], day ? ', ' : ' ')
        : join([wanted.month && pad(month, wanted.month), day, year], '/');
      return join([wanted.weekday && (wanted.weekday === 'long' ? weekday : weekday.slice(0, 3)), text], ', ');
    }
    return join([year, wanted.month && pad(month, '2-digit'), wanted.day && pad(at.getUTCDate(), '2-digit')], '-');
  }

  function formatTimePart(at, wanted, half) {
    const hour = at.getUTCHours();
    const parts = [];
    if (wanted.hour) parts.push(half ? pad(hour % 12 || 12, wanted.hour) : pad(hour, '2-digit'));
    if (wanted.minute) parts.push(pad(at.getUTCMinutes(), '2-digit'));
    if (wanted.second) parts.push(pad(at.getUTCSeconds(), '2-digit'));
    return parts.join(':') + (half && wanted.hour ? (hour < 12 ? ' AM' : ' PM') : '');
  }

  // needs：一个部件都没点名时，缺省给日期、时间还是都给；同 Intl 的 required 与 defaults
  function formatDate(date, locales, options, needs) {
    const time = Date.prototype.getTime.call(date);
    if (Number.isNaN(time)) return 'Invalid Date';
    const { timeZone } = options;
    const offset = timeZone === undefined
      ? -Date.prototype.getTimezoneOffset.call(date) * 60
      : zoneOffset(time, String(timeZone));
    if (offset === undefined) throw new RangeError('Invalid time zone specified: ' + timeZone);
    const at = new Date(time + offset * 1000);

    const tag = String((Array.isArray(locales) ? locales[0] : locales) ?? 'en-US');
    const language = /^zh\b/.test(tag) ? 'zh' : tag === 'en' || tag === 'en-US' ? 'en' : 'iso';
    const wanted = {};
    for (const part of [...DATE_PARTS, ...TIME_PARTS]) {
      if (options[part] !== undefined) wanted[part] = options[part];
    }
    const checked = needs === 'date' ? DATE_PARTS : needs === 'time' ? TIME_PARTS : [...DATE_PARTS, ...TIME_PARTS];
    if (!checked.some((part) => wanted[part])) {
      if (needs !== 'time') wanted.year = wanted.month = wanted.day = 'numeric';
      if (needs !== 'date') wanted.hour = wanted.minute = wanted.second = 'numeric';
    }
    const half = options.hour12 ?? (options.hourCycle ? /^h1/.test(options.hourCycle) : language === 'en');
    const parts = [formatDatePart(at, wanted, language), formatTimePart(at, wanted, half)];
    return parts.filter(Boolean).join(language === 'en' ? ', ' : ' ');
  }

  for (const [name, needs] of [['toLocaleString', 'any'], ['toLocaleDateString', 'date'], ['toLocaleTimeString', 'time']]) {
    define(Date.prototype, name, {
      [name](locales, options) {
        return formatDate(this, locales, options ?? {}, needs);
      },
    }[name]);
  }
})
