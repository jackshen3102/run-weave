import { useEffect } from "react";
import { create } from "zustand";
import type {
  CommandCenterTabId,
  WorkspaceCommandCapabilities,
} from "./types";

interface CommandCenterStoreState {
  open: boolean;
  activeTab: CommandCenterTabId;
  capabilitySources: Record<string, Partial<WorkspaceCommandCapabilities>>;
  capabilities: Partial<WorkspaceCommandCapabilities>;
  openCommandCenter: (tab?: CommandCenterTabId) => void;
  closeCommandCenter: () => void;
  toggleCommandCenter: () => void;
  setActiveTab: (tab: CommandCenterTabId) => void;
  registerCapabilities: (
    sourceId: string,
    partial: Partial<WorkspaceCommandCapabilities>,
  ) => void;
  unregisterCapabilities: (sourceId: string) => void;
}

function mergeCapabilitySources(
  sources: Record<string, Partial<WorkspaceCommandCapabilities>>,
): Partial<WorkspaceCommandCapabilities> {
  const merged: Partial<WorkspaceCommandCapabilities> = {};
  for (const slice of Object.values(sources)) {
    Object.assign(merged, slice);
  }
  return merged;
}

export const useCommandCenterStore = create<CommandCenterStoreState>((set) => ({
  open: false,
  activeTab: "all",
  capabilitySources: {},
  capabilities: {},
  openCommandCenter: (tab) =>
    set((state) => ({
      open: true,
      activeTab: tab ?? state.activeTab,
    })),
  closeCommandCenter: () => set({ open: false }),
  toggleCommandCenter: () => set((state) => ({ open: !state.open })),
  setActiveTab: (tab) => set({ activeTab: tab }),
  registerCapabilities: (sourceId, partial) =>
    set((state) => {
      const capabilitySources = {
        ...state.capabilitySources,
        [sourceId]: partial,
      };
      return {
        capabilitySources,
        capabilities: mergeCapabilitySources(capabilitySources),
      };
    }),
  unregisterCapabilities: (sourceId) =>
    set((state) => {
      if (!(sourceId in state.capabilitySources)) {
        return state;
      }
      const capabilitySources = { ...state.capabilitySources };
      delete capabilitySources[sourceId];
      return {
        capabilitySources,
        capabilities: mergeCapabilitySources(capabilitySources),
      };
    }),
}));

export function useRegisterCommandCenterCapabilities(
  sourceId: string,
  capabilities: Partial<WorkspaceCommandCapabilities> | null,
): void {
  const register = useCommandCenterStore((state) => state.registerCapabilities);
  const unregister = useCommandCenterStore(
    (state) => state.unregisterCapabilities,
  );

  useEffect(() => {
    if (!capabilities) {
      unregister(sourceId);
      return;
    }
    register(sourceId, capabilities);
    return () => {
      unregister(sourceId);
    };
  }, [capabilities, register, sourceId, unregister]);
}
