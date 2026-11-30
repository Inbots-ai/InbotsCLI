// Opens the sign-in page with the OS "open this link" command. Best effort: the code
// is always printed too, so a browser that never opens costs nothing.
import { spawn } from "node:child_process";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Only https, or http on this machine (the local fake server in tests), so a bad
// verification_uri can never become a file:// or custom-scheme launch.
export function openInBrowser(url: string, platform: NodeJS.Platform): boolean {
  if (!isOpenable(url)) return false;
  const [command, ...args] = openCommand(platform, url);
  if (command === undefined) return false;
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {}); // a missing xdg-open must not crash the login
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// Decided once, in main: a browser opened over SSH or in CI lands on the wrong
// screen or nowhere.
export function canOpenBrowser(env: NodeJS.ProcessEnv, stdinIsTTY: boolean, platform: NodeJS.Platform): boolean {
  if (env.SSH_CONNECTION || env.CI || !stdinIsTTY) return false;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return true;
}

export function openCommand(platform: NodeJS.Platform, url: string): string[] {
  if (platform === "darwin") return ["open", url];
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler", url];
  return ["xdg-open", url];
}

function isOpenable(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname);
}
