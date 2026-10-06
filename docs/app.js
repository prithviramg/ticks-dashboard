// Straddle dashboard: renders data/<index>/<date>.json (built by build_dashboard.py) with Plotly.js.
'use strict';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_END = '15:30:00'; // MARKET_CLOSE in build_dashboard.py
const STRIKE_SLOTS = 10; // --strike-0 .. --strike-9 in index.html
const SIDE_STYLE = {
  SELL: { symbol: 'triangle-down', color: '#cf222e' },
  BUY: { symbol: 'triangle-up', color: '#1a7f37' },
};
const MIXED_STYLE = { symbol: 'diamond', color: '#9a6700' }; // SELL and BUY in the same bucket
const LEG_DASH = { CE: 'dash', PE: 'dot' }; // a single leg; the straddle (CE + PE) is solid
const CACHE_DAYS = 8; // parsed days kept in memory (~4 MB each); older ones are re-fetched
// Expiry slots in day.slots; weeklies first so a contract that is both prefers its weekly slot.
const SLOTS = ['cw', 'nw', 'cm', 'nm'];
const SLOT_NAMES = { cw: 'This week', nw: 'Next week', cm: 'This month', nm: 'Next month' };
// Crests & troughs on EMA lines, from past data only: see TURN_METHODS and the turnsBy* functions.
const TURN_WINDOW_MIN = 20; // look-back for a line's recent mean curvature (2nd derivative) and move (prominence)
const TURN_WARMUP = 10; // values of history needed before anything is confirmed
// Default settings per method; the top bar shows them for the picked method and the viewer can change them.
const TURN_DEFAULTS = {
  curve: { slopeMin: 3, bend: 1 }, // slope over minutes; bend × recent mean |curvature|
  z: { zIn: 2, zOut: 1, windowMin: 20 }, // start beyond ±zIn, marked back inside ±zOut; mean/sd window
  prom: { prom: 10, distMin: 5 }, // reversal of prom × recent mean move; minutes between marks
};
const TURN_PARAMS_KEY = 'straddle.turnParams'; // localStorage: the viewer's settings, per method

/** "2026-10-06" -> "06 Oct" */
function shortDate(iso) {
  return `${iso.slice(8)} ${MONTHS[+iso.slice(5, 7) - 1]}`;
}

/** "2026-10-06" -> "06/10" */
function ddmm(iso) {
  return `${iso.slice(8)}/${iso.slice(5, 7)}`;
}

/** Timestamp of bucket i, "YYYY-MM-DD HH:MM:SS": day.start + i steps (string arithmetic, no time zones). */
function timeAt(day, i) {
  const [h, m, s] = day.start.slice(11).split(':').map(Number);
  const t = h * 3600 + m * 60 + s + Math.round((i * day.step_ms) / 1000);
  const pad = (v) => String(v).padStart(2, '0');
  return `${day.start.slice(0, 10)} ${pad(Math.floor(t / 3600))}:${pad(Math.floor(t / 60) % 60)}:${pad(t % 60)}`;
}

