export type OpsServiceKey = "koishi" | "caddy";
export type OpsAction = "start" | "stop" | "restart" | "reload";

export interface OpsServiceStatus {
  key: OpsServiceKey;
  label: string;
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  mainPid: number | null;
  activeSince: number | null;
  memoryBytes: number | null;
  restarts: number | null;
  error?: string;
}

export interface OpsSystemInfo {
  hostname: string;
  nodeVersion: string;
  uptimeSeconds: number;
  loadAverage: number[];
  totalMemory: number;
  freeMemory: number;
  platform: string;
  arch: string;
}

export interface OpsStatusResult {
  ok: boolean;
  checkedAt: number;
  system: OpsSystemInfo;
  services: OpsServiceStatus[];
  error?: string;
}

export interface OpsActionPayload {
  service: OpsServiceKey;
  action: OpsAction;
}

export interface OpsActionResult {
  ok: boolean;
  queued: boolean;
  service: OpsServiceKey;
  action: OpsAction;
  message: string;
}
