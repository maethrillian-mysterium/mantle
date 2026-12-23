export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Config {
  /** Reference (name/locator) of the audit signing key. Never the key itself. */
  readonly auditKeyRef: string;
  readonly host: string;
  readonly port: number;
}

/** Env vars holding secret *references* that must be set for the server to start. */
const REQUIRED_REFS = ['MANTLE_AUDIT_KEY_REF'] as const;

export function loadConfig(env: Record<string, string | undefined>): Config {
  const missing = REQUIRED_REFS.filter((k) => !env[k]?.trim());
  if (missing.length > 0) {
    throw new ConfigError(`Refusing to start: required secret reference(s) not set: ${missing.join(', ')}`);
  }
  const rawPort = env['PORT'];
  let port = 8080;
  if (rawPort !== undefined && rawPort !== '') {
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      // Do not echo the value.
      throw new ConfigError('Refusing to start: PORT must be an integer between 1 and 65535');
    }
  }
  return {
    auditKeyRef: (env['MANTLE_AUDIT_KEY_REF'] as string).trim(),
    host: env['HOST']?.trim() || '127.0.0.1',
    port,
  };
}

/** Loggable view of the config: reference locators are omitted, only set/unset is shown. */
export function describeConfig(c: Config): Record<string, unknown> {
  return { auditKeyRef: c.auditKeyRef ? '[set]' : '[unset]', host: c.host, port: c.port };
}
