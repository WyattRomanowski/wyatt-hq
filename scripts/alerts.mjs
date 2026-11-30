// Phone alerts, run by GitHub Actions and delivered through ntfy. No dependencies.
// Sent alerts are remembered in a state file, so a late or repeated check never alerts twice.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { get, ymd } from "./update.mjs";

const TZ = "America/New_York";
const WEATHER = "https://api.open-meteo.com/v1/forecast?latitude=42.4801&longitude=-71.1062&hourly=precipitation_probability,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&temperature_unit=fahrenheit&timezone=America%2FNew_York&forecast_days=2";
const TEAMS = [["basketball/nba", "BOS", "Celtics"], ["hockey/nhl", "BOS", "Bruins"], ["football/nfl", "NE", "Patriots"], ["baseball/mlb", "BOS", "Red Sox"]];
const MOVES = { "^GSPC": ["S&P", 1.5], TSLA: ["TSLA", 5], NVDA: ["NVDA", 5], AMZN: ["AMZN", 5], VTI: ["VTI", 5], "BTC-USD": ["BTC", 7] };

export function eastern(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, weekday: p.weekday };
}
const clock = d => new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(d);
const sign = n => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;

async function quote(y) {
  const j = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(y)}?range=5d&interval=1d`, { json: true });
  const r = j.chart.result[0], m = r.meta;
  const day = t => eastern(new Date(t * 1000)).date;
  // previous close = last daily bar from before the day of the live price
  const bars = (r.timestamp || []).map((t, i) => [day(t), r.indicators.quote[0].close[i]]).filter(([d, c]) => c != null && d < day(m.regularMarketTime));
  if (!bars.length || !m.regularMarketPrice) throw new Error("no quote " + y);
  return { price: m.regularMarketPrice, pct: (m.regularMarketPrice / bars.at(-1)[1] - 1) * 100, day: day(m.regularMarketTime) };
}

async function games(now) {
  const out = [], errors = [];
  // yesterday too, so late finishes are not lost when the date rolls over
  const days = [new Date(now - 864e5), now].map(d => ymd(new Date(eastern(d).date + "T12:00Z")));
  for (const [path, abbr, team] of TEAMS) for (const d of days) {
    try {
      const j = await get(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${d}`, { json: true });
      for (const ev of j.events || []) {
        const c = ev.competitions[0], us = c.competitors.find(x => x.team.abbreviation === abbr);
        if (!us) continue;
        const them = c.competitors.find(x => x !== us);
        out.push({ id: ev.id, team, start: new Date(ev.date), type: (c.status || ev.status).type, us, them });
      }
    } catch (e) { errors.push(e.message); }
  }
  return { list: out, errors };
}

// Returns [{ key, line }] for every rule that is true now and has not been sent.
export async function check(now, sent) {
  const t = eastern(now), alerts = [], errors = [];
  const add = (key, line) => { if (!sent[key]) alerts.push({ key, line }); };
  const attempt = async (fn) => { try { return await fn(); } catch (e) { errors.push(e.message); return null; } };

  const w = await attempt(() => get(WEATHER, { json: true }));
  const g = await games(now); errors.push(...g.errors);

  if (w) await attempt(async () => {
    const i = w.hourly.time.indexOf(`${t.date}T${String(t.hour).padStart(2, "0")}:00`);
    const p = w.hourly.precipitation_probability;
    if (i < 0 || p[i] >= 30) return;
    const j = [i + 1, i + 2].find(n => p[n] >= 60);
    if (j === undefined) return;
    const code = w.hourly.weather_code[j], snow = (code >= 71 && code <= 77) || code === 85 || code === 86;
    const when = w.hourly.time[j], h = +when.slice(11, 13);
    add(`rain:${when}`, `${snow ? "Snow" : "Rain"} likely ${h % 12 || 12}${h < 12 ? "am" : "pm"} (${p[j]}%)`);
  });

  for (const x of g.list) {
    const mins = (x.start - now) / 60000, vs = x.them.team.abbreviation;
    if (x.type.state === "pre" && mins > 0 && mins <= 120) add(`pre:${x.id}`, `${x.team} vs ${vs} at ${clock(x.start)}`);
    // ESPN gives no end time, so report any unsent final for a game that started in the last 8 hours
    if (x.type.state === "post" && x.type.completed && -mins < 480) add(`final:${x.id}`, `${x.team} ${+x.us.score > +x.them.score ? "W" : +x.us.score < +x.them.score ? "L" : "T"} ${x.us.score}-${x.them.score} vs ${vs}`);
  }

  const slot = [10, 12, 16].find(h => t.hour === h);
  if (slot && !sent[`market:${t.date}:${slot}`]) {
    const moved = [];
    for (const [y, [name, limit]] of Object.entries(MOVES)) {
      const q = await attempt(() => quote(y));
      // skip stale prices (holidays, weekends)
      if (q && q.day === t.date && Math.abs(q.pct) >= limit) moved.push(`${name} ${sign(q.pct)}`);
    }
    if (moved.length) add(`market:${t.date}:${slot}`, moved.join(", "));
  }

  if (t.hour >= 7 && t.hour < 10 && !sent[`brief:${t.date}`]) {
    const parts = [];
    const d = w ? w.daily.time.indexOf(t.date) : -1;
    if (d >= 0) parts.push(`${Math.round(w.daily.temperature_2m_max[d])}/${Math.round(w.daily.temperature_2m_min[d])}F, rain ${w.daily.precipitation_probability_max[d]}%`);
    for (const [y, name] of [["^GSPC", "S&P"], ["BTC-USD", "BTC"]]) {
      const q = await attempt(() => quote(y));
      if (q) parts.push(`${name} ${Math.round(q.price).toLocaleString("en-US")} ${sign(q.pct)}`);
    }
    for (const x of g.list) if (eastern(x.start).date === t.date) parts.push(`${x.team} ${clock(x.start)}`);
    if (t.weekday === "Fri") parts.push("Payday today");
    if (parts.length) add(`brief:${t.date}`, parts.join(" | "));
  }

  if (errors.length) add(`error:${t.date}`, "Some alert data failed to load; check the Actions log");
  return { alerts, errors };
}

export async function run(now, file, topic) {
  const t = eastern(now);
  if (t.hour < 7 || t.hour > 22) return [];
  let sent = {};
  try { sent = JSON.parse(await readFile(file, "utf8")); } catch {}
  const { alerts, errors } = await check(now, sent);
  for (const e of errors) console.error(e);
  if (alerts.length) {
    const r = await fetch("https://ntfy.sh/", { method: "POST", body: JSON.stringify({ topic, title: "Wyatt HQ", message: alerts.map(a => a.line).join("\n") }), signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`ntfy ${r.status}`); // not marked as sent, so the next check retries
    for (const a of alerts) sent[a.key] = now.toISOString();
    for (const [k, at] of Object.entries(sent)) if (now - new Date(at) > 7 * 864e5) delete sent[k];
    await writeFile(file, JSON.stringify(sent));
  }
  console.log(`checked, ${alerts.length} alert(s)`);
  return alerts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) { console.log("NTFY_TOPIC secret not set; nothing to do."); process.exit(78); }
  run(new Date(), process.env.STATE_FILE || ".alert-state.json", topic).catch(e => { console.error(e.message); process.exit(1); });
}
