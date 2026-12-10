import path from "node:path";
import {
  AGENT_PROVIDER_MANIFESTS,
  isAgentProviderId,
} from "@runweave/shared/agent-providers";
import {
  AGENT_PROFILES_MAX_COUNT, AGENT_PROFILE_ID_PATTERN, AGENT_PROFILE_LABEL_MAX_LENGTH, AGENT_PROFILE_NOTES_MAX_LENGTH,
} from "@runweave/shared/agent-profiles";
import {
  CONFIGURATION_SCHEMA_VERSION, CONFIGURATION_DOMAIN_VERSIONS, CONFIGURATION_FIELDS, CONFIGURATION_ENUMS, CONFIGURATION_CREDENTIAL_GROUPS, configurationNumberRange, configurationOwnedPath, configurationServiceOrigin, isConfigurationObject, readConfigurationPath, configurationPathSegments, configurationPathSegment,
  type ConfigurationFile, type ConfigurationValue, type ConfigurationObject,
  type ConfigurationIssue, type ConfigurationField, type EnvironmentContext,
} from "@runweave/shared/configuration";
import { ConfigurationError } from "./errors";
import { assertOwnedPath } from "./context";

const patterns = CONFIGURATION_FIELDS.map((field) => ({ field, segments: field.path.replace(/\[\]/g, ".#").split(".") }));
export const BACKEND_CORE_CONFIGURATION_DOMAINS = ["backend.server", "backend.auth", "backend.tunnelAuth", "storage", "terminal", "logging", "agents.codex", "agents.traex", "agents.claude", "agents.agy", "agents.pi", "agents.profiles", "agents.defaults"] as const;
function segmentMatches(pattern: string, value: string): boolean {
  return pattern === value || /^<[^>]+>$/.test(pattern) && value.length > 0 || pattern === "#" && /^\d+$/.test(value);
}
export function fieldForPath(key: string): ConfigurationField | undefined {
  const segments = configurationPathSegments(key);
  return patterns.find((entry) => entry.segments.length === segments.length && entry.segments.every((part, i) => segmentMatches(part, segments[i]!)))?.field;
}

// A container is valid only when its shape is declared by a descendant field.
export function isConfigurationContainer(key: string, array = false): boolean {
  const segments = configurationPathSegments(key);
  return CONFIGURATION_FIELDS.some((field) => {
    const parts = field.path.replace(/\[\]/g, ".#").split(".");
    return parts.length > segments.length && segments.every((segment, i) =>
      segmentMatches(parts[i]!, segment)) &&
      (array ? parts[segments.length] === "#" : parts[segments.length] !== "#");
  });
}

// A container may be patched remotely only when every declared descendant field is remote and non-sensitive.
export function isRemoteConfigurationContainer(key: string, array = false): boolean {
  const segments = configurationPathSegments(key);
  const descendants = CONFIGURATION_FIELDS.filter((field) => {
    const parts = field.path.replace(/\[\]/g, ".#").split(".");
    return parts.length > segments.length && segments.every((segment, i) =>
      segmentMatches(parts[i]!, segment)) &&
      (array ? parts[segments.length] === "#" : parts[segments.length] !== "#");
  });
  return descendants.length > 0 && descendants.every((field) => field.remote && !field.sensitive);
}

export function domainForPath(key: string): string {
  const declared = Object.keys(CONFIGURATION_DOMAIN_VERSIONS)
    .sort((a, b) => b.length - a.length)
    .find((domain) => key === domain || key.startsWith(`${domain}.`));
  if (declared) return declared;
  const parts = key.split(".");
  return ["backend", "services", "desktop", "agents"].includes(parts[0]!) ? parts.slice(0, 2).join(".") : parts[0]!;
}

export function validateEnvelope(value: unknown, context: EnvironmentContext): asserts value is ConfigurationFile {
  if (!isConfigurationObject(value)) throw new ConfigurationError("CONFIG_ROOT_INVALID");
  if (value.schemaVersion !== CONFIGURATION_SCHEMA_VERSION) throw new ConfigurationError("CONFIG_SCHEMA_UNSUPPORTED");
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0) throw new ConfigurationError("CONFIG_REVISION_INVALID");
  if (value.kind !== context.kind || value.instanceId !== context.instanceId) throw new ConfigurationError("CONFIG_IDENTITY_MISMATCH");
  if (!isConfigurationObject(value.domainVersions) || !isConfigurationObject(value.migrations)) throw new ConfigurationError("CONFIG_METADATA_INVALID");
  for (const version of Object.values(value.domainVersions)) {
    if (!Number.isSafeInteger(version) || Number(version) < 1) throw new ConfigurationError("CONFIG_DOMAIN_VERSION_INVALID");
  }
}

