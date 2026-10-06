# Straddle dashboard (NIFTY, SENSEX)

Interactive daily charts of an index's spot plus the straddle premium (CE + PE LTP), or either leg alone,
of the strikes around the opening ATM. Built from the trading engine's tick archive and orders DB.

Live: https://prithviramg.github.io/ticks-dashboard/

## The page
- **Index:** dropdown in the top-left corner: NIFTY (strikes 50 apart) or SENSEX (100 apart). Switching keeps
  the day if the other index has it, else shows its newest day. An index with no days yet is greyed out.
- **Top bar:** controls carry no heading words, to keep the bar short (hover a button for its meaning).
- **Day:** dropdown grouped by month (`03/12·Th`), with ◀ ▶ to step through days. The URL keeps the index and day
  (`#SENSEX/2026-10-27`; older `#2026-10-06` links open NIFTY). The site keeps each index's newest
  **44 trading days** (FIFO); the oldest day is dropped when a new one arrives.
- **Expiry:** four buttons showing each expiry's date (`08/12 | 15/12 | 29/12 | 25/01`; hover for the name):
  *This week* (nearest expiry, same-day on expiry days), *Next week*, *This month* and
  *Next month*: the expiries the engine subscribes. Monthly contracts are recognised by Kite's symbol
  (`NIFTY26OCT…`). In a month's last week, *This week* and *This month* are the same contract.
  SENSEX has only the two nearest weeklies, so *This month* is there only when one of them is the monthly,
  and *Next month* never is.
- **Axes:** index spot on the left (integer ticks), option premium on the right.
- **Straddles:** *Raw* or an EMA over 3 / 5 / 10 minutes of whatever premium is plotted. It's computed in the browser
  (`alpha = 2 / (span + 1)`, span = minutes ÷ 30 s, matching pandas `ewm(adjust=False)`). Spot always stays raw.
- **Crests & troughs** (`∧∨` Off / 2nd deriv / Z-score / Prom+Dist): highs and lows of each plotted strike line by
  the chosen method, found from **past data only**, so a mark never depends on what happened later in the day.
  - They're found on EMA lines only (raw 30 s data is too noisy): picking a method on *Raw* switches to EMA 3m, and
    picking *Raw* turns them off.
  - Thresholds are relative to the line's own recent behaviour, so each method works the same on NIFTY, SENSEX and
    expiry days.
  - **Settings:** picking a method shows its settings as number boxes next to the buttons. The chart updates as you
    type, ↺ restores the defaults, and the browser remembers your values. Defaults are `TURN_DEFAULTS` in `app.js`.

    | Method | Settings (default) | Rule (troughs are the mirror image) |
    |---|---|---|
    | **2nd deriv** | `slope` 3 m, `bend` 1× | the slope over `slope` minutes flips up → down while the line bends harder than `bend` × its average curvature of the last 20 min (`bend` 0 = every flip); marks the high of the last two slope lengths |
    | **Z-score** | `in ±` 2, `out ±` 1, `win` 20 m | the line goes beyond ±`in` standard deviations of its last `win` minutes; marked when it comes back inside ±`out`, at the excursion's high/low |
    | **Prom+Dist** | `prom` 10×, `dist` 5 m | the line falls `prom` × its average 30 s move of the last 20 min below its running high (prominence), at least `dist` minutes after the previous mark (distance) |

  - With the defaults (EMA lines, ±5 strikes, NIFTY + SENSEX): 2nd deriv ≈ 23 marks per line, known ≈ 2 min after
    the high/low; Z-score ≈ 14, ≈ 2.5 min; Prom+Dist ≈ 16, ≈ 6 min.
  - 2nd deriv and Z-score marks needn't alternate: two crests in a row mean the bottom between them didn't qualify.
    Prom+Dist always alternates.
  - A dot labelled with its premium marks the high/low (filled = crest, ring = trough); a × on the line marks when
    it became known. Hovering shows the method and the settings used.
  - The day's last high/low shows only if it was confirmed.
