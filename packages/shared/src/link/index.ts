/** Local supervisor protocol. Hub control and stream frames belong to Go. */
export interface LinkProfile {
  deviceId: string;
  hubOrigin: string;
  publicOrigin: string;
  lanOrigin?: string;
}
export interface LinkStart extends LinkProfile {
  v: 1;
  type: "start";
  instanceId: string;
  backendOrigin: string;
  credentialRef: string;
  certificateRef: string;
  keyRef: string;
}
export interface LinkRoute {
  version: 1;
  origin: string;
  lanOrigin?: string;
  identityId: string;
  tlsSpkiSha256: string;
}
export interface LinkStatus {
  enabled: boolean;
  state:
    | "unconfigured"
    | "disabled"
    | "connecting"
    | "ready"
    | "verified"
    | "offline"
    | "failed";
  code?: string;
  route?: LinkRoute;
}
