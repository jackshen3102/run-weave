export function mergeAgyHooksJson(
  existing: Record<string, unknown>,
  command: string,
): Record<string, unknown>;

export function installPackagedAgyHooks(
  configDir: string,
  command: string,
): Promise<
  | "installed"
  | "already configured"
  | "invalid configuration"
  | "unsupported configuration"
  | "configuration changed during sync"
>;
