import { mkdir, writeFile } from "node:fs/promises";
import { renderGate2 } from "../tests/fixtures/ui-gate2.js";

const out = new URL("../tests/fixtures/ui-gate2/", import.meta.url);
await mkdir(out, { recursive: true });
for (const width of [80, 120]) {
  const scenes = await renderGate2(width);
  const plain = scenes.map((scene) => `## ${scene.name}\n${scene.plain.join("\n")}`).join("\n\n") + "\n";
  const ansi = scenes.map((scene) => `## ${scene.name}\n${scene.lines.join("\n")}`).join("\n\n") + "\n";
  await writeFile(new URL(`${width}.txt`, out), plain);
  await writeFile(new URL(`${width}.ansi`, out), ansi);
  console.log(`Generated ${width} columns: ${scenes.length} production-rendered scenes`);
}
