// Safe zero-eval calculator, unit converter, and lazy FX currency converter for Command Palette.

export const FX_CACHE_KEY = 'slate_fx_rates_cache';
const FX_TTL_MS = 12 * 60 * 60 * 1000;
const FX_FAIL_COOLDOWN_MS = 5 * 60 * 1000;
const FX_API_URL = 'https://open.er-api.com/v6/latest/USD';

const FALLBACK_USD_RATES = {
  USD: 1,
  EUR: 0.92,
  UAH: 41.5,
  GBP: 0.79,
  PLN: 4.02,
  CHF: 0.88,
  JPY: 152.0,
  CAD: 1.38,
  AUD: 1.53,
  CZK: 23.4,
  TRY: 34.5,
  CNY: 7.25,
  KZT: 495.0,
};

let lastFxFailAt = 0;
let inFlightFxRefresh = null;

function readStorage(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

function loadFxCache() {
  const raw = readStorage(FX_CACHE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.updatedAt === 'number' &&
      parsed.rates &&
      typeof parsed.rates === 'object'
    ) {
      return parsed;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function getEffectiveFxState() {
  const cached = loadFxCache();
  const now = Date.now();
  const isFresh = Boolean(cached && now - cached.updatedAt < FX_TTL_MS);
  const rates = { ...FALLBACK_USD_RATES };
  if (cached?.rates) {
    for (const code of Object.keys(FALLBACK_USD_RATES)) {
      const val = Number(cached.rates[code]);
      if (Number.isFinite(val) && val > 0) rates[code] = val;
    }
  }
  const canRetry = now - lastFxFailAt >= FX_FAIL_COOLDOWN_MS;
  return {
    rates,
    isLive: Boolean(cached),
    needsRefresh: !isFresh && canRetry,
  };
}

export async function refreshCurrencyRatesIfNeeded() {
  const state = getEffectiveFxState();
  if (!state.needsRefresh) return false;
  if (inFlightFxRefresh) return inFlightFxRefresh;

  inFlightFxRefresh = (async () => {
    try {
      if (typeof fetch !== 'function') return false;
      const opts = {};
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        opts.signal = AbortSignal.timeout(3000);
      }
      const res = await fetch(FX_API_URL, opts);
      if (!res.ok) {
        lastFxFailAt = Date.now();
        return false;
      }
      const data = await res.json();
      if (data?.result !== 'success' || !data?.rates || typeof data.rates !== 'object') {
        lastFxFailAt = Date.now();
        return false;
      }
      const filtered = {};
      for (const code of Object.keys(FALLBACK_USD_RATES)) {
        const val = Number(data.rates[code]);
        if (Number.isFinite(val) && val > 0) filtered[code] = val;
      }
      if (!filtered.USD) filtered.USD = 1;
      writeStorage(FX_CACHE_KEY, JSON.stringify({ updatedAt: Date.now(), rates: filtered }));
      return true;
    } catch {
      lastFxFailAt = Date.now();
      return false;
    } finally {
      inFlightFxRefresh = null;
    }
  })();

  return inFlightFxRefresh;
}

// --- Number formatting -----------------------------------------------------

function cleanFloat(n, maxFrac = 10) {
  if (!Number.isFinite(n)) return null;
  if (Math.abs(n) < 1e-12) return 0;
  const sig = Number(n.toPrecision(12));
  if (Math.abs(sig) >= 1e15) return sig;
  const factor = 10 ** maxFrac;
  const rounded = Math.round(sig * factor) / factor;
  return Math.abs(rounded) < 1e-12 ? 0 : rounded;
}

function addThousandSpaces(numStr) {
  const [intPart, fracPart] = numStr.split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '\u202F');
  return fracPart !== undefined ? `${formattedInt}.${fracPart}` : formattedInt;
}

function formatMathValue(n) {
  const cleaned = cleanFloat(n, 8);
  if (cleaned === null) return null;
  const raw = Math.abs(cleaned) >= 1e12 || (cleaned !== 0 && Math.abs(cleaned) < 1e-6)
    ? cleaned.toExponential(6).replace(/\.?0+e/, 'e')
    : String(cleaned);
  return {
    copyValue: raw,
    displayValue: raw.includes('e') ? raw : addThousandSpaces(raw),
  };
}

function formatUnitValue(n) {
  const cleaned = cleanFloat(n, 4);
  if (cleaned === null) return null;
  const raw = Math.abs(cleaned) >= 1e12 || (cleaned !== 0 && Math.abs(cleaned) < 1e-5)
    ? cleaned.toExponential(4).replace(/\.?0+e/, 'e')
    : String(cleaned);
  return {
    copyValue: raw,
    displayValue: raw.includes('e') ? raw : addThousandSpaces(raw),
  };
}

function formatCurrencyValue(n) {
  if (!Number.isFinite(n)) return null;
  const abs = Math.abs(n);
  const decimals = abs > 0 && abs < 0.01 ? 4 : 2;
  const fixed = n.toFixed(decimals);
  const copyClean = Number(fixed).toString();
  return {
    copyValue: copyClean,
    displayValue: addThousandSpaces(fixed),
  };
}

function parseLocaleNumber(raw) {
  const norm = String(raw || '').trim().replace(/\s+/g, '').replace(',', '.');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(norm)) return null;
  const num = Number(norm);
  return Number.isFinite(num) ? num : null;
}