- **Memory:** about 4 MB of browser memory per day viewed. The page keeps only the 8 most recently viewed
  days in memory and re-downloads older ones (~240 kB gzipped).
- **Strikes:** ±5 / ±10 / ±15 around ATM. The strike set is fixed for the day from the first spot tick at
  or after 09:15.
- **Strike panel** (right of the chart; under it on narrow screens): one row per strike, highest first,
  with **CE** and **PE** checkboxes.
  - Both checked: the straddle (CE + PE), solid line.
  - One checked: only that leg, dashed (CE) or dotted (PE), in the strike's colour.
  - Each strike has its own colour from Plotly's default 10: ATM is always blue, and at ±5 only ATM+1 and ATM−5
    share a colour. At ±10 / ±15 colours repeat, but only between strikes at least 6 strikes apart, never between a
    strike and its mirror (ATM ± k).
  - Click the strike itself to turn both legs on (or off, if both are already on).
  - Picks are kept per day and expiry while the page is open, and zoom survives toggling strikes.
- **Default visibility:** only the index spot and the strikes traded that day (★, both legs) are shown.
- **Trades:** ▼ SELL / ▲ BUY markers sit on the traded strike's line; hover for leg, price, time and
  strategy. With one leg shown, only that leg's trades are marked.
  Trades are FILLED engine orders (paper and live) from `/opt/options-cpp/data/trading.db`.
- **Time range:** 09:00–15:30. Spot includes pre-open (09:00–09:08); straddles start at 09:15, since
  options don't trade before that. Each point is the last LTP in a 30 s bucket.

## Layout
- `build_dashboard.py` writes `docs/data/<INDEX>/YYYY-MM-DD.json` (about 1.2 MB for NIFTY's 4 expiries, with
  CE and PE stored separately; Pages serves it gzipped, ≤ ~53 MB for 44 days) and `docs/data/days.json`
  (each index's days).
  - The indexes are the `UNDERLYINGS` table at the top (spot symbol, strike step), mirroring `kUnderlyings`
    in options-cpp's `Underlying.hpp`. Add a line there to chart another index the engine archives.
  - `--missing` only looks at the newest `--keep` archive dates, so pruned days are never rebuilt.
  - It decodes `/opt/options-cpp/data/archive/ticks-YYYY-MM-DD*.ticks.zst` once per day with the engine's
    `tickdump` tool, splits the ticks by index, and reads orders read-only from `trading.db`.
  - Days with no market data (holidays) are recorded in `skipped-dates.txt` as `DATE` and not retried;
    an index with no ticks that day (not archived yet) as `DATE INDEX`.
- `docs/index.html` + `docs/app.js` are a static page that renders the JSON with Plotly.js.
  `buildFigure()` and `strikeRows()` in `app.js` are pure and can be tested with node.
- `publish.sh` builds any missing days, amends the single commit and force-pushes, so the repo always
  has exactly one commit. GitHub Pages serves `main:/docs`.

## Usage
```bash
/home/prithvi/venv/bin/python3 build_dashboard.py --missing           # build all new days
/home/prithvi/venv/bin/python3 build_dashboard.py --date 2026-10-06   # rebuild one day
    # options: --keep 44 (days kept) --strikes 15 (stored per side) --interval 30s --db PATH
./publish.sh                                                          # build + amend + force push
```

## Schedule (crontab)
```
10,40 16 * * 1-5 /home/prithvi/git/ticks-dashboard/publish.sh
```
Run without a terminal (cron), `publish.sh` appends its output to `logs/publish.log` in the repo (gitignored),
creating the folder if needed. Don't add a `>> file` redirect to the crontab line: if that file's folder is
deleted, the shell can't open it and silently skips the whole run, and with no mail server cron discards the
error. That's how 2026-12-10 to 12-16 were missed.
The engine archives the day's ticks at 16:00 IST, usually done within a minute but up to ~8 minutes on slow
days. It writes a `.part` file and renames it when complete, so a run never reads a half-written archive.
The 16:40 run picks up a day whose archive wasn't ready at 16:10; otherwise it finds nothing to do and
doesn't push. Any day still missed is picked up on the next run.
