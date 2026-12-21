// Unit checks for the heat chart helpers in open-cook-panel.js (no dependencies).
//   node tests/panel_helpers_test.mjs      # exits 1 on any FAIL
import fs from "fs";
const src = fs.readFileSync(new URL("../custom_components/open_cook/open-cook-panel.js", import.meta.url), "utf8");
const start = src.indexOf("const fmtNum"), end = src.indexOf("class OpenCookPanel");
const { fmtNum, niceStep, timeTicks, steadyValues } = new Function(src.slice(start, end) + "; return { fmtNum, niceStep, timeTicks, steadyValues };")();
let ok = 0, n = 0; const check = (name, c, d) => { n++; if (c) ok++; console.log((c ? "PASS " : "FAIL ") + name + (c ? "" : "  -> " + JSON.stringify(d))); };
check("fmtNum rounds to 1 decimal", fmtNum(160.159994506836) === "160.2" && fmtNum(290) === "290" && fmtNum(null) === "—", [fmtNum(160.159994506836)]);
check("niceStep gives round steps", [niceStep(300, 6), niceStep(240, 5), niceStep(23, 5), niceStep(7, 4)].join() === "50,50,5,2", [niceStep(300,6), niceStep(240,5), niceStep(23,5), niceStep(7,4)]);
const t0 = new Date(2026, 11, 5, 17, 5, 13).getTime(), t1 = new Date(2026, 11, 5, 18, 41).getTime();
const tt = timeTicks(t0, t1, 7).map((t) => new Date(t)).map((d) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`);
check("time ticks land on round 15-min marks", tt.join() === "17:15,17:30,17:45,18:00,18:15,18:30", tt);
const tt2 = timeTicks(t0, t0 + 10 * 3600e3, 7).map((t) => new Date(t).getMinutes());
check("long cook -> hourly-or-wider ticks on the hour", tt2.every((m) => m === 0), tt2);
const M = 60000, pts = [];
for (let i = 0; i <= 600; i++) { const t = i * 6000, m = t / M; let v = m < 10 ? 77 + 21 * m : 290; if (m > 30 && m < 31) v = 30; pts.push({ t, v }); }
const st = steadyValues(pts);
check("1-minute dropout to 30 is excluded from the scale", Math.min(...st) > 70 && !st.includes(30), Math.min(...st));
check("warm-up ramp 77 -> 290 is kept", st.includes(77) && st.filter((v) => v < 290).length >= 90, st.filter((v) => v < 290).length);
const flat = Array.from({ length: 50 }, (_, i) => ({ t: i * 6000, v: 225 + (i % 3) }));
check("steady readings all kept", steadyValues(flat).length === 50, steadyValues(flat).length);
check("single point / empty series ok", steadyValues([{ t: 0, v: 5 }]).length === 1 && steadyValues([]).length === 0);
console.log(`\n${ok}/${n} passed`); process.exit(ok === n ? 0 : 1);