// --- Currency converter ----------------------------------------------------

// Alias dictionary using Unicode escapes for Cyrillic aliases to keep source ASCII-clean.
const CURRENCY_ALIASES = new Map([
  ['$', 'USD'], ['usd', 'USD'], ['us$', 'USD'],
  ['\u0434\u043e\u043b', 'USD'], ['\u0434\u043e\u043b\u043b', 'USD'],
  ['\u0434\u043e\u043b\u043b\u0430\u0440', 'USD'], ['\u0434\u043e\u043b\u043b\u0430\u0440\u0430', 'USD'],
  ['\u0434\u043e\u043b\u043b\u0430\u0440\u043e\u0432', 'USD'], ['\u0434\u043e\u043b\u0430\u0440', 'USD'],
  ['\u0434\u043e\u043b\u0430\u0440\u0430', 'USD'], ['\u0434\u043e\u043b\u0430\u0440\u0456\u0432', 'USD'],
  ['\u0431\u0430\u043a\u0441', 'USD'], ['\u0431\u0430\u043a\u0441\u043e\u0432', 'USD'],
  ['\u0431\u0430\u043a\u0441\u0456\u0432', 'USD'],
  ['\u20ac', 'EUR'], ['eur', 'EUR'],
  ['\u0435\u0432\u0440\u043e', 'EUR'], ['\u0454\u0432\u0440\u043e', 'EUR'],
  ['\u20b4', 'UAH'], ['uah', 'UAH'],
  ['\u0433\u0440\u043d', 'UAH'], ['\u0433\u0440\u0438\u0432\u043d\u0430', 'UAH'],
  ['\u0433\u0440\u0438\u0432\u043d\u0438', 'UAH'], ['\u0433\u0440\u0438\u0432\u0435\u043d', 'UAH'],
  ['\u0433\u0440\u0438\u0432\u043d\u044f', 'UAH'], ['\u0433\u0440\u0438\u0432\u043d\u0456', 'UAH'],
  ['\u0433\u0440\u0438\u0432\u0435\u043d\u044c', 'UAH'],
  ['\u00a3', 'GBP'], ['gbp', 'GBP'],
  ['z\u0142', 'PLN'], ['zl', 'PLN'], ['pln', 'PLN'],
  ['\u0437\u043b', 'PLN'], ['\u0437\u043b\u043e\u0442\u044b\u0439', 'PLN'],
  ['\u0437\u043b\u043e\u0442\u044b\u0445', 'PLN'], ['\u0437\u043b\u043e\u0442\u0438\u0439', 'PLN'],
  ['\u0437\u043b\u043e\u0442\u0438\u0445', 'PLN'],
  ['chf', 'CHF'],
  ['\u00a5', 'JPY'], ['jpy', 'JPY'],
  ['cad', 'CAD'],
  ['aud', 'AUD'],
  ['czk', 'CZK'],
  ['\u20ba', 'TRY'], ['try', 'TRY'],
  ['cny', 'CNY'],
  ['\u20b8', 'KZT'], ['kzt', 'KZT'], ['\u0442\u0435\u043d\u0433\u0435', 'KZT'],
]);

