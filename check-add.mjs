import fs from "node:fs";
const s = fs.readFileSync("client.js", "utf8");
for (const k of ['const [adding, setAdding]', 'adding ? h("div"', 't("persona.add")', 't("persona.mode.empty")', 'delete next[mode];']) {
  console.log((s.includes(k) ? "OK   " : "MISS ") + k);
}
