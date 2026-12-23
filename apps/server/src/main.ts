import { buildApp } from './app.js';
import { ConfigError, describeConfig, loadConfig } from './config.js';
import { SecretRefError } from './crypto/secret-ref.js';
import { queryAudit } from './store/audit-query.js';
import { loadSigner, openStore, type Store } from './store/runtime.js';

try {
  const config = loadConfig(process.env);
  const signer = loadSigner(config);
  let store: Store | undefined;
  // The app is built first so the store and the checkpoint writer log through its structured (pino) logger. The
  // store is open before listen(), so the closures below never run without it.
  const app = await buildApp(config, {
    ...(config.databaseUrlRef
      ? {
          auditQuery: (q) => {
            if (!store) throw new Error('store not open');
            return queryAudit(store.pool, q);
          },
        }
      : {}),
    health: () => store?.checkpoints.health() ?? { status: 'ok' },
  });
  if (config.databaseUrlRef) store = await openStore(config, signer, app.log);
  app.log.info({ config: describeConfig(config), auditKeyId: signer.keyId, store: store ? 'open' : 'none' }, 'starting');
  const shutdown = async () => {
    await app.close();
    await store?.close(); // writes the shutdown checkpoint (AC6.1a)
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  await app.listen({ host: config.host, port: config.port });
} catch (e) {
  console.error(
    e instanceof ConfigError || e instanceof SecretRefError ? e.message : `startup failed: ${e instanceof Error ? e.message : String(e)}`,
  );
  process.exit(1);
}
