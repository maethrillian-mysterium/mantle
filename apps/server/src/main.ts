import { buildApp } from './app.js';
import { ConfigError, describeConfig, loadConfig } from './config.js';

try {
  const config = loadConfig(process.env);
  const app = await buildApp(config);
  app.log.info({ config: describeConfig(config) }, 'starting');
  await app.listen({ host: config.host, port: config.port });
} catch (e) {
  console.error(e instanceof ConfigError ? e.message : `startup failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