export function flattenConfiguration(value: ConfigurationValue, prefix = ""): [string, ConfigurationValue][] {
  if (isConfigurationObject(value) && Object.keys(value).length) return Object.entries(value).flatMap(([key, entry]) => flattenConfiguration(entry, prefix ? `${prefix}.${configurationPathSegment(key)}` : configurationPathSegment(key)));
  if (Array.isArray(value) && value.some(isConfigurationObject)) return value.flatMap((entry, index) => flattenConfiguration(entry, `${prefix}.${index}`));
  return [[prefix, value]];
}

export function isRetiredConfigurationDomain(domain: string): boolean {
  return domain === "agents.team" || domain === "voice";
}

export function validateDomains(value: ConfigurationFile, context: EnvironmentContext): Record<string, ConfigurationIssue[]> {
  const result: Record<string, ConfigurationIssue[]> = {};
  const issue = (key: string, code: string) => { (result[domainForPath(key)] ??= []).push({ path: key, code }); };
  for (const [key, entry] of flattenConfiguration(value)) {
    if (["schemaVersion", "revision", "kind", "instanceId", "domainVersions", "migrations"].includes(key.split(".")[0]!)) continue;
    const domain = domainForPath(key);
    // Retired settings may remain in existing files but have no runtime consumer.
    if (isRetiredConfigurationDomain(domain)) continue;
    if (value.domainVersions[domain] !== undefined && value.domainVersions[domain] !== CONFIGURATION_DOMAIN_VERSIONS[domain]) { issue(key, "CONFIG_DOMAIN_VERSION_UNSUPPORTED"); continue; }
    const field = fieldForPath(key);
    if (!field) {
      // Accept retired settings in existing YAML without exposing them as active fields.
      if (
        key === "desktop.browser.businessOrigin" ||
        key === "scheduledTasks.quickInputDefaults.executionPolicy" ||
        key === "runtimeStatusTriage.mode"
      ) continue;
      if (isConfigurationObject(entry) && !Object.keys(entry).length && isConfigurationContainer(key) || Array.isArray(entry) && !entry.length && isConfigurationContainer(key, true)) continue;
      issue(key, "CONFIG_FIELD_UNKNOWN"); continue;
    }
    if (entry === null) continue;
    const valid = field.type === "array<number>" ? Array.isArray(entry) && entry.every((item) => typeof item === "number" && Number.isFinite(item))
      : field.type === "array<string>" ? Array.isArray(entry) && entry.every((item) => typeof item === "string")
      : field.type === "integer" ? Number.isSafeInteger(entry)
      : field.type === "number" ? typeof entry === "number" && Number.isFinite(entry)
      : typeof entry === field.type;
    if (!valid) { issue(key, "CONFIG_FIELD_TYPE_INVALID"); continue; }
    if (["backend.taskSupervision.model", "terminal.defaultShell.command"].includes(key) && typeof entry === "string" && !entry.trim()) issue(key, "CONFIG_FIELD_VALUE_INVALID");
    if (key === "terminal.defaultShell.command" && typeof entry === "string" && /[\\/]/.test(entry) && !path.isAbsolute(entry.trim())) issue(key, "CONFIG_FIELD_VALUE_INVALID");
    if (key.startsWith("terminal.defaultShell.") && (typeof entry === "string" ? entry.includes("\0") : Array.isArray(entry) && entry.some(item => typeof item === "string" && item.includes("\0")))) issue(key, "CONFIG_FIELD_VALUE_INVALID");
    if ((key === "agents.claude.binary" || key === "agents.agy.binary") && typeof entry === "string" &&
      (!entry.trim() || entry !== entry.trim() || [...entry].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
        (!path.isAbsolute(entry) && !/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(entry)))) issue(key, "CONFIG_FIELD_VALUE_INVALID");
    if ((key === "agents.claude.configDirectory" || key === "agents.agy.configDirectory") && typeof entry === "string" &&
      (!path.isAbsolute(entry) || [...entry].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) issue(key, "CONFIG_FIELD_VALUE_INVALID");
    const enumValues = CONFIGURATION_ENUMS[key] ?? CONFIGURATION_ENUMS[field.path];
    if (enumValues && !enumValues.includes(String(entry))) issue(key, "CONFIG_FIELD_ENUM_INVALID");
    if (configurationServiceOrigin(key) && typeof entry === "string") {
      try { const url = new URL(entry); if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error(); }
      catch { issue(key, "CONFIG_SERVICE_ORIGIN_INVALID"); }
    }
    if (key === "services.feishu.legacyWebhook.url" && typeof entry === "string") {
      try { const url = new URL(entry); if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error(); }
      catch { issue(key, "CONFIG_SERVICE_ORIGIN_INVALID"); }
    }
    if (field.sensitive && typeof entry === "string" && ["<redacted>", "********"].includes(entry)) issue(key, "CONFIG_SECRET_VALUE_INVALID");
    const range = configurationNumberRange(key);
    if (typeof entry === "number" && (range.min !== undefined && entry < range.min || range.max !== undefined && entry > range.max || range.exclusiveMin !== undefined && entry <= range.exclusiveMin)) issue(key, "CONFIG_FIELD_RANGE_INVALID");
    if (key === "terminal.task.maxActivePerSource" && typeof entry === "number" && !Number.isSafeInteger(entry)) issue(key, "CONFIG_FIELD_VALUE_INVALID");
    const mutablePath = configurationOwnedPath(key);
    if (typeof entry === "string" && mutablePath) {
      try { if (!path.isAbsolute(entry)) throw new Error(); assertOwnedPath(context, entry); } catch { issue(key, "CONFIG_PATH_OUTSIDE_INSTANCE"); }
    }
  }
  for (const [domain, keys] of Object.entries(CONFIGURATION_CREDENTIAL_GROUPS)) {
    const fields = keys.map((key) => readConfigurationPath(value, `${domain}.${key}`));
    if (fields.some((entry) => entry !== null && entry !== undefined)) {
      const missing = fields.findIndex((entry) => typeof entry !== "string" || !entry.trim());
      if (missing >= 0) issue(`${domain}.${keys[missing]}`, "CONFIG_CREDENTIAL_GROUP_INCOMPLETE");
    }
  }
  const feishuRole = readConfigurationPath(value, "services.feishu.role") ?? "standalone";
  const feishu = (key: string) => readConfigurationPath(value, `services.feishu.${key}`);
  const tokenValid = (token: unknown) => typeof token === "string" && /^[A-Za-z0-9_-]{43,256}$/.test(token);
  if (feishuRole === "node") {
    if (!feishu("node.url") || !tokenValid(feishu("node.token"))) issue("services.feishu.node", "CONFIG_FEISHU_NODE_INVALID");
    if (feishu("legacyWebhook.transport") === "webhook") issue("services.feishu.role", "CONFIG_FEISHU_ROLE_CONFLICT");
  }
  if (feishuRole === "hub") {
    for (const key of ["appId", "appSecret", "targetChatId", "hub.port"]) if (!feishu(key)) issue(`services.feishu.${key}`, "CONFIG_FEISHU_HUB_INCOMPLETE");
    const backends = feishu("hub.backends");
    const tokens = new Set<string>();
    if (!isConfigurationObject(backends) || !Object.keys(backends).length) issue("services.feishu.hub.backends", "CONFIG_FEISHU_HUB_INCOMPLETE");
    else for (const [backendId, node] of Object.entries(backends)) {
      if (!/^[a-f0-9]{64}$/.test(backendId) || !isConfigurationObject(node) || !tokenValid(node.token) || tokens.has(String(node.token))) issue("services.feishu.hub.backends", "CONFIG_FEISHU_NODE_INVALID");
      else tokens.add(String(node.token));
    }
    if (feishu("legacyWebhook.transport") === "webhook") issue("services.feishu.role", "CONFIG_FEISHU_ROLE_CONFLICT");
  }
  const rawProfiles = readConfigurationPath(value, "agents.profiles");
  const profileIds = new Set<string>();
  const hasControlChars = (input: string) => [...input].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  const pushUniqueIssue = (key: string, code: string) => {
    const bucket = (result[domainForPath(key)] ??= []);
    if (!bucket.some((existing) => existing.path === key)) bucket.push({ path: key, code });
  };
  if (rawProfiles !== undefined && rawProfiles !== null) {
    if (!Array.isArray(rawProfiles)) {
      pushUniqueIssue("agents.profiles", "CONFIG_FIELD_TYPE_INVALID");
    } else {
      if (rawProfiles.length > AGENT_PROFILES_MAX_COUNT) pushUniqueIssue("agents.profiles", "CONFIG_FIELD_RANGE_INVALID");
      rawProfiles.forEach((item, index) => {
        const prefix = `agents.profiles.${index}`;
        if (!isConfigurationObject(item)) {
          pushUniqueIssue(prefix, "CONFIG_FIELD_TYPE_INVALID");
          return;
        }
        if (typeof item.id !== "string" || !AGENT_PROFILE_ID_PATTERN.test(item.id)) {
          pushUniqueIssue(`${prefix}.id`, "CONFIG_FIELD_VALUE_INVALID");
        } else if (profileIds.has(item.id)) {
          pushUniqueIssue(`${prefix}.id`, "CONFIG_AGENT_PROFILE_DUPLICATE");
        } else {
          profileIds.add(item.id);
        }
        if (typeof item.label !== "string" || !item.label.trim() || item.label.trim().length > AGENT_PROFILE_LABEL_MAX_LENGTH || hasControlChars(item.label)) {
          pushUniqueIssue(`${prefix}.label`, "CONFIG_FIELD_VALUE_INVALID");
        }
        if (
          !isAgentProviderId(item.provider) ||
          !AGENT_PROVIDER_MANIFESTS[item.provider].profileEligible
        ) {
          pushUniqueIssue(`${prefix}.provider`, "CONFIG_FIELD_ENUM_INVALID");
        }
        for (const optionalKey of ["model", "reasoningEffort"] as const) {
          const optionalVal = item[optionalKey];
          if (optionalVal !== undefined && optionalVal !== null && (typeof optionalVal !== "string" || !optionalVal.trim() || optionalVal !== optionalVal.trim() || hasControlChars(optionalVal))) {
            pushUniqueIssue(`${prefix}.${optionalKey}`, "CONFIG_FIELD_VALUE_INVALID");
          }
        }
        if (item.notes !== undefined && item.notes !== null && (typeof item.notes !== "string" || [...item.notes].length > AGENT_PROFILE_NOTES_MAX_LENGTH || item.notes.includes("\0"))) {
          pushUniqueIssue(`${prefix}.notes`, "CONFIG_FIELD_VALUE_INVALID");
        }
      });
    }
  }
  const defaultCodeReviewProfileId = readConfigurationPath(value, "agents.defaults.codeReviewProfileId");
  if (defaultCodeReviewProfileId !== undefined && defaultCodeReviewProfileId !== null && typeof defaultCodeReviewProfileId === "string") {
    if (!defaultCodeReviewProfileId.trim() || !AGENT_PROFILE_ID_PATTERN.test(defaultCodeReviewProfileId)) {
      pushUniqueIssue("agents.defaults.codeReviewProfileId", "CONFIG_FIELD_VALUE_INVALID");
    } else if (!profileIds.has(defaultCodeReviewProfileId)) {
      pushUniqueIssue("agents.defaults.codeReviewProfileId", "CONFIG_AGENT_PROFILE_NOT_FOUND");
    }
  }
  for (const [domain, version] of Object.entries(value.domainVersions)) {
    if (isRetiredConfigurationDomain(domain)) continue;
    if (version !== CONFIGURATION_DOMAIN_VERSIONS[domain] && !result[domain]) result[domain] = [{ path: domain, code: "CONFIG_DOMAIN_VERSION_UNSUPPORTED" }];
  }
  return result;
}

export function redactConfiguration(value: ConfigurationObject): ConfigurationObject {
  const visit = (entry: ConfigurationValue, key: string): ConfigurationValue => {
    if (key === "migrations") return {};
    if (fieldForPath(key)?.sensitive) return { configured: typeof entry === "string" && entry.length > 0 };
    if (fieldForPath(key)?.type === "array<string>" && Array.isArray(entry) && entry.every((item) => typeof item === "string") || fieldForPath(key)?.type === "array<number>" && Array.isArray(entry) && entry.every((item) => typeof item === "number")) return entry;
    if (Array.isArray(entry)) return entry.map((item, i) => visit(item, `${key}.${i}`));
    if (isConfigurationObject(entry)) return Object.fromEntries(Object.entries(entry).flatMap(([name, item]) => {
      const itemKey = key ? `${key}.${configurationPathSegment(name)}` : configurationPathSegment(name);
      if (isRetiredConfigurationDomain(key === "domainVersions" ? name : itemKey)) return [];
      return [[name, visit(item, itemKey)]];
    }));
    // Unknown future domains must not become a secret export channel.
    if (key && !fieldForPath(key) && !["schemaVersion", "revision", "kind", "instanceId"].includes(key) && !key.startsWith("domainVersions.")) return { configured: entry !== null };
    return entry;
  };
  return visit(value, "") as ConfigurationObject;
}
