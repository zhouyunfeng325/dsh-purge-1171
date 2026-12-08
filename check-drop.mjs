import fs from "node:fs";
const s = fs.readFileSync("client.js", "utf8");
for (const k of ['const [dragOver, setDragOver]', '.dshp-drop{margin-top', 't("persona.drop")', 'onDrop: (e) =>', 'setDragOver(true)']) {
  console.log((s.includes(k) ? "OK   " : "MISS ") + k);
}
console.log("旧的导入按钮还在吗:", s.includes('}, t("persona.import"))') ? "是（应删）" : "否（已删）");
