import { createInterface } from "node:readline/promises";

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
export const color = {
  dim: c("2"), bold: c("1"), red: c("31"), green: c("32"), yellow: c("33"), blue: c("34"), cyan: c("36"), magenta: c("35"),
};

export const log = {
  phase: (s: string) => console.log("\n" + color.bold(color.cyan("▸ " + s))),
  info: (s: string) => console.log("  " + s),
  dim: (s: string) => console.log(color.dim("  " + s)),
  ok: (s: string) => console.log(color.green("  ✓ " + s)),
  warn: (s: string) => console.log(color.yellow("  ! " + s)),
  err: (s: string) => console.error(color.red("  ✗ " + s)),
};

export const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(color.bold("  ? " + question + " "))).trim();
  } finally {
    rl.close();
  }
}

export async function confirm(question: string, def = false): Promise<boolean> {
  const a = (await ask(`${question} ${def ? "[Y/n]" : "[y/N]"}`)).toLowerCase();
  return a === "" ? def : a === "y" || a === "yes";
}