function resolveCurrency(token) {
  const clean = String(token || '').trim().toLowerCase().replace(/\.$/, '');
  return CURRENCY_ALIASES.get(clean) || null;
}

const CONNECTOR_RE_PART = '(?:to|in|\u0432|->|=>|=)';

function tryCurrencyQuery(raw) {
  const q = raw.trim();
  let amount = null;
  let fromCode = null;
  let toCode = null;

  // 1) Prefix symbol with target: "$150 to uah", "$150 uah"
  let m = q.match(
    new RegExp(`^([$\u20ac\u20b4\u00a3\u00a5\u20ba\u20b8])\\s*(\\d+(?:[.,]\\d+)?)(?:\\s+${CONNECTOR_RE_PART}\\s+|\\s+)(\\S+)$`, 'i'),
  );
  if (m) {
    fromCode = resolveCurrency(m[1]);
    amount = parseLocaleNumber(m[2]);
    toCode = resolveCurrency(m[3]);
  }

  // 2) Prefix symbol standalone: "$150", "€50"
  if (!fromCode) {
    m = q.match(/^([$\u20ac\u20b4\u00a3\u00a5\u20ba\u20b8])\s*(\d+(?:[.,]\d+)?)$/);
    if (m) {
      fromCode = resolveCurrency(m[1]);
      amount = parseLocaleNumber(m[2]);
      toCode = fromCode === 'UAH' ? 'USD' : 'UAH';
    }
  }

  // 3) Amount + from + connector + to: "150 usd to uah", "100$ в грн", "50 eur -> pln"
  if (!fromCode) {
    m = q.match(
      new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*([^\\d\\s]+?)\\s+${CONNECTOR_RE_PART}\\s+(\\S+)$`, 'i'),
    );
    if (m) {
      const f = resolveCurrency(m[2]);
      const t = resolveCurrency(m[3]);
      if (f && t) {
        amount = parseLocaleNumber(m[1]);
        fromCode = f;
        toCode = t;
      }
    }
  }

  // 4) Amount + from + space + to: "150 usd uah", "100$ грн"
  if (!fromCode) {
    m = q.match(/^(\d+(?:[.,]\d+)?)\s*([^\d\s]+?)\s+(\S+)$/i);
    if (m) {
      const f = resolveCurrency(m[2]);
      const t = resolveCurrency(m[3]);
      if (f && t) {
        amount = parseLocaleNumber(m[1]);
        fromCode = f;
        toCode = t;
      }
    }
  }

  // 5) Short form without target: "150$", "100 eur", "2500 грн"
  if (!fromCode) {
    m = q.match(/^(\d+(?:[.,]\d+)?)\s*([^\d\s]+)$/i);
    if (m) {
      const f = resolveCurrency(m[2]);
      if (f) {
        amount = parseLocaleNumber(m[1]);
        fromCode = f;
        toCode = f === 'UAH' ? 'USD' : 'UAH';
      }
    }
  }

  if (amount === null || !fromCode || !toCode || fromCode === toCode) return null;

  const fx = getEffectiveFxState();
  const rFrom = fx.rates[fromCode];
  const rTo = fx.rates[toCode];
  if (!rFrom || !rTo) return null;

  const converted = (amount / rFrom) * rTo;
  const fmt = formatCurrencyValue(converted);
  if (!fmt) return null;

  return {
    kind: 'currency',
    expression: `${addThousandSpaces(String(amount))} ${fromCode} \u2192 ${toCode}`,
    displayValue: `${fmt.displayValue} ${toCode}`,
    copyValue: fmt.copyValue,
    isOfflineRate: !fx.isLive,
    needsFxRefresh: fx.needsRefresh,
  };
}

// --- Unit converter --------------------------------------------------------

function makeUnitCategory(units) {
  const aliasMap = new Map();
  for (const u of units) {
    for (const a of u.aliases) aliasMap.set(a, u);
  }
  return aliasMap;
}

const UNIT_CATEGORIES = [
  {
    name: 'length',
    map: makeUnitCategory([
      { label: 'mm', factor: 0.001, aliases: ['mm', '\u043c\u043c', 'millimeter', 'millimeters'] },
      { label: 'cm', factor: 0.01, aliases: ['cm', '\u0441\u043c', 'centimeter', 'centimeters'] },
      { label: 'm', factor: 1, aliases: ['m', '\u043c', 'meter', 'meters', '\u043c\u0435\u0442\u0440', '\u043c\u0435\u0442\u0440\u0430', '\u043c\u0435\u0442\u0440\u043e\u0432', '\u043c\u0435\u0442\u0440\u0456\u0432'] },
      { label: 'km', factor: 1000, aliases: ['km', '\u043a\u043c', 'kilometer', 'kilometers', '\u043a\u0438\u043b\u043e\u043c\u0435\u0442\u0440', '\u043a\u0456\u043b\u043e\u043c\u0435\u0442\u0440'] },
      { label: 'in', factor: 0.0254, aliases: ['in', 'inch', 'inches', '\u0434\u044e\u0439\u043c', '\u0434\u044e\u0439\u043c\u0430', '\u0434\u044e\u0439\u043c\u043e\u0432', '\u0434\u044e\u0439\u043c\u0456\u0432'] },
      { label: 'ft', factor: 0.3048, aliases: ['ft', 'foot', 'feet', '\u0444\u0443\u0442', '\u0444\u0443\u0442\u0430', '\u0444\u0443\u0442\u043e\u0432', '\u0444\u0443\u0442\u0456\u0432'] },
      { label: 'yd', factor: 0.9144, aliases: ['yd', 'yard', 'yards', '\u044f\u0440\u0434', '\u044f\u0440\u0434\u0430', '\u044f\u0440\u0434\u043e\u0432', '\u044f\u0440\u0434\u0456\u0432'] },
      { label: 'mi', factor: 1609.344, aliases: ['mi', 'mile', 'miles', '\u043c\u0438\u043b\u044f', '\u043c\u0438\u043b\u0438', '\u043c\u0438\u043b\u044c', '\u043c\u0456\u043b\u044f', '\u043c\u0456\u043b\u0456', '\u043c\u0456\u043b\u044c'] },
    ]),
  },
  {
    name: 'weight',
    map: makeUnitCategory([
      { label: 'mg', factor: 0.001, aliases: ['mg', '\u043c\u0433'] },
      { label: 'g', factor: 1, aliases: ['g', '\u0433', '\u0433\u0440', 'gram', 'grams', '\u0433\u0440\u0430\u043c\u043c', '\u0433\u0440\u0430\u043c'] },
      { label: 'kg', factor: 1000, aliases: ['kg', '\u043a\u0433', 'kilogram', 'kilograms', '\u043a\u0438\u043b\u043e\u0433\u0440\u0430\u043c\u043c', '\u043a\u0456\u043b\u043e\u0433\u0440\u0430\u043c'] },
      { label: 't', factor: 1e6, aliases: ['t', '\u0442', 'ton', 'tons', 'tonne', '\u0442\u043e\u043d\u043d\u0430', '\u0442\u043e\u043d\u043d'] },
      { label: 'oz', factor: 28.349523125, aliases: ['oz', 'ounce', 'ounces', '\u0443\u043d\u0446\u0438\u044f', '\u0443\u043d\u0446\u0438\u0439', '\u0443\u043d\u0446\u0456\u044f', '\u0443\u043d\u0446\u0456\u0439'] },
      { label: 'lb', factor: 453.59237, aliases: ['lb', 'lbs', 'pound', 'pounds', '\u0444\u0443\u043d\u0442', '\u0444\u0443\u043d\u0442\u0430', '\u0444\u0443\u043d\u0442\u043e\u0432', '\u0444\u0443\u043d\u0442\u0456\u0432'] },
    ]),
  },
  {
    name: 'temperature',
    isTemp: true,
    map: makeUnitCategory([
      { label: '\u00b0C', code: 'c', aliases: ['c', '\u00b0c', 'celsius', '\u0446\u0435\u043b\u044c\u0441\u0438\u0439', '\u0446\u0435\u043b\u044c\u0441\u0456\u0439'] },
      { label: '\u00b0F', code: 'f', aliases: ['f', '\u00b0f', 'fahrenheit', '\u0444\u0430\u0440\u0435\u043d\u0433\u0435\u0439\u0442'] },
      { label: 'K', code: 'k', aliases: ['k', '\u00b0k', 'kelvin', '\u043a\u0435\u043b\u044c\u0432\u0438\u043d', '\u043a\u0435\u043b\u044c\u0432\u0456\u043d'] },
    ]),
  },
  {
    name: 'data',
    map: makeUnitCategory([
      { label: 'B', factor: 1, aliases: ['b', '\u0431', 'byte', 'bytes', '\u0431\u0430\u0439\u0442'] },
      { label: 'KB', factor: 1024, aliases: ['kb', '\u043a\u0431', 'kib', 'kilobyte'] },
      { label: 'MB', factor: 1024 ** 2, aliases: ['mb', '\u043c\u0431', 'mib', 'megabyte'] },
      { label: 'GB', factor: 1024 ** 3, aliases: ['gb', '\u0433\u0431', 'gib', 'gigabyte'] },
      { label: 'TB', factor: 1024 ** 4, aliases: ['tb', '\u0442\u0431', 'tib', 'terabyte'] },
    ]),
  },
  {
    name: 'time',
    map: makeUnitCategory([
      { label: 'ms', factor: 0.001, aliases: ['ms', '\u043c\u0441', 'millisecond', 'milliseconds'] },
      { label: 's', factor: 1, aliases: ['s', 'sec', 'secs', 'second', 'seconds', '\u0441', '\u0441\u0435\u043a', '\u0441\u0435\u043a\u0443\u043d\u0434'] },
      { label: 'min', factor: 60, aliases: ['min', 'mins', 'minute', 'minutes', '\u043c\u0438\u043d', '\u0445\u0432', '\u043c\u0438\u043d\u0443\u0442', '\u0445\u0432\u0438\u043b\u0438\u043d'] },
      { label: 'h', factor: 3600, aliases: ['h', 'hr', 'hrs', 'hour', 'hours', '\u0447', '\u0447\u0430\u0441', '\u0447\u0430\u0441\u043e\u0432', '\u0433\u043e\u0434', '\u0433\u043e\u0434\u0438\u043d'] },
      { label: 'd', factor: 86400, aliases: ['d', 'day', 'days', '\u0434', '\u0434\u043d', '\u0434\u0435\u043d\u044c', '\u0434\u043d\u0435\u0439', '\u0434\u043d\u0456\u0432'] },
      { label: 'w', factor: 604800, aliases: ['w', 'wk', 'week', 'weeks', '\u043d\u0435\u0434', '\u043d\u0435\u0434\u0435\u043b\u044f', '\u043d\u0435\u0434\u0435\u043b\u044c', '\u0442\u0438\u0436', '\u0442\u0438\u0436\u0434\u0435\u043d\u044c', '\u0442\u0438\u0436\u043d\u0456\u0432'] },
    ]),
  },
  {
    name: 'speed',
    map: makeUnitCategory([
      { label: 'km/h', factor: 1 / 3.6, aliases: ['km/h', 'kmh', 'kph', '\u043a\u043c/\u0447', '\u043a\u043c/\u0433\u043e\u0434'] },
      { label: 'm/s', factor: 1, aliases: ['m/s', 'ms', 'mps', '\u043c/\u0441'] },
      { label: 'mph', factor: 0.44704, aliases: ['mph', 'mi/h'] },
      { label: 'kn', factor: 1852 / 3600, aliases: ['kn', 'kt', 'knot', 'knots', '\u0443\u0437\u0435\u043b', '\u0443\u0437\u043b\u043e\u0432', '\u0432\u0443\u0437\u043e\u043b', '\u0432\u0443\u0437\u043b\u0456\u0432'] },
    ]),
  },
  {
    name: 'screen',
    map: makeUnitCategory([
      { label: 'px', factor: 1, aliases: ['px', '\u043f\u043a\u0441'] },
      { label: 'rem', factor: 16, aliases: ['rem'] },
      { label: 'pt', factor: 96 / 72, aliases: ['pt', '\u043f\u0442'] },
    ]),
  },
];

function convertTemperature(value, fromCode, toCode) {
  let c = value;
  if (fromCode === 'f') c = ((value - 32) * 5) / 9;
  else if (fromCode === 'k') c = value - 273.15;

  if (toCode === 'c') return c;
  if (toCode === 'f') return (c * 9) / 5 + 32;
  if (toCode === 'k') return c + 273.15;
  return null;
}

function tryUnitQuery(raw) {
  const q = raw.trim();
  let amountStr = null;
  let fromRaw = null;
  let toRaw = null;

  let m = q.match(
    new RegExp(`^([+-]?\\d+(?:[.,]\\d+)?)\\s*([^\\d\\s]+?)\\s+${CONNECTOR_RE_PART}\\s+(\\S+)$`, 'i'),
  );
  if (m) {
    [, amountStr, fromRaw, toRaw] = m;
  } else {
    m = q.match(/^([+-]?\d+(?:[.,]\d+)?)\s*([^\d\s]+?)\s+(\S+)$/i);
    if (m) [, amountStr, fromRaw, toRaw] = m;
  }

  if (!amountStr || !fromRaw || !toRaw) return null;
  const amount = parseLocaleNumber(amountStr);
  if (amount === null) return null;

  const fromKey = fromRaw.trim().toLowerCase().replace(/\.$/, '');
  const toKey = toRaw.trim().toLowerCase().replace(/\.$/, '');

  for (const cat of UNIT_CATEGORIES) {
    const uFrom = cat.map.get(fromKey);
    const uTo = cat.map.get(toKey);
    if (!uFrom || !uTo || uFrom === uTo) continue;

    const result = cat.isTemp
      ? convertTemperature(amount, uFrom.code, uTo.code)
      : (amount * uFrom.factor) / uTo.factor;
    if (result === null || !Number.isFinite(result)) return null;

    const fmt = formatUnitValue(result);
    if (!fmt) return null;

    return {
      kind: 'unit',
      expression: `${addThousandSpaces(String(amount))} ${uFrom.label} \u2192 ${uTo.label}`,
      displayValue: `${fmt.displayValue} ${uTo.label}`,
      copyValue: fmt.copyValue,
    };
  }
  return null;
}

// --- Safe Recursive-Descent Math Parser (ZERO eval / Function) -------------

const MATH_CONSTS = {
  pi: Math.PI,
  e: Math.E,
};

const MATH_FUNCS = {
  sqrt: (a) => (a.length === 1 && a[0] >= 0 ? Math.sqrt(a[0]) : NaN),
  abs: (a) => (a.length === 1 ? Math.abs(a[0]) : NaN),
  round: (a) => (a.length === 1 ? Math.round(a[0]) : NaN),
  floor: (a) => (a.length === 1 ? Math.floor(a[0]) : NaN),
  ceil: (a) => (a.length === 1 ? Math.ceil(a[0]) : NaN),
  sin: (a) => (a.length === 1 ? Math.sin(a[0]) : NaN),
  cos: (a) => (a.length === 1 ? Math.cos(a[0]) : NaN),
  tan: (a) => (a.length === 1 ? Math.tan(a[0]) : NaN),
  log: (a) => (a.length === 1 && a[0] > 0 ? Math.log10(a[0]) : NaN),
  ln: (a) => (a.length === 1 && a[0] > 0 ? Math.log(a[0]) : NaN),
  min: (a) => (a.length >= 1 ? Math.min(...a) : NaN),
  max: (a) => (a.length >= 1 ? Math.max(...a) : NaN),
};

function tokenizeMath(expr) {
  const tokens = [];
  let i = 0;
  let hasOperatorOrFunc = false;

  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let start = i;
      let dots = 0;
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        if (expr[i] === '.') dots += 1;
        i += 1;
      }
      if (dots > 1) return null;
      const num = Number(expr.slice(start, i));
      if (!Number.isFinite(num)) return null;
      tokens.push({ type: 'num', value: num });
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let start = i;
      while (i < expr.length && /[a-zA-Z]/.test(expr[i])) i += 1;
      const ident = expr.slice(start, i).toLowerCase();
      if (Object.prototype.hasOwnProperty.call(MATH_FUNCS, ident)) {
        hasOperatorOrFunc = true;
        tokens.push({ type: 'func', value: ident });
      } else if (Object.prototype.hasOwnProperty.call(MATH_CONSTS, ident)) {
        tokens.push({ type: 'const', value: ident });
      } else {
        return null;
      }
      continue;
    }
    if ('+-*/^%(),'.includes(ch)) {
      if ('+-*/^%'.includes(ch)) hasOperatorOrFunc = true;
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    return null;
  }

  return tokens.length > 0 ? { tokens, hasOperatorOrFunc } : null;
}

function evaluateMathTokens(tokens) {
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];

  const canStartPrimary = (tok) =>
    Boolean(
      tok &&
        (tok.type === 'num' ||
          tok.type === 'const' ||
          tok.type === 'func' ||
          (tok.type === 'op' && (tok.value === '(' || tok.value === '+' || tok.value === '-'))),
    );

  function parseExpression() {
    return parseAddSub();
  }

  function parseAddSub() {
    const leftTerm = parseMulDiv();
    if (leftTerm === null) return null;
    let acc = leftTerm.isPercent ? leftTerm.value / 100 : leftTerm.value;

    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const rightTerm = parseMulDiv();
      if (rightTerm === null) return null;
      if (rightTerm.isPercent) {
        const delta = acc * (rightTerm.value / 100);
        acc = op === '+' ? acc + delta : acc - delta;
      } else {
        acc = op === '+' ? acc + rightTerm.value : acc - rightTerm.value;
      }
      if (!Number.isFinite(acc)) return null;
    }
    return acc;
  }

  function parseMulDiv() {
    const first = parseUnary();
    if (first === null) return null;

    // Check trailing postfix '%' on a single term (e.g. "200 + 15%" -> preserve isPercent for AddSub)
    if (peek()?.type === 'op' && peek().value === '%' && !canStartPrimary(tokens[pos + 1])) {
      consume();
      if (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/')) {
        let acc = first / 100;
        while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
          const op = consume().value;
          const rhs = parseUnary();
          if (rhs === null) return null;
          let rhsVal = rhs;
          if (peek()?.type === 'op' && peek().value === '%' && !canStartPrimary(tokens[pos + 1])) {
            consume();
            rhsVal = rhs / 100;
          }
          if (op === '*') acc *= rhsVal;
          else if (op === '/') {
            if (rhsVal === 0) return null;
            acc /= rhsVal;
          } else {
            if (rhsVal === 0) return null;
            acc %= rhsVal;
          }
          if (!Number.isFinite(acc)) return null;
        }
        return { value: acc, isPercent: false };
      }
      return { value: first, isPercent: true };
    }

    let acc = first;
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = consume().value;
      const rhs = parseUnary();
      if (rhs === null) return null;
      let rhsVal = rhs;
      if (peek()?.type === 'op' && peek().value === '%' && !canStartPrimary(tokens[pos + 1])) {
        consume();
        rhsVal = rhs / 100;
      }
      if (op === '*') {
        acc *= rhsVal;
      } else if (op === '/') {
        if (rhsVal === 0) return null;
        acc /= rhsVal;
      } else {
        if (rhsVal === 0) return null;
        acc %= rhsVal;
      }
      if (!Number.isFinite(acc)) return null;
    }
    return { value: acc, isPercent: false };
  }

  function parseUnary() {
    if (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const val = parseUnary();
      if (val === null) return null;
      return op === '-' ? -val : val;
    }
    return parsePower();
  }

  function parsePower() {
    const base = parsePrimary();
    if (base === null) return null;
    if (peek()?.type === 'op' && peek().value === '^') {
      consume();
      const exp = parseUnary();
      if (exp === null) return null;
      const res = base ** exp;
      return Number.isFinite(res) ? res : null;
    }
    return base;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) return null;

    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === 'const') {
      consume();
      return MATH_CONSTS[tok.value];
    }
    if (tok.type === 'func') {
      consume();
      if (peek()?.type !== 'op' || peek().value !== '(') return null;
      consume();
      const args = [];
      if (!(peek()?.type === 'op' && peek().value === ')')) {
        while (true) {
          const arg = parseExpression();
          if (arg === null) return null;
          args.push(arg);
          if (peek()?.type === 'op' && peek().value === ',') {
            consume();
            continue;
          }
          break;
        }
      }
      if (peek()?.type !== 'op' || peek().value !== ')') return null;
      consume();
      const out = MATH_FUNCS[tok.value](args);
      return Number.isFinite(out) ? out : null;
    }
    if (tok.type === 'op' && tok.value === '(') {
      consume();
      const inner = parseExpression();
      if (inner === null) return null;
      if (peek()?.type !== 'op' || peek().value !== ')') return null;
      consume();
      return inner;
    }
    return null;
  }

  const value = parseExpression();
  if (value === null || pos !== tokens.length || !Number.isFinite(value)) return null;
  return value;
}

function normalizeMathSource(raw) {
  let s = raw
    .replace(/\u00d7/g, '*')
    .replace(/\u00f7/g, '/')
    .replace(/[\u2212\u2013\u2014]/g, '-');
  if (!/\b(?:min|max)\s*\(/i.test(s)) {
    s = s.replace(/(\d),(\d)/g, '$1.$2');
  }
  return s.trim();
}

function prettifyExpression(expr) {
  return expr
    .replace(/\s+/g, ' ')
    .replace(/\*/g, '\u00d7')
    .replace(/\//g, '\u00f7')
    .trim();
}

function tryMathQuery(raw) {
  const trimmed = raw.trim();
  const forcedMath = trimmed.startsWith('=');
  const body = forcedMath ? trimmed.slice(1).trim() : trimmed;
  if (!body) return null;

  // Human percentage phrase: "15% of 200", "15% от 200", "15% від 200"
  const pctMatch = body.match(
    /^([+-]?\d+(?:[.,]\d+)?)\s*%\s*(?:of|\u043e\u0442|\u0432\u0456\u0434)\s+(.+)$/i,
  );
  if (pctMatch) {
    const pct = parseLocaleNumber(pctMatch[1]);
    const rhsExpr = normalizeMathSource(pctMatch[2]);
    const rhsTok = tokenizeMath(rhsExpr);
    if (pct === null || !rhsTok) return null;
    const rhsVal = evaluateMathTokens(rhsTok.tokens);
    if (rhsVal === null) return null;
    const fmt = formatMathValue((pct / 100) * rhsVal);
    if (!fmt) return null;
    return {
      kind: 'math',
      expression: `${pct}% \u00d7 ${prettifyExpression(rhsExpr)}`,
      displayValue: fmt.displayValue,
      copyValue: fmt.copyValue,
    };
  }

  const normalized = normalizeMathSource(body);
  const lexed = tokenizeMath(normalized);
  if (!lexed) return null;

  // Guard against plain single numbers/constants ("7", "2026", "e") unless prefixed with '='.
  if (!forcedMath && !lexed.hasOperatorOrFunc) return null;
  if (!forcedMath && lexed.tokens.length === 2 && lexed.tokens[0].type === 'op' && lexed.tokens[1].type === 'num') {
    return null;
  }

  const result = evaluateMathTokens(lexed.tokens);
  if (result === null) return null;

  const fmt = formatMathValue(result);
  if (!fmt) return null;

  return {
    kind: 'math',
    expression: prettifyExpression(normalized),
    displayValue: fmt.displayValue,
    copyValue: fmt.copyValue,
  };
}

// --- Public entry point ----------------------------------------------------

export function evaluatePaletteQuery(rawQuery, _lang = 'en') {
  const q = String(rawQuery || '').trim();
  if (!q || q.length > 140) return null;

  if (!q.startsWith('=')) {
    const fx = tryCurrencyQuery(q);
    if (fx) return fx;

    const unit = tryUnitQuery(q);
    if (unit) return unit;
  }

  return tryMathQuery(q);
}
