import { spawnSync, type ChildProcess } from "node:child_process";

/**
 * On POSIX, children are spawned with `detached: true` (their own process group) so a timeout can
 * kill the whole tree: a test runner's workers, a shell's grandchildren, etc. The catch is that
 * Ctrl-C no longer reaches them, so we track every group and forward the interrupt ourselves.
 *
 * On Windows, `detached: true` gives the child its own console window instead (a cmd window that
 * flashes up for every model call and verify command), and there are no process groups. So children
 * stay attached there, every spawn passes `windowsHide: true`, and trees are killed with `taskkill /T`.
 */
export const DETACHED = process.platform !== "win32";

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

/** Kill a process and everything it started. */
export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform === "win32") {
    // No signals on Windows: /T takes the whole tree, /F is the only reliable stop for console apps.
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {}
    return;
  }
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
  if (process.platform !== "win32") setTimeout(() => killGroup(pid, "SIGKILL"), graceMs).unref();
}
