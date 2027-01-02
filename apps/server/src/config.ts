export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Config {
  /** Reference (name/locator) of the audit signing key. Never the key itself. */
  readonly auditKeyRef: string;
  /** Reference to a file holding the app-role connection string. Unset: the server starts without a store. */
  readonly databaseUrlRef: string | undefined;
  /** Directory for signed audit checkpoints, outside the database volume (AC6.1a). Required with a store. */
  readonly checkpointDir: string | undefined;
  /** The database data directory (volume mount), so key and checkpoint locations can be refused inside it. Required with a store. */
  readonly dbDataDir: string | undefined;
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
  const opt = (k: string) => env[k]?.trim() || undefined;
  const databaseUrlRef = opt('MANTLE_DATABASE_URL_REF');
  const checkpointDir = opt('MANTLE_AUDIT_CHECKPOINT_DIR');
  if (databaseUrlRef && !checkpointDir) {
    throw new ConfigError('Refusing to start: MANTLE_AUDIT_CHECKPOINT_DIR must be set when MANTLE_DATABASE_URL_REF is');
  }
  const dbDataDir = opt('MANTLE_DB_DATA_DIR');
  if (databaseUrlRef && !dbDataDir) {
    // Without it the key, connection-string and checkpoint locations cannot be refused inside the database volume.
    throw new ConfigError('Refusing to start: MANTLE_DB_DATA_DIR must be set when MANTLE_DATABASE_URL_REF is');
  }
  return {
    auditKeyRef: (env['MANTLE_AUDIT_KEY_REF'] as string).trim(),
    databaseUrlRef,
    checkpointDir,
    dbDataDir,
    host: env['HOST']?.trim() || '127.0.0.1',
    port,
  };
}

/** Loggable view of the config: reference locators are omitted, only set/unset is shown. */
export function describeConfig(c: Config): Record<string, unknown> {
  return {
    auditKeyRef: c.auditKeyRef ? '[set]' : '[unset]',
    databaseUrlRef: c.databaseUrlRef ? '[set]' : '[unset]',
    checkpointDir: c.checkpointDir ? '[set]' : '[unset]',
    host: c.host,
    port: c.port,
  };
}
