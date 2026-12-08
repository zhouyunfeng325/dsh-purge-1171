import fs from "node:fs";
const lines = fs.readFileSync("client.js", "utf8").split("\n");
let depth = { p: 0, b: 0, c: 0 };
const start = 2615, end = 2665;
for (let i = start; i <= end; i += 1) {
  const line = lines[i - 1] ?? "";
  // 粗略：去掉字符串字面量里的括号（够用）
  const stripped = line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'(?:[^'\\]|\\.)*'/g, "''");
  for (const ch of stripped) {
    if (ch === "(") depth.p += 1;
    else if (ch === ")") depth.p -= 1;
    else if (ch === "[") depth.b += 1;
    else if (ch === "]") depth.b -= 1;
    else if (ch === "{") depth.c += 1;
    else if (ch === "}") depth.c -= 1;
  }
  console.log(String(i).padStart(4), `p=${depth.p} b=${depth.b} c=${depth.c}`, stripped.trim().slice(0, 70));
}
