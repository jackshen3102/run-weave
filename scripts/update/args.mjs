function parseNonNegativeInteger(name, rawValue) {
  if (typeof rawValue !== "string" || !/^\d+$/.test(rawValue)) {
    throw new Error(`${name} must be a non-negative integer; received ${rawValue}`);
  }
  const value = Number.parseInt(rawValue, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer; received ${rawValue}`);
  }
  return value;
}

export function parseRunweaveUpdateArgs(argv) {
  const result = {
    appBackupPath: null,
    appPath: null,
    configurationInstance: null,
    configurationRoot: null,
    appServerHome: null,
    appServerMode: "auto",
    dryRun: false,
    excludeRunId: null,
    mode: "auto",
    noRestart: false,
    runtimeHome: null,
    sourceRoot: process.cwd(),
    statePath: null,
    verifyDesktop: false,
    waitDrainSeconds: 0,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const readValue = (name) => {
      const value = argv[index + 1];
      if (!value) {
        throw new Error(`${name} requires a value`);
      }
      index += 1;
      return value;
    };

    if (arg === "--instance") { result.configurationInstance = readValue(arg); continue; }
    if (arg.startsWith("--instance=")) { result.configurationInstance = arg.slice(11); continue; }
    if (arg === "--config-dir") { result.configurationRoot = readValue(arg); continue; }
    if (arg.startsWith("--config-dir=")) { result.configurationRoot = arg.slice(13); continue; }
    if (arg === "--dry-run") {
      result.dryRun = true;
      continue;
    }
    if (arg === "--no-restart") {
      result.noRestart = true;
      continue;
    }
    if (arg === "--verify-desktop") {
      result.verifyDesktop = true;
      continue;
    }
    if (arg === "--mode") {
      result.mode = readValue("--mode");
      continue;
    }
    if (arg.startsWith("--mode=")) {
      result.mode = arg.slice("--mode=".length);
      continue;
    }
    if (arg === "--app-server") {
      result.appServerMode = readValue("--app-server");
      continue;
    }
    if (arg.startsWith("--app-server=")) {
      result.appServerMode = arg.slice("--app-server=".length);
      continue;
    }
    if (arg === "--app-server-home") {
      result.appServerHome = readValue("--app-server-home");
      continue;
    }
    if (arg.startsWith("--app-server-home=")) {
      result.appServerHome = arg.slice("--app-server-home=".length);
      continue;
    }
    if (arg === "--repo" || arg === "--source-root") {
      result.sourceRoot = readValue(arg);
      continue;
    }
    if (arg.startsWith("--repo=")) {
      result.sourceRoot = arg.slice("--repo=".length);
      continue;
    }
    if (arg.startsWith("--source-root=")) {
      result.sourceRoot = arg.slice("--source-root=".length);
      continue;
    }
    if (arg === "--app-path") {
      result.appPath = readValue("--app-path");
      continue;
    }
    if (arg.startsWith("--app-path=")) {
      result.appPath = arg.slice("--app-path=".length);
      continue;
    }
    if (arg === "--runtime-home") {
      result.runtimeHome = readValue("--runtime-home");
      continue;
    }
    if (arg.startsWith("--runtime-home=")) {
      result.runtimeHome = arg.slice("--runtime-home=".length);
      continue;
    }
    if (arg === "--app-backup-path") {
      result.appBackupPath = readValue("--app-backup-path");
      continue;
    }
    if (arg.startsWith("--app-backup-path=")) {
      const value = arg.slice("--app-backup-path=".length);
      if (!value) throw new Error("--app-backup-path requires a value");
      result.appBackupPath = value;
      continue;
    }
    if (arg === "--exclude-run-id") {
      result.excludeRunId = readValue("--exclude-run-id");
      continue;
    }
    if (arg.startsWith("--exclude-run-id=")) {
      const value = arg.slice("--exclude-run-id=".length);
      if (!value) throw new Error("--exclude-run-id requires a value");
      result.excludeRunId = value;
      continue;
    }
    if (arg === "--wait-drain-seconds") {
      result.waitDrainSeconds = parseNonNegativeInteger(
        "--wait-drain-seconds",
        readValue("--wait-drain-seconds"),
      );
      continue;
    }
    if (arg.startsWith("--wait-drain-seconds=")) {
      result.waitDrainSeconds = parseNonNegativeInteger(
        "--wait-drain-seconds",
        arg.slice("--wait-drain-seconds=".length),
      );
      continue;
    }
    if (arg === "--state-path") {
      result.statePath = readValue("--state-path");
      continue;
    }
    if (arg.startsWith("--state-path=")) {
      result.statePath = arg.slice("--state-path=".length);
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return result;
}
