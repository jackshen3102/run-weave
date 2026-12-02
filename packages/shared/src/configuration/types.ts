import type { AgentProviderId } from "../agent-providers";

export type ConfigurationValue = null | boolean | number | string | ConfigurationValue[] | ConfigurationObject;
export interface ConfigurationObject { [key: string]: ConfigurationValue }
export interface EnvironmentIdentity { kind: "stable" | "dev"; instanceId: string }
export interface EnvironmentContext extends EnvironmentIdentity { configRoot: string }
export interface ConfigurationFile extends ConfigurationObject {
  schemaVersion: number;
  revision: number;
  kind: "stable" | "dev";
  instanceId: string;
  domainVersions: Record<string, number>;
  migrations: ConfigurationObject;
}
export interface ConfigurationIssue { path: string; code: string }

/** Values never cross the upgrade control plane; only field names and versions do. */
export interface ConfigurationUpgradePreview {
  expectedRevision: number;
  expectedDigest: string;
  source: { schemaVersion: number; domainVersions: Record<string, number> };
  target: { schemaVersion: number; domainVersions: Record<string, number> };
  steps: string[];
  changedFields: string[];
  changed: boolean;
}
export interface ConfigurationUpgradeResult extends ConfigurationUpgradePreview {
  savedRevision: number;
  digest: string;
  backupId?: string;
}
export interface ConfigurationValueResolution {
  source: "saved" | "default" | "consumerDefault" | "unset" | "invalid";
  value?: ConfigurationValue;
}
export interface ConfigurationExplanation {
  path: string;
  domain: string;
  owner: string;
  apply: ConfigurationField["apply"];
  default: ConfigurationField["default"];
  savedValue?: ConfigurationValue;
  resolved: ConfigurationValueResolution;
  issues: ConfigurationIssue[];
  application: "notObserved";
}
export interface ConfigurationLocation { line: number; column: number }
export interface ConfigurationField {
  /** Combines a model field and its effort field into one editor. */
  modelSelection?: {
    provider: AgentProviderId | { fromField: string };
    effortPath: string;
    label: string;
    allowedEfforts?: readonly string[];
    allowDefaultEffort: boolean;
  };
  owner: string;
  scope: "instance";
  storage: "settings.yaml";
  default: { value: ConfigurationValue } | { rule: string };
  migrationSources: readonly string[];
  path: string;
  type: "string" | "boolean" | "number" | "integer" | "array<string>" | "array<number>";
  domain: string;
  sensitive: boolean;
  remote: boolean;
  apply: "reload" | "restart";
  description: string;
  environmentKeys: readonly string[];
}
export interface ConfigurationPatch {
  expectedRevision: number;
  expectedDigest: string;
  changes: Record<string, ConfigurationValue>;
}
export interface ConfigurationConsumerState {
  appliedRevision: number | null;
  state: "applied" | "restartRequired" | "error" | "unconfigured";
  issues: ConfigurationIssue[];
}
export interface ConfigurationFieldStatus {
  saved: ConfigurationValueResolution;
  applied?: ConfigurationValueResolution;
  appliedRevision: number | null;
  state: "applied" | "pending" | "error" | "notObserved";
}
export interface ConfigurationStatus {
  environment: EnvironmentIdentity;
  savedRevision: number | null;
  digest: string | null;
  diskError?: { code: string; location?: ConfigurationLocation };
  values: ConfigurationObject;
  consumers: Record<string, ConfigurationConsumerState>;
  /** Optional for compatibility with older Backend and Desktop versions; values are redacted. */
  fieldStates?: Record<string, ConfigurationFieldStatus>;
}

export type PublicConfigurationField = Pick<ConfigurationField, "path" | "type" | "domain" | "sensitive" | "apply" | "description" | "default" | "modelSelection">;
export interface PublicConfigurationStatus extends ConfigurationStatus {
  fields: PublicConfigurationField[];
}
export interface PublicConfigurationPatch extends ConfigurationPatch {
  expectedEnvironment: EnvironmentIdentity;
}
