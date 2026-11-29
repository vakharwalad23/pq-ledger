type Level = "debug" | "info" | "warn" | "error";

const RUN_ID = crypto.randomUUID();

export function log(
  level: Level,
  event: string,
  fields: Readonly<Record<string, unknown>> = {},
): void {
  const line = {
    ts: new Date().toISOString(),
    level,
    event,
    component: "keygen",
    request_id: RUN_ID,
    ...fields,
  };
  process.stderr.write(`${JSON.stringify(line)}\n`);
}
