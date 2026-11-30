import type { DesktopNotificationPreferences } from "@runweave/shared/attention";
import { create } from "zustand";
import { deviceStorage } from "../device-storage";

const LEGACY_KEY = "runweave:resource-mac-notifications";
const PREFERENCES_KEY = "runweave:desktop-notification-preferences";

const DEFAULT_PREFERENCES: DesktopNotificationPreferences = {
  needsInput: true,
  turnCompleted: false,
  resourceAlerts: false,
};

function readPreferences(): DesktopNotificationPreferences {
  try {
    const raw = deviceStorage.getItem(PREFERENCES_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        return {
          needsInput:
            typeof record.needsInput === "boolean"
              ? record.needsInput
              : DEFAULT_PREFERENCES.needsInput,
          turnCompleted:
            typeof record.turnCompleted === "boolean"
              ? record.turnCompleted
              : DEFAULT_PREFERENCES.turnCompleted,
          resourceAlerts:
            typeof record.resourceAlerts === "boolean"
              ? record.resourceAlerts
              : DEFAULT_PREFERENCES.resourceAlerts,
        };
      }
    }
    const legacy = deviceStorage.getItem(LEGACY_KEY);
    if (legacy !== null) {
      return {
        needsInput: true,
        turnCompleted: false,
        resourceAlerts: legacy === "true",
      };
    }
    return { ...DEFAULT_PREFERENCES };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function syncToDesktopBridge(preferences: DesktopNotificationPreferences): void {
  void window.electronAPI
    ?.setDesktopNotificationPreferences?.(preferences)
    .catch(() => undefined);
}

function persistPreferences(preferences: DesktopNotificationPreferences): void {
  deviceStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
  deviceStorage.setItem(LEGACY_KEY, String(preferences.resourceAlerts));
  syncToDesktopBridge(preferences);
}

const initial = readPreferences();
syncToDesktopBridge(initial);

export const useNotificationPreference = create<
  DesktopNotificationPreferences & {
    /** Backwards-compatible alias for `resourceAlerts`. */
    enabled: boolean;
    setEnabled: (value: boolean) => void;
    setPreference: <K extends keyof DesktopNotificationPreferences>(
      key: K,
      value: DesktopNotificationPreferences[K],
    ) => void;
  }
>((set, get) => ({
  ...initial,
  enabled: initial.resourceAlerts,
  setEnabled: (value) => {
    const state = get();
    const next: DesktopNotificationPreferences = {
      needsInput: state.needsInput,
      turnCompleted: state.turnCompleted,
      resourceAlerts: value,
    };
    persistPreferences(next);
    set({ ...next, enabled: next.resourceAlerts });
  },
  setPreference: (key, value) => {
    const state = get();
    const next: DesktopNotificationPreferences = {
      needsInput: state.needsInput,
      turnCompleted: state.turnCompleted,
      resourceAlerts: state.resourceAlerts,
      [key]: value,
    };
    persistPreferences(next);
    set({ ...next, enabled: next.resourceAlerts });
  },
}));

window.addEventListener("storage", (event) => {
  if (
    event.key === PREFERENCES_KEY ||
    event.key === LEGACY_KEY ||
    event.key === null
  ) {
    const next = readPreferences();
    syncToDesktopBridge(next);
    useNotificationPreference.setState({
      ...next,
      enabled: next.resourceAlerts,
    });
  }
});
