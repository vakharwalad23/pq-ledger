type Level = "debug" | "info" | "warn" | "error";

interface LogFields {
  readonly component: "worker" | "do" | "git" | "email" | "witness" | "tokens";
  readonly request_id: string;
  readonly [field: string]: unknown;
}

// the only console use: Workers Logs takes one JSON object per line and its level from the console method
export function log(level: Level, event: string, fields: LogFields): void {
  const line = { ts: new Date().toISOString(), level, event, ...fields };
  console[level](JSON.stringify(line));
}