function weekday(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/**
 * Location hash -> [index, date]: "#SENSEX/2026-10-27", "#SENSEX" (its newest day), or "#2026-10-06" from
 * before the index dropdown, which is NIFTY's.
 */
function parseHash(hash) {
  const [first, date] = hash.slice(1).split('/');
  return /^\d/.test(first) ? ['NIFTY', first] : [first, date];
}

/**
 * Colour slot (0 .. STRIKE_SLOTS - 1, i.e. --strike-N) of the strike `offset` steps from ATM.
 * ATM has slot 0 to itself; the others take slots 1-9 in order of distance from ATM (+1, -1, +2, -2, ...).
 * So at ±5 only +1 and -5 share a colour, a strike and its mirror (ATM ± k, whose straddles run close together)
 * never share one, and strikes sharing a colour are at least 6 strikes apart. It depends on the offset alone, so
 * changing the range or toggling strikes never repaints the others.
 */
function strikeSlot(offset) {
  if (offset === 0) return 0;
  const n = 2 * Math.abs(offset) - (offset > 0 ? 1 : 0); // +1 -> 1, -1 -> 2, +2 -> 3, ...
  return 1 + ((n - 1) % (STRIKE_SLOTS - 1));
}

/** Slot shown first: the one holding all of the day's trades, else this week. */
function defaultSlot(day) {
  const traded = new Set(day.trades.map((t) => t.expiry));
  if (traded.size === 1) {
    const [expiry] = traded;
    const slot = SLOTS.find((s) => day.slots[s] === expiry);
    if (slot) return slot;
  }
  return 'cw';
}

/**
 * Exponential moving average over `minutes` of a series sampled every `stepMs`
 * (span = minutes / step, alpha = 2 / (span + 1)). It starts at the first value; leading nulls stay null.
 */
function ema(y, minutes, stepMs) {
  const alpha = 2 / ((minutes * 60000) / stepMs + 1);
  let prev = null;
  return y.map((v) => {
    if (v != null) prev = prev == null ? v : prev + alpha * (v - prev);
    return prev;
  });
}

/** Nearest non-null value at or before bucket i (else after it). */
function valueAt(y, i) {
  for (let j = i; j >= 0; j--) if (y[j] != null) return y[j];
  for (let j = i + 1; j < y.length; j++) if (y[j] != null) return y[j];
  return null;
}

/** CE + PE per bucket; null where either leg has no price yet. */
function sumLegs(ce, pe) {
  return ce.map((v, i) => (v == null || pe[i] == null ? null : v + pe[i]));
}

/*
 * Crest/trough finders. Each reads only values up to the bucket it is at, so later data never changes or adds an
 * earlier mark, and each returns [{i, c, crest}]: i is the bucket of the high/low, c the bucket where it became
 * known (c > i). Thresholds are relative to each line's own recent behaviour, so they suit NIFTY, SENSEX and expiry
 * days alike. A last high/low not yet confirmed is never marked. `params` override TURN_DEFAULTS[method].
 */

/** Minutes -> buckets of `stepMs`. */
function buckets(minutes, stepMs) {
  return Math.round((minutes * 60000) / stepMs);
}

/**
 * 2nd derivative. slope = change over the last `slopeMin` minutes, curvature = change of that slope. A crest is
 * confirmed when the slope flips from up to down while the line bends down harder than `bend` × its mean
 * |curvature| over the previous TURN_WINDOW_MIN minutes (bend 0: every flip); it marks the highest value in the
 * last two slope lengths before the flip. Troughs mirror this. Every strong bend counts, so marks needn't
 * alternate: two crests in a row mean the bottom between them bent too gently to qualify (forcing alternation
 * would drop the second crest).
 */
function turnsByCurvature(y, stepMs, params = {}) {
  const { slopeMin, bend } = { ...TURN_DEFAULTS.curve, ...params };
  const lag = Math.max(1, buckets(slopeMin, stepMs));
  const win = buckets(TURN_WINDOW_MIN, stepMs);
  const slope = y.map((v, i) => (i >= lag && v != null && y[i - lag] != null ? v - y[i - lag] : null));
  const curv = slope.map((s, i) => (i >= lag && s != null && slope[i - lag] != null ? s - slope[i - lag] : null));
  /** Bucket of the highest (crest) or lowest value in [from, to], the earliest on ties; -1 if none. */
  const extreme = (from, to, crest) => {
    let e = -1;
    for (let j = from; j <= to; j++) if (y[j] != null && (e < 0 || (crest ? y[j] > y[e] : y[j] < y[e]))) e = j;
    return e;
  };
  const out = [];
  let from = -1; // the next high/low is searched from here (the previous confirmation)
  let sum = 0; // of |curvature| in the window (i - win, i]
  let count = 0;
  for (let i = 0; i < y.length; i++) {
    if (curv[i] != null) {
      sum += Math.abs(curv[i]);
      count++;
    }
    if (i >= win && curv[i - win] != null) {
      sum -= Math.abs(curv[i - win]);
      count--;
    }
    if (y[i] == null) continue;
    if (from < 0) from = i;
    if (count < TURN_WARMUP || i < 1 || slope[i] == null || slope[i - 1] == null || curv[i] == null) continue;
    const thr = (bend * sum) / count;
    const crest = slope[i - 1] > 0 && slope[i] <= 0 && curv[i] < -thr;
    const trough = slope[i - 1] < 0 && slope[i] >= 0 && curv[i] > thr;
    if (!crest && !trough) continue;
    // The top/bottom that flipped the slope lies within the last two slope lengths (curvature spans 2 × lag);
    // i itself is never the high/low, so c > i.
    const e = extreme(Math.max(from, i - 2 * lag), i - 1, crest);
    if (e >= 0) out.push({ i: e, c: i, crest });
    from = i;
  }
  return out;
}

/**
 * Rolling z-score: z = (value − mean) / standard deviation over the last `windowMin` minutes. A crest is an
 * excursion above +zIn, confirmed when z falls back below +zOut (at most zIn), marking the excursion's highest
 * value; troughs mirror this below −zIn. Marks needn't alternate: two stretched highs can follow each other.
 */
function turnsByZScore(y, stepMs, params = {}) {
  const { zIn, zOut: out0, windowMin } = { ...TURN_DEFAULTS.z, ...params };
  const zOut = Math.min(out0, zIn);
  const win = Math.max(TURN_WARMUP, buckets(windowMin, stepMs));
  const out = [];
  let state = 0; // +1 inside a high excursion, -1 inside a low one
  let e = -1;
  for (let i = 0; i < y.length; i++) {
    if (y[i] == null) continue;
    let n = 0;
    let mean = 0;
    for (let j = Math.max(0, i - win + 1); j <= i; j++) if (y[j] != null) mean += (y[j] - mean) / ++n;
    if (n < TURN_WARMUP) continue;
    let ss = 0;
    for (let j = Math.max(0, i - win + 1); j <= i; j++) if (y[j] != null) ss += (y[j] - mean) ** 2;
    const sd = Math.sqrt(ss / n);
    if (!(sd > 0)) continue; // a flat window
    const z = (y[i] - mean) / sd;
    if (state === 0) {
      if (z >= zIn || z <= -zIn) {
        state = z > 0 ? 1 : -1;
        e = i;
      }
    } else if (state === 1) {
      // The exit is checked first, so the confirming bucket itself is never the marked high (c > i).
      if (z < zOut) {
        out.push({ i: e, c: i, crest: true });
        state = 0;
      } else if (y[i] > y[e]) {
        e = i;
      }
    } else if (z > -zOut) {
      out.push({ i: e, c: i, crest: false });
      state = 0;
    } else if (y[i] < y[e]) {
      e = i;
    }
  }
  return out;
}

/**
 * Prominence + distance. While the line rises its running high is the candidate crest; the crest is confirmed
 * once the line has fallen `prom` × its mean 30 s move over the previous TURN_WINDOW_MIN minutes below it
 * (prominence), and at least `distMin` minutes after the previous confirmation (distance). Troughs mirror this,
 * so the two alternate.
 */
function turnsByProminence(y, stepMs, params = {}) {
  const { prom, distMin } = { ...TURN_DEFAULTS.prom, ...params };
  const win = buckets(TURN_WINDOW_MIN, stepMs);
  const gap = buckets(distMin, stepMs);
  const moves = y.map((v, i) => (i > 0 && v != null && y[i - 1] != null ? Math.abs(v - y[i - 1]) : null));
  const out = [];
  let dir = 0; // +1 rising (watching for a crest), -1 falling (watching for a trough), 0 not known yet
  let hi = -1;
  let lo = -1;
  let lastC = -Infinity;
  let sum = 0; // of the non-null moves in the window (i - win, i]
  let count = 0;
  for (let i = 0; i < y.length; i++) {
    if (moves[i] != null) {
      sum += moves[i];
      count++;
    }
    if (i >= win && moves[i - win] != null) {
      sum -= moves[i - win];
      count--;
    }
    const v = y[i];
    if (v == null) continue;
    if (hi < 0) {
      hi = lo = i;
      continue;
    }
    if (dir >= 0 && v > y[hi]) hi = i;
    if (dir <= 0 && v < y[lo]) lo = i;
    const thr = count >= TURN_WARMUP ? (prom * sum) / count : 0;
    if (!(thr > 0) || i - lastC < gap) continue; // warming up, a flat line, or too soon after the last mark
    if (dir >= 0 && y[hi] - v >= thr && (dir > 0 || hi > lo)) {
      out.push({ i: hi, c: i, crest: true });
      dir = -1;
      lo = i;
      lastC = i;
    } else if (dir <= 0 && v - y[lo] >= thr && (dir < 0 || lo > hi)) {
      out.push({ i: lo, c: i, crest: false });
      dir = 1;
      hi = i;
      lastC = i;
    }
  }
  return out;
}

/**
 * The top bar's crest/trough methods: value of input[name=turns] -> name for hovers, finder, and the settings shown
 * next to the buttons when it is picked (defaults in TURN_DEFAULTS; label + value + unit read e.g. "slope 3m").
 */
const TURN_METHODS = {
  curve: {
    name: '2nd derivative',
    find: turnsByCurvature,
    params: [
      { key: 'slopeMin', label: 'slope', unit: 'm', min: 0.5, max: 15, step: 0.5,
        title: 'Slope measured over this many minutes' },
      { key: 'bend', label: 'bend', unit: '×', min: 0, max: 5, step: 0.1,
        title: 'A turn must bend harder than this × the recent average curvature (0 = every slope flip)' },
    ],
  },
  z: {
    name: 'z-score',
    find: turnsByZScore,
    params: [
      { key: 'zIn', label: 'in ±', unit: '', min: 0.5, max: 5, step: 0.1,
        title: 'An excursion starts when z goes beyond ± this' },
      { key: 'zOut', label: 'out ±', unit: '', min: 0, max: 5, step: 0.1,
        title: 'It is marked when z comes back inside ± this (capped at the "in" level)' },
      { key: 'windowMin', label: 'win', unit: 'm', min: 5, max: 120, step: 1,
        title: 'Mean and standard deviation over the last this many minutes' },
    ],
  },
  prom: {
    name: 'prominence',
    find: turnsByProminence,
    params: [
      { key: 'prom', label: 'prom', unit: '×', min: 1, max: 50, step: 0.5,
        title: "A turn needs a reversal of this × the line's recent average 30 s move" },
      { key: 'distMin', label: 'dist', unit: 'm', min: 0, max: 60, step: 0.5,
        title: 'At least this many minutes after the previous mark' },
    ],
  },
};

/** A method's settings as text for hovers, e.g. "slope 3m, bend 1×". */
function turnParamText(method, params = {}) {
  const values = { ...TURN_DEFAULTS[method], ...params };
  return TURN_METHODS[method].params.map((p) => `${p.label} ${values[p.key]}${p.unit}`).join(', ');
}

/**
 * Crest/trough traces for one plotted line: a dot labelled with its premium at each high/low (filled crest,
 * hollow trough) and a × where that turn became known. [] when the line has no turns.
 * @param name   line label for hovers, e.g. "25800 CE+PE"
 * @param turns  {method: a TURN_METHODS key, params: its settings}
 */
function turnMarkers(day, name, y, turns, color, theme = {}) {
  const finder = TURN_METHODS[turns?.method];
  if (!finder) return [];
  const points = finder.find(y, day.step_ms, turns.params);
  if (!points.length) return [];
  const how = `${finder.name} (${turnParamText(turns.method, turns.params)})`;
  const hhmm = (i) => timeAt(day, i).slice(11, 16);
  const kind = (p) => (p.crest ? 'crest' : 'trough');
  const common = { type: 'scatter', yaxis: 'y2', hovertemplate: '%{customdata}<extra></extra>' };
  return [
    {
      ...common,
      mode: 'markers+text',
      name: `${name} crests & troughs`,
      x: points.map((p) => timeAt(day, p.i)),
      y: points.map((p) => y[p.i]),
      text: points.map((p) => y[p.i].toFixed(1)),
      textposition: points.map((p) => (p.crest ? 'top center' : 'bottom center')),
      textfont: { size: 10, color: theme.fg || '#1f2328' },
      cliponaxis: false,
      marker: {
        symbol: points.map((p) => (p.crest ? 'circle' : 'circle-open')),
        size: 7,
        color,
        line: {
          width: points.map((p) => (p.crest ? 1 : 2)),
          color: points.map((p) => (p.crest ? theme.bg || '#ffffff' : color)),
        },
      },
      customdata: points.map((p) => {
        const late = ((p.c - p.i) * day.step_ms) / 60000;
        return `${name} ${kind(p)} ${y[p.i].toFixed(2)} · ${hhmm(p.i)} · known ${hhmm(p.c)} (+${late} min) at ${y[p.c].toFixed(2)} · ${how}`;
      }),
    },
    {
      ...common,
      mode: 'markers',
      name: `${name} turn known`,
      x: points.map((p) => timeAt(day, p.c)),
      y: points.map((p) => y[p.c]),
      marker: { symbol: 'x-thin', size: 8, color, line: { width: 2, color } },
      customdata: points.map((p) => `${name} ${kind(p)} known ${hhmm(p.c)} at ${y[p.c].toFixed(2)}`),
    },
  ];
}

/**
 * Strike rows for one expiry slot: ATM ± nStrikes plus every traded strike, highest first.
 * The chart and the strike panel both use it, so they always list the same strikes.
 * @returns {exp, rows: [{k, offset, slot, trades}]}  slot: strikeSlot(offset)
 */
function strikeRows(day, slot, nStrikes) {
  const exp = day.expiries.find((e) => e.expiry === day.slots[slot]);
  const tradesByStrike = new Map();
  for (const t of day.trades) {
    if (t.expiry !== exp.expiry) continue;
    if (!tradesByStrike.has(t.strike)) tradesByStrike.set(t.strike, []);
    tradesByStrike.get(t.strike).push(t);
  }
  const rows = Object.keys(exp.legs)
    .filter((k) => Math.abs(+k - day.atm) <= nStrikes * day.step || tradesByStrike.has(k))
    .sort((a, b) => b - a)
    .map((k) => {
      const offset = Math.round((+k - day.atm) / day.step);
      return { k, offset, slot: strikeSlot(offset), trades: tradesByStrike.get(k) || [] };
    });
  return { exp, rows };
}

/** {CE, PE} legs plotted for a strike row: the user's pick, else both for a traded strike and neither otherwise. */
function legsFor(sel, row) {
  const traded = row.trades.length > 0;
  return sel[row.k] ?? { CE: traded, PE: traded };
}

/** ▼ SELL / ▲ BUY markers on a traded strike's line; orders in the same bucket share a marker. */
function tradeMarkers(day, strike, y, trades) {
  const buckets = new Map();
  for (const t of trades) {
    if (!buckets.has(t.i)) buckets.set(t.i, []);
    buckets.get(t.i).push(t);
  }
  const points = [...buckets.values()].map((group) => {
    const sides = new Set(group.map((t) => t.side));
    const style = sides.size === 1 ? SIDE_STYLE[group[0].side] || MIXED_STYLE : MIXED_STYLE;
    const text = group
      .map((t) => `${t.side} ${t.strike} ${t.type} @ ${t.price.toFixed(2)} · ${t.time} · ${t.strategy} (${t.mode})`)
      .join('<br>');
    return { x: `${day.date} ${group[0].time}`, y: valueAt(y, group[0].i), text, ...style };
  });
  return {
    type: 'scatter',
    mode: 'markers',
    yaxis: 'y2',
    name: `${strike} trades`,
    x: points.map((p) => p.x),
    y: points.map((p) => p.y),
    text: points.map((p) => p.text),
    marker: {
      symbol: points.map((p) => p.symbol),
      color: points.map((p) => p.color),
      size: 13,
      line: { width: 1, color: '#ffffff' },
    },
    hovertemplate: '%{text}<extra></extra>',
  };
}

/**
 * Plotly traces and layout for one day.
 * Spot is on the left axis (y); strike lines and trade markers are on the right axis (y2), drawn above spot.
 * A strike with both legs selected plots the straddle (CE + PE); with one leg, just that leg (dashed CE,
 * dotted PE) and only that leg's trades.
 * @param day       parsed data/<date>.json
 * @param slot      expiry slot: 'cw' this week, 'nw' next week, 'cm' this month, 'nm' next month
 * @param nStrikes  strikes shown on each side of ATM (traded strikes are always shown)
 * @param sel       {spot: visible, [strike]: {CE, PE}} picks from the strike panel; see legsFor() for defaults
 * @param theme     {fg, grid, bg, strikes} colours from the page's CSS; strikes[slot] colours a strike's line
 * @param emaMinutes  0 = raw premiums, else their EMA over this many minutes (spot stays raw)
 * @param turns     crests & troughs: null = none, else {method: a TURN_METHODS key, params: its settings};
 *                  drawn on EMA lines only (raw is too noisy)
 */
function buildFigure(day, slot, nStrikes, sel = {}, theme = {}, emaMinutes = 0, turns = null) {
  const grid = { x0: day.start, dx: day.step_ms }; // regular time grid, no per-trace timestamps
  const { exp, rows } = strikeRows(day, slot, nStrikes);

  const data = [
    {
      type: 'scatter',
      mode: 'lines',
      name: `${day.underlying} spot`,
      ...grid,
      y: day.spot,
      line: { color: theme.fg || '#1f2328', width: 2.2 },
      hovertemplate: '%{y:.2f}',
      visible: sel.spot ?? true,
    },
  ];
  for (const row of rows) {
    const { k, offset, trades } = row;
    const legs = legsFor(sel, row);
    if (!legs.CE && !legs.PE) continue;
    const leg = legs.CE && legs.PE ? null : legs.CE ? 'CE' : 'PE'; // null: the straddle
    const premium = leg ? exp.legs[k][leg] : sumLegs(exp.legs[k].CE, exp.legs[k].PE);
    const y = emaMinutes ? ema(premium, emaMinutes, day.step_ms) : premium;
    const color = theme.strikes?.[row.slot]; // undefined (no theme): Plotly's colorway
    data.push({
      type: 'scatter',
      mode: 'lines',
      name: `${k} ${leg || 'CE+PE'}${offset === 0 ? ' (ATM)' : ''}${trades.length ? ' ★' : ''}`,
      ...grid,
      y,
      yaxis: 'y2',
      line: {
        color,
        width: trades.length ? 3 : offset === 0 ? 2.2 : 1.4,
        dash: leg ? LEG_DASH[leg] : 'solid',
      },
      hovertemplate: '%{y:.2f}',
    });
    // Before the trade markers, so those draw on top.
    if (turns && emaMinutes) data.push(...turnMarkers(day, `${k} ${leg || 'CE+PE'}`, y, turns, color, theme));
    const shown = leg ? trades.filter((t) => t.type === leg) : trades;
    if (shown.length) data.push(tradeMarkers(day, k, y, shown));
  }

  const layout = {
    uirevision: `${day.underlying}|${day.date}|${exp.expiry}`, // keep zoom across strike toggles, reset per day/expiry
    showlegend: false, // strikes are picked in the side panel
    hovermode: 'x unified',
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    font: { family: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', color: theme.fg || '#1f2328' },
    hoverlabel: { bgcolor: theme.bg || '#ffffff', font: { color: theme.fg || '#1f2328' } },
    xaxis: {
      type: 'date',
      range: [day.start, `${day.date} ${DAY_END}`],
      tickformat: '%H:%M',
      gridcolor: theme.grid,
    },
    yaxis: { title: { text: `${day.underlying} spot` }, tickformat: 'd', showgrid: false, zeroline: false },
    yaxis2: {
      title: { text: `Premium (₹)${emaMinutes ? ` · EMA ${emaMinutes}m` : ''}` },
      overlaying: 'y',
      side: 'right',
      gridcolor: theme.grid,
      zeroline: false,
    },
    margin: { l: 64, r: 64, t: 16, b: 32 },
  };
  return { data, layout };
}

/**
 * Get `key` from `cache`, a Map used as an LRU of at most `limit` entries; calls load(key) on a miss.
 * A Map keeps insertion order, so re-inserting marks an entry most recent and the first key is the oldest.
 */
function lruGet(cache, key, load, limit) {
  let value;
  if (cache.has(key)) {
    value = cache.get(key);
    cache.delete(key);
  } else {
    value = load(key);
  }
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  return value;
}

/** One-line description of the day shown above the chart. */
function summaryText(day, slot) {
  const expiry = day.slots[slot];
  const trades = day.trades.filter((t) => t.expiry === expiry);
  const strikes = [...new Set(trades.map((t) => t.strike))];
  const modes = [...new Set(trades.map((t) => t.mode))].join('/');
  return (
    `${weekday(day.date)} ${shortDate(day.date)} ${day.date.slice(0, 4)} · ATM ${day.atm}` +
    ` (spot ${day.open_spot.toFixed(2)} at ${day.open_time.slice(0, 5)}) · ${SLOT_NAMES[slot].toLowerCase()}'s` +
    ` expiry ${shortDate(expiry)} · ` +
    (trades.length ? `traded ${strikes.join(', ')} ★ (${trades.length} orders, ${modes})` : 'no trades in this expiry')
  );
}

if (typeof document !== 'undefined') {
  const $ = (id) => document.getElementById(id);
  const chart = $('chart');
  const underlyingSelect = $('underlying');
  const daySelect = $('day');
  const panel = $('strikes');
  // index: index name -> its days (data/days.json); underlying, days: the index shown and its days, newest first.
  // sel: "index|date|expiry" -> {spot, [strike]: {CE, PE}}, so strike picks survive range/expiry/index switches.
  // rows: strikeRows() of what the panel currently lists.
  // turnParams: method -> the viewer's crest/trough settings (TURN_DEFAULTS, then any saved in localStorage).
  const state = {
    index: {}, underlying: null, days: [], cache: new Map(), sel: new Map(),
    day: null, slot: 'cw', plotted: false, rows: [], turnParams: loadTurnParams(),
  };
  const turnBox = $('turn-params');

  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const theme = () => ({
    fg: css('--fg'), grid: css('--grid'), bg: css('--bg'),
    strikes: Array.from({ length: STRIKE_SLOTS }, (_, i) => css(`--strike-${i}`)),
  });
  const nStrikes = () => +document.querySelector('input[name=range]:checked').value;
  const emaMinutes = () => +document.querySelector('input[name=ema]:checked').value;
  const turnMethod = () => document.querySelector('input[name=turns]:checked').value;
  const turns = () => (turnMethod() ? { method: turnMethod(), params: state.turnParams[turnMethod()] } : null);

  /** Settings per method: defaults, overlaid with valid saved values (storage may be empty or blocked). */
  function loadTurnParams() {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(TURN_PARAMS_KEY)) || {};
    } catch {
      saved = {};
    }
    const params = {};
    for (const [method, { params: fields }] of Object.entries(TURN_METHODS)) {
      params[method] = { ...TURN_DEFAULTS[method] };
      for (const f of fields) {
        const v = saved[method]?.[f.key];
        if (Number.isFinite(v) && v >= f.min && v <= f.max) params[method][f.key] = v;
      }
    }
    return params;
  }

  function saveTurnParams() {
    try {
      localStorage.setItem(TURN_PARAMS_KEY, JSON.stringify(state.turnParams));
    } catch {
      // not remembered, but the page works the same
    }
  }

  /** Number boxes for the picked method's settings, right of its button; empty when crests & troughs are off. */
  function renderTurnParams() {
    const method = turnMethod();
    if (!method) {
      turnBox.replaceChildren();
      return;
    }
    const values = state.turnParams[method];
    const fields = TURN_METHODS[method].params.map((f) => {
      const label = document.createElement('label');
      label.title = f.title;
      const input = Object.assign(document.createElement('input'), {
        type: 'number', min: f.min, max: f.max, step: f.step, value: values[f.key],
      });
      input.dataset.key = f.key;
      input.setAttribute('aria-label', `${TURN_METHODS[method].name}: ${f.title}`);
      label.append(f.label, input, f.unit);
      return label;
    });
    const reset = Object.assign(document.createElement('button'), { type: 'button', textContent: '↺' });
    reset.title = 'Reset to the defaults';
    reset.setAttribute('aria-label', `Reset ${TURN_METHODS[method].name} settings`);
    reset.dataset.reset = '';
    turnBox.replaceChildren(...fields, reset);
  }

  /** A setting typed in: use it once it's a number in range (keep the last good value while typing). */
  function onTurnParamInput(e) {
    const method = turnMethod();
    const field = method && TURN_METHODS[method].params.find((f) => f.key === e.target.dataset.key);
    if (!field) return;
    const v = parseFloat(e.target.value);
    const ok = Number.isFinite(v) && v >= field.min && v <= field.max;
    e.target.classList.toggle('bad', !ok);
    if (!ok) return;
    state.turnParams[method][field.key] = v;
    saveTurnParams();
    if (state.day) drawChart();
  }

  /** Strike picks for the current day and expiry, created empty (all defaults) on first use. */
  function selection() {
    const key = `${state.day.underlying}|${state.day.date}|${state.day.slots[state.slot]}`;
    if (!state.sel.has(key)) state.sel.set(key, {});
    return state.sel.get(key);
  }

  function showStatus(message) {
    if (state.plotted) Plotly.purge(chart);
    state.plotted = false;
    const p = document.createElement('p');
    p.id = 'status';
    p.textContent = message;
    chart.replaceChildren(p);
    panel.replaceChildren();
    state.rows = [];
    $('summary').textContent = '';
  }

  function checkbox(checked, label, data) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = checked;
    box.setAttribute('aria-label', label);
    Object.assign(box.dataset, data);
    return box;
  }

  /** Check a strike row's CE / PE boxes to match `legs`; dim the row when neither is on. */
  function syncRow(el, legs) {
    for (const box of el.querySelectorAll('input[data-leg]')) box.checked = legs[box.dataset.leg];
    el.querySelector('.strike').setAttribute('aria-pressed', legs.CE && legs.PE);
    el.classList.toggle('off', !legs.CE && !legs.PE);
  }

  /** Strike list right of the chart: spot toggle, then per strike a button (both legs) and CE / PE boxes. */
  function renderPanel() {
    const sel = selection();
    const spot = document.createElement('label');
    spot.className = 'spot';
    const spotName = `${state.day.underlying} spot`;
    spot.append(checkbox(sel.spot ?? true, spotName, { spot: '' }), spotName);
    const head = document.createElement('div');
    head.className = 'row head';
    head.append(...['Strike', 'CE', 'PE'].map((text) => Object.assign(document.createElement('span'), { textContent: text })));
    const rows = state.rows.map((row) => {
      const el = document.createElement('div');
      el.className = 'row';
      el.dataset.k = row.k;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'strike';
      button.title = 'Show or hide both legs (CE + PE)';
      button.style.setProperty('--swatch', `var(--strike-${row.slot})`); // follows the theme by itself
      button.textContent = `${row.k}${row.offset === 0 ? ' ATM' : ''}${row.trades.length ? ' ★' : ''}`;
      const cells = ['CE', 'PE'].map((leg) => {
        const cell = document.createElement('label');
        cell.className = 'cell';
        cell.append(checkbox(false, `${row.k} ${leg}`, { leg }));
        return cell;
      });
      el.append(button, ...cells);
      syncRow(el, legsFor(sel, row));
      return el;
    });
    panel.replaceChildren(spot, head, ...rows);
  }

  function drawChart() {
    const { data, layout } = buildFigure(
      state.day, state.slot, nStrikes(), selection(), theme(), emaMinutes(), turns(),
    );
    if (!state.plotted) chart.replaceChildren();
    Plotly.react(chart, data, layout, { responsive: true, displaylogo: false });
    state.plotted = true;
  }

  /** Strike panel + chart; for changes of day, expiry or strike range. */
  function render() {
    if (!state.day) return;
    state.rows = strikeRows(state.day, state.slot, nStrikes()).rows;
    renderPanel();
    drawChart();
    $('summary').textContent = summaryText(state.day, state.slot);
  }

  /** Panel input: the spot box, a CE / PE box (just that leg), or a strike button (both legs on, or both off). */
  function onPanelInput(e) {
    const sel = selection();
    if (e.target.matches('input[data-spot]')) {
      sel.spot = e.target.checked;
    } else {
      const el = e.target.closest('.row[data-k]');
      const row = el && state.rows.find((r) => r.k === el.dataset.k);
      if (!row) return;
      if (e.target.matches('input[data-leg]')) {
        sel[row.k] = { ...legsFor(sel, row), [e.target.dataset.leg]: e.target.checked };
      } else if (e.target.closest('.strike')) {
        const legs = legsFor(sel, row);
        const on = !(legs.CE && legs.PE);
        sel[row.k] = { CE: on, PE: on };
      } else {
        return;
      }
      syncRow(el, sel[row.k]);
    }
    drawChart(); // the panel stays as is, so keyboard focus isn't lost
  }

  /** @param key "<index>/<date>" */
  function fetchDay(key) {
    return fetch(`data/${key}.json`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .catch((e) => {
        state.cache.delete(key); // retry on the next visit
        throw e;
      });
  }

  const loadDay = (name, date) => lruGet(state.cache, `${name}/${date}`, fetchDay, CACHE_DAYS);

  /** Show `date` of the current index. */
  async function showDay(date) {
    const name = state.underlying;
    daySelect.value = date;
    const i = state.days.indexOf(date);
    $('older').disabled = i >= state.days.length - 1;
    $('newer').disabled = i <= 0;
    if (location.hash.slice(1) !== `${name}/${date}`) history.replaceState(null, '', `#${name}/${date}`);
    let day;
    try {
      day = await loadDay(name, date);
    } catch (e) {
      showStatus(`Could not load ${name} ${date}: ${e.message}`);
      return;
    }
    // Another index or day was picked while this one loaded.
    if (state.underlying !== name || daySelect.value !== date) return;
    state.day = day;
    state.slot = defaultSlot(day);
    for (const slot of SLOTS) {
      const input = $(`slot-${slot}`);
      const expiry = day.slots[slot];
      input.disabled = !expiry;
      input.checked = slot === state.slot;
      const label = input.nextElementSibling;
      label.textContent = expiry ? ddmm(expiry) : '—';
      label.title = SLOT_NAMES[slot]; // the button shows only the date
    }
    render();
  }

  function stepDay(delta) {
    const i = state.days.indexOf(daySelect.value) + delta;
    if (i >= 0 && i < state.days.length) showDay(state.days[i]);
  }

  /** Switch to index `name` (its days in the day dropdown) and show `date`, or its newest day if it has no `date`. */
  function showUnderlying(name, date) {
    state.underlying = name;
    state.days = state.index[name];
    underlyingSelect.value = name;
    document.title = `${name} Straddle Dashboard`;
    daySelect.replaceChildren();
    let group = null;
    for (const d of state.days) {
      const month = `${MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`;
      if (!group || group.label !== month) {
        group = document.createElement('optgroup');
        group.label = month;
        daySelect.append(group);
      }
      group.append(new Option(`${ddmm(d)}·${weekday(d).slice(0, 2)}`, d)); // "03/12·Th", keeps the dropdown narrow
    }
    showDay(state.days.includes(date) ? date : state.days[0]);
  }

  async function init() {
    try {
      const r = await fetch('data/days.json', { cache: 'no-cache' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      state.index = (await r.json()).underlyings;
    } catch (e) {
      showStatus(`Could not load the list of days: ${e.message}`);
      return;
    }
    const built = Object.keys(state.index).filter((name) => state.index[name].length);
    if (!built.length) {
      showStatus('No days built yet.');
      return;
    }
    for (const [name, days] of Object.entries(state.index)) {
      const option = new Option(days.length ? name : `${name} (no days yet)`, name);
      option.disabled = !days.length;
      underlyingSelect.append(option);
    }
    underlyingSelect.addEventListener('change', () => showUnderlying(underlyingSelect.value, daySelect.value));
    daySelect.addEventListener('change', () => showDay(daySelect.value));
    $('older').addEventListener('click', () => stepDay(+1)); // days are newest first
    $('newer').addEventListener('click', () => stepDay(-1));
    for (const el of document.querySelectorAll('input[name=slot]')) {
      el.addEventListener('change', () => {
        state.slot = el.value;
        render();
      });
    }
    for (const el of document.querySelectorAll('input[name=range]')) el.addEventListener('change', render);
    // EMA, crests & troughs and theme don't change the strike list, so only the chart is redrawn.
    // Crests & troughs are found on EMA lines only: picking one on Raw switches to EMA 3m, and picking Raw turns them off.
    for (const el of document.querySelectorAll('input[name=ema]')) {
      el.addEventListener('change', () => {
        if (!emaMinutes()) $('turns-off').checked = true;
        renderTurnParams();
        if (state.day) drawChart();
      });
    }
    for (const el of document.querySelectorAll('input[name=turns]')) {
      el.addEventListener('change', () => {
        if (turnMethod() && !emaMinutes()) $('ema-3').checked = true;
        renderTurnParams();
        if (state.day) drawChart();
      });
    }
    turnBox.addEventListener('input', onTurnParamInput);
    turnBox.addEventListener('click', (e) => {
      if (!e.target.matches('[data-reset]')) return;
      state.turnParams[turnMethod()] = { ...TURN_DEFAULTS[turnMethod()] };
      saveTurnParams();
      renderTurnParams();
      if (state.day) drawChart();
    });
    renderTurnParams(); // a method the browser restored on reload
    panel.addEventListener('change', onPanelInput);
    panel.addEventListener('click', (e) => e.target.closest('.strike') && onPanelInput(e));
    window.addEventListener('hashchange', () => {
      const [name, date] = parseHash(location.hash);
      if (!state.index[name]?.includes(date)) return;
      if (name !== state.underlying) showUnderlying(name, date);
      else if (date !== daySelect.value) showDay(date);
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state.day && drawChart());
    const [name, date] = parseHash(location.hash);
    showUnderlying(state.index[name]?.length ? name : built[0], date);
  }

  init();
}

if (typeof module !== 'undefined') {
  module.exports = {
    buildFigure, strikeRows, legsFor, sumLegs, defaultSlot, summaryText, strikeSlot, ema, lruGet, parseHash,
    turnsByCurvature, turnsByZScore, turnsByProminence, TURN_METHODS, TURN_DEFAULTS, turnParamText, turnMarkers,
    timeAt, ddmm,
  };
}
