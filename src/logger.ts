export type LogLevel = "debug" | "info" | "warn" | "error";

const priorities: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Logger = {
  log(level: LogLevel, event: string, fields?: Record<string, unknown>): void;
};

export function createLogger(minimum: LogLevel): Logger {
  return {
    log(level, event, fields = {}) {
      if (priorities[level] < priorities[minimum]) return;
      console[level === "debug" ? "log" : level](JSON.stringify({
        timestamp: new Date().toISOString(), level, event, ...fields,
      }));
    },
  };
}
