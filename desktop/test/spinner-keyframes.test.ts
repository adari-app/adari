// Spinners must actually spin in Chromium: a base `transform: translateZ(0)` on an element
// animated by `@keyframes ... { to { transform: rotate(360deg); } }` mismatches the transform
// function lists, causing Chromium to fall back to matrix decomposition where both endpoints
// decompose to the identity matrix and freeze the spinner.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const stylesDir = fileURLToPath(new URL("../src/renderer/styles", import.meta.url));
const cssFiles = readdirSync(stylesDir)
  .filter((name) => name.endsWith(".css"))
  .sort();

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function rulesMatching(css: string, selector: string): string[] {
  const clean = stripComments(css);
  const out: string[] = [];
  for (const match of clean.matchAll(/(^|[}\n])\s*([^{}@]+)\{([^{}]*)\}/g)) {
    const selectors = match[2]!.split(",").map((part) => part.trim());
    if (selectors.includes(selector)) {
      out.push(match[3]!);
    }
  }
  return out;
}

function keyframeBlock(css: string, name: string): string | null {
  const clean = stripComments(css);
  const start = clean.indexOf(`@keyframes ${name}`);
  if (start === -1) return null;
  const open = clean.indexOf("{", start);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < clean.length; i += 1) {
    if (clean[i] === "{") depth += 1;
    else if (clean[i] === "}") {
      depth -= 1;
      if (depth === 0) return clean.slice(open + 1, i);
    }
  }
  return null;
}

describe("spinner CSS rules and keyframes", () => {
  const appCss = readFileSync(join(stylesDir, "app.css"), "utf8");
  const chatCss = readFileSync(join(stylesDir, "chat.css"), "utf8");

  it("removes translateZ(0) and contain: strict from working spinners in app.css and chat.css", () => {
    const targets: Array<{ file: string; css: string; selector: string }> = [
      { file: "app.css", css: appCss, selector: ".g.work" },
      { file: "app.css", css: appCss, selector: ".send .stop-spin" },
      { file: "app.css", css: appCss, selector: ".cmp-ib.ctx-ring.compacting svg" },
      { file: "chat.css", css: chatCss, selector: ".spin" },
    ];
    for (const { file, css, selector } of targets) {
      const blocks = rulesMatching(css, selector);
      expect(blocks.length, `${file} should declare ${selector}`).toBeGreaterThan(0);
      const body = blocks.join(";");
      expect(body, `${file} ${selector} must not set translateZ`).not.toMatch(/translateZ\s*\(/i);
      expect(body, `${file} ${selector} must not set contain: strict`).not.toMatch(/contain\s*:\s*strict/i);
    }
  });

  it("defines explicit from 0deg and to 360deg rotation on spin and ctx-spin keyframes", () => {
    for (const name of ["spin", "ctx-spin"]) {
      const block = keyframeBlock(appCss, name);
      expect(block, `app.css should define @keyframes ${name}`).not.toBeNull();
      expect(block!).toMatch(/(?:from|0%)\s*\{[^}]*transform\s*:\s*rotate\(\s*0(?:deg)?\s*\)/);
      expect(block!).toMatch(/(?:to|100%)\s*\{[^}]*transform\s*:\s*rotate\(\s*360deg\s*\)/);
    }
  });

  it("keeps every spin keyframe and animated spinner rule across all stylesheets free of mismatched base transforms", () => {
    const spinKeyframeNames = new Set<string>();
    const allClean = cssFiles.map((name) => ({
      name,
      clean: stripComments(readFileSync(join(stylesDir, name), "utf8")),
    }));

    for (const { name, clean } of allClean) {
      for (const match of clean.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
        const kfName = match[1]!;
        const block = keyframeBlock(clean, kfName);
        if (block && /rotate\(\s*360deg\s*\)/.test(block)) {
          spinKeyframeNames.add(kfName);
          expect(block, `${name} @keyframes ${kfName} needs explicit from rotate(0deg)`).toMatch(
            /(?:from|0%)\s*\{[^}]*transform\s*:\s*rotate\(\s*0(?:deg)?\s*\)/,
          );
        }
      }
    }

    expect(spinKeyframeNames.size).toBeGreaterThanOrEqual(4);

    for (const { name, clean } of allClean) {
      for (const match of clean.matchAll(/(^|[}\n])\s*([^{}@]+)\{([^{}]*)\}/g)) {
        const selector = match[2]!.trim();
        const body = match[3]!;
        const animMatch = body.match(/animation(?:-name)?\s*:\s*([\w-]+)/);
        if (!animMatch || !spinKeyframeNames.has(animMatch[1]!)) continue;
        expect(body, `${name} ${selector} must not mix base transform with ${animMatch[1]}`).not.toMatch(
          /\btransform\s*:/,
        );
        expect(body, `${name} ${selector} must not use contain: strict`).not.toMatch(/contain\s*:\s*strict/i);
      }
    }
  });
});
