// Keeping one dazzle's supervisor running across logins and reboots: a systemd user unit on
// Linux, a launchd agent on macOS. One service per dazzle, named after it and its folder.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fail, paths, selfArgv, writeAtomic } from "./dir";

export type Service = { kind: "systemd" | "launchd"; label: string; file: string; content: string };

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** A value inside double quotes in a systemd unit: `%` is a specifier, `\` and `"` need escaping. */
const sd = (s: string) => `"${s.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"`;

/** The service file for a dazzle, as text. Pure, so it can be checked on any machine. */
export function service(dir: string, name: string, platform: string = process.platform, o: { argv?: string[]; path?: string; home?: string } = {}): Service {
  const argv = [...(o.argv ?? selfArgv()), "up"], path = o.path ?? process.env.PATH ?? "", home = o.home ?? homedir();
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "dazzle";
  const id = `${slug}-${new Bun.CryptoHasher("sha256").update(dir).digest("hex").slice(0, 6)}`;
  const root = dirname(dir);

  if (platform === "darwin") {
    const label = `dev.dazzle.${id}`;
    const str = (s: string) => `<string>${xml(s)}</string>`;
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  <key>ProgramArguments</key>
  <array>${argv.map(str).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict><key>DAZZLE_DIR</key>${str(dir)}<key>PATH</key>${str(path)}</dict>
  <key>WorkingDirectory</key>${str(root)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key>${str(paths(dir).log)}
  <key>StandardErrorPath</key>${str(paths(dir).log)}
</dict>
</plist>
`;
    return { kind: "launchd", label, file: join(home, "Library", "LaunchAgents", `${label}.plist`), content };
  }

  const label = `dazzle-${id}.service`;
  // KillMode=process: stopping the service stops the supervisor only, like `dazzle down`. Agents finish their runs.
  const content = `[Unit]
Description=dazzle supervisor for ${root}

[Service]
ExecStart=${argv.map(sd).join(" ")}
Environment=${sd(`DAZZLE_DIR=${dir}`)}
Environment=${sd(`PATH=${path}`)}
WorkingDirectory=${root.replace(/%/g, "%%")}
Restart=always
RestartSec=5
KillMode=process

[Install]
WantedBy=default.target
`;
  const config = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return { kind: "systemd", label, file: join(config, "systemd", "user", label), content };
}

function sh(...cmd: string[]): void {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) fail(`${cmd.join(" ")} failed: ${r.stderr.toString().trim() || r.stdout.toString().trim() || `exit ${r.exitCode}`}`);
}

const uid = () => String(process.getuid?.() ?? "");

export function install(dir: string, name: string): Service {
  const s = service(dir, name);
  writeAtomic(s.file, s.content);
  writeAtomic(join(paths(dir).supervisor, s.kind === "launchd" ? "service.plist" : "service.unit"), s.content); // a copy, for `doctor`
  if (s.kind === "launchd") {
    Bun.spawnSync(["launchctl", "bootout", `gui/${uid()}/${s.label}`], { stdout: "ignore", stderr: "ignore" }); // replace a previous install
    sh("launchctl", "bootstrap", `gui/${uid()}`, s.file);
  } else {
    sh("systemctl", "--user", "daemon-reload");
    sh("systemctl", "--user", "enable", "--now", s.label);
  }
  return s;
}

export function uninstall(dir: string, name: string): Service | null {
  const s = service(dir, name);
  if (!existsSync(s.file)) return null;
  if (s.kind === "launchd") Bun.spawnSync(["launchctl", "bootout", `gui/${uid()}/${s.label}`], { stdout: "ignore", stderr: "ignore" });
  else Bun.spawnSync(["systemctl", "--user", "disable", "--now", s.label], { stdout: "ignore", stderr: "ignore" });
  rmSync(s.file);
  rmSync(join(paths(dir).supervisor, s.kind === "launchd" ? "service.plist" : "service.unit"), { force: true });
  if (s.kind === "systemd") Bun.spawnSync(["systemctl", "--user", "daemon-reload"], { stdout: "ignore", stderr: "ignore" });
  return s;
}

/** For `doctor`: is a service installed, and does it still describe this folder and this build? */
export function serviceState(dir: string, name: string): "none" | "current" | "stale" {
  const s = service(dir, name);
  if (!existsSync(s.file)) return "none";
  return readFileSync(s.file, "utf8") === s.content ? "current" : "stale";
}
