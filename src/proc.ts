import type { ChildProcess } from "node:child_process";

/**
 * Children are spawned with `detached: true` (their own process group) so a timeout can kill
 * the whole tree: a test runner's workers, a shell's grandchildren, etc. The catch is that
 * Ctrl-C no longer reaches them, so we track every group and forward the interrupt ourselves.
 */
const groups = new Set<number>();
let installed = false;

function install() {
  if (installed) return;
  installed = true;
  process.on("SIGINT", () => {
    for (const pid of groups) killGroup(pid, "SIGKILL");
    process.stderr.write("\n[silica] interrupted\n");
    process.exit(130);
  });
}

export function track(child: ChildProcess): void {
  install();
  if (child.pid) groups.add(child.pid);
  child.once("close", () => {
    if (child.pid) groups.delete(child.pid);
  });
}

export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal); // group already gone; try the leader itself
    } catch {}
  }
}

/** SIGTERM the group, then SIGKILL it if it is still around after `graceMs`. */
export function terminateGroup(pid: number | undefined, graceMs = 5000): void {
  killGroup(pid, "SIGTERM");
  setTimeout(() => killGroup(pid, "SIGKILL"), graceMs).unref();
}
