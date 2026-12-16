// The menu above the message box, the three other cards that float over the
// chat (the toast, the context card, the update card), the chat's right-click
// menu and the rename tip over the sidebar sit on a fill that lets nothing
// behind them show: their rows read on their raised colour alone, with no
// faint line of what is under them. A see-through fill, even 98%, let 2% of
// the chat's white text through behind the rows.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sheet = (name: string): string => readFileSync(new URL(`../src/renderer/styles/${name}`, import.meta.url), "utf8");
const tokens = sheet("tokens.css");

function rule(file: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = sheet(file).match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  if (found === null) throw new Error(`no rule for ${selector} in ${file}`);
  return found[1]!;
}

function token(name: string): string {
  const found = tokens.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (found === null) throw new Error(`no token ${name}`);
  return found[1]!.trim();
}

/** The rule's background, with a var() read from tokens.css. */
function fill(file: string, selector: string): string {
  const found = rule(file, selector).match(/(?:^|;)\s*background:\s*([^;]+);/);
  if (found === null) throw new Error(`${selector} has no background`);
  return found[1]!.trim().replace(/^var\((--[\w-]+)\)$/, (_, name: string) => token(name));
}

const popups: [file: string, selector: string, raised: string][] = [
  ["app.css", ".slash-menu", "--bg-raise-2"],
  ["app.css", ".app-toast", "--bg-raise-2"],
  ["app.css", ".ctx-card", "--bg-raise-2"],
  ["app.css", ".mh .upd-card", "--bg-raise-2"],
  ["chat.css", ".ctx", "--bg-raise-2"],
  ["app.css", ".rn .rn-tip", "--bg-raise-3"],
];

describe("popups over the chat", () => {
  for (const [file, selector, raised] of popups) {
    const colour = token(raised).toLowerCase();
    it(`${selector} has a fully opaque fill, the raised colour ${colour}`, () => {
      const value = fill(file, selector);
      expect(value, `${selector} background ${value}`).toMatch(/^#[0-9a-f]{6}$/i);
      expect(value.toLowerCase()).toBe(colour);
      expect(rule(file, selector)).not.toMatch(/(?:^|;)\s*(opacity|mix-blend-mode|backdrop-filter)\s*:/);
    });
  }
});
