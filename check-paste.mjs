import fs from "node:fs";
const s = fs.readFileSync("client.js", "utf8");
for (const k of ['const [newText, setNewText]', 't("persona.paste")', 'placeholder: t("persona.paste")', 'setContent(text)']) {
  console.log((s.includes(k) ? "OK   " : "MISS ") + k);
}
