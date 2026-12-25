/**
 * Entry point: wires configuration, storage, Google and the HTTP app together.
 */
import { OcrCache } from './ocr-cache.js';
import { loadConfig, ConfigError } from './config.js';
import { createLogger } from './log.js';
import { checkpoint, cleanupExpired, compact, fileSizes, openDatabase } from './db.js';
import { memoryReport } from './memory.js';
import { AccountStore } from './accounts.js';
import { AuthStore } from './auth/store.js';
import { ClientRegistry } from './auth/clients.js';
import { ConnectorOAuthProvider } from './auth/provider.js';
import { GoogleAuth, type GoogleOAuthConfig } from './google/oauth.js';
import { KeyShareHub } from './keyshare/hub.js';
import { KeyShareMember } from './keyshare/member.js';
import { GoogleClient } from './google/client.js';
import { createApp } from './app.js';
import { SqliteUploadVault, UploadStore } from './uploads.js';
import { FollowupStore } from './followups/store.js';
import { SensitiveContactsStore } from './contacts/sensitive-store.js';
import { ApprovalStore } from './security/approvals.js';
import { RecentRisk } from './security/signals.js';
import { SignatureStore } from './signatures/store.js';
import { FormStore } from './forms/store.js';
import { ScheduledSendStore } from './mail/scheduled-store.js';
import { ScheduledSender } from './mcp/tools/gmail-schedule.js';
import { DigestScheduler, DigestSettingsStore } from './followups/digest.js';
import type { ToolContext } from './mcp/registry.js';
import { allTools } from './mcp/tools/index.js';
import { VERSION } from './version.js';
import { drainHttp } from './web/drain.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How often the daily digest checks whether it is due. */
const DIGEST_TICK_MS = 5 * 60 * 1000;

function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  const log = createLogger(config.logLevel);
  const googleRedirectUri = `${config.baseUrl.origin}/auth/google/callback`;
  if (!config.googleConfigured && !config.sharedKeyServer) {
    log.warn('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set: sign-in and account linking are disabled until they are; the home page shows the remaining setup steps', { home: `${config.baseUrl.origin}/`, googleRedirectUri });
  }
  if (config.storageWarning) log.warn(config.storageWarning);
  const db = openDatabase(config.dbPath);
  const accounts = new AccountStore(db, config.encryptionKey, config.encryptionKeyPrevious);
  if (config.encryptionKeyPrevious) {
    const n = accounts.reencryptWithCurrentKey();
    if (n > 0) log.info('re-encrypted refresh tokens with the current key; TOKEN_ENCRYPTION_KEY_PREVIOUS can be removed', { count: n });
  }
  const store = new AuthStore(db);
  const clients = new ClientRegistry(store, { allowedRedirectUris: config.allowedRedirectUris, cimdAllowedHosts: config.cimdAllowedHosts, dcrEnabled: config.dcrEnabled }, log);
  const provider = new ConnectorOAuthProvider(
    store,
    clients,
    { mcpUrl: config.mcpUrl, consentPath: '/consent', accessTokenTtlSeconds: config.accessTokenTtlSeconds, refreshTokenTtlSeconds: config.refreshTokenTtlSeconds },
    log,
  );
  // Kept as one object: a Google key shared by another server (SHARED_KEY_SERVER) is filled in here, live.
  const googleCfg: GoogleOAuthConfig = { clientId: config.google.clientId, clientSecret: config.google.clientSecret, redirectUri: googleRedirectUri };
  const googleAuth = new GoogleAuth(googleCfg);
  const keyHub = config.shareGoogleKey && config.googleConfigured ? new KeyShareHub(db, config.baseUrl.origin, config.google, log) : undefined;
  if (config.shareGoogleKey && !keyHub) log.warn('SHARE_GOOGLE_KEY is on, but this server has no Google key of its own to share (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)');
  const keyMember = config.sharedKeyServer && !config.googleConfigured ? new KeyShareMember(db, config, googleCfg, log) : undefined;
  keyMember?.applyStored();
  keyMember?.start();
  const googleClient = new GoogleClient(accounts, googleAuth, log, { adminUrl: `${config.baseUrl.origin}/admin` });

  // Files staged from the Claude chat survive deploys: encrypted in the database for 24 hours.
  const uploads = new UploadStore({}, Date.now, new SqliteUploadVault(db, [config.encryptionKey, config.encryptionKeyPrevious]));
  // Tracked follow-ups and dismissed threads, encrypted in the database like the staged files.
  const followups = new FollowupStore(db, [config.encryptionKey, config.encryptionKeyPrevious]);
  if (followups.unreadable > 0) {
    log.warn('no configured key opens some follow-ups: they are kept, unseen, until TOKEN_ENCRYPTION_KEY or TOKEN_ENCRYPTION_KEY_PREVIOUS opens them again', { count: followups.unreadable });
  }
  // The daily follow-up digest, put into an inbox at the time chosen on the admin page (off until enabled there).
  const sensitive = new SensitiveContactsStore(db, [config.encryptionKey, config.encryptionKeyPrevious]);
  const approvals = new ApprovalStore(db, [config.encryptionKey, config.encryptionKeyPrevious]);
  const recentRisk = new RecentRisk();
  const signatures = new SignatureStore(db, [config.encryptionKey, config.encryptionKeyPrevious]);
  const forms = new FormStore(db, [config.encryptionKey, config.encryptionKeyPrevious]);
  if (sensitive.unreadable) log.warn('no configured key opens the list of sensitive contacts: it is kept, unseen, until TOKEN_ENCRYPTION_KEY or TOKEN_ENCRYPTION_KEY_PREVIOUS opens it again');
  const schedules = new ScheduledSendStore(db);
  const ocrCache = new OcrCache(db, [config.encryptionKey, config.encryptionKeyPrevious]);
  const toolCtx: ToolContext = { config, accounts, google: googleClient, log, uploads, followups, sensitive, schedules, ocrCache, approvals, recentRisk, signatures, forms };
  const digest = new DigestScheduler(new DigestSettingsStore(db, config.defaultTimezone), () => toolCtx, log);
  toolCtx.digest = digest;
  const app = createApp({ config, log, accounts, store, clients, provider, googleAuth, googleClient, tools: allTools, uploads, followups, sensitive, schedules, ocrCache, approvals, recentRisk, signatures, forms, digest, keyHub, keyMember });
  // Express 5 calls this callback on failure too (e.g. port already in use), passing the error.
  const server = app.listen(config.port, '0.0.0.0', (err?: Error) => {
    if (err) {
      log.error('could not start listening', { port: config.port, error: err.message });
      process.exit(1);
    }
    log.info('listening', { version: VERSION, port: config.port, mcpUrl: config.mcpUrl.href, googleRedirectUri, tools: allTools.length + 1, accounts: accounts.list().length });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  // Uploads from a phone on a slow connection can take minutes (Node's default cuts a request at 5).
  server.requestTimeout = 15 * 60_000;

  // One line an hour, so the host's memory graph can be read against the process's own figures.
  const logMemory = () => {
    const sizes = fileSizes(db);
    log.info('memory', { ...memoryReport(), dbMb: Math.round((sizes.pages * sizes.pageSize) / 104857.6) / 10, dbFreeMb: Math.round((sizes.freePages * sizes.pageSize) / 104857.6) / 10 });
  };
  logMemory();

  const housekeeping = setInterval(
    () => {
      try {
        const removed = cleanupExpired(db);
        const pruned = store.pruneClients(30 * 24 * 3600);
        // Closed follow-ups are kept 30 days; dismissals outlive the longest look-back (90 days) with room to spare.
        const forgotten = followups.purgeClosedBefore(Date.now() - 30 * DAY_MS) + followups.purgeDismissalsBefore(Date.now() - 180 * DAY_MS) + schedules.purgeBefore(Date.now() - 30 * DAY_MS);
        // Staged files are deleted 24 hours after their last change: their space goes back to the system now.
        uploads.sweep();
        approvals.purge();
        forms.purge();
        signatures.purge(approvals.pending().flatMap((p) => (p.action.kind === 'signature' ? [p.action.fields.photo?.id, p.action.fields.logo?.id].filter((x): x is string => !!x) : [])));
        compact(db);
        if (removed || pruned || forgotten) log.debug('housekeeping', { removed, pruned, followups: forgotten });
        logMemory();
      } catch (err) {
        log.warn('housekeeping failed', { error: err instanceof Error ? err.message : String(err) });
      }
    },
    60 * 60 * 1000,
  );
  housekeeping.unref();

  // At most one digest a day: tick() does nothing until it is due (and records its own failures).
  const digestTimer = setInterval(() => {
    digest.tick().catch((err: unknown) => log.warn('followup digest tick failed', { error: err instanceof Error ? err.name : 'unknown' }));
  }, DIGEST_TICK_MS);
  digestTimer.unref();

  // Drafts scheduled with gmail_schedule_send go out within a minute of their time.
  const sender = new ScheduledSender(schedules, () => ({ ...toolCtx, digest }), log);
  const sendTimer = setInterval(() => {
    sender.tick().catch((err: unknown) => log.warn('scheduled sends tick failed', { error: err instanceof Error ? err.name : 'unknown' }));
  }, 60 * 1000);
  sendTimer.unref();

  let stopAt = 0;
  const shutdown = (signal: string) => {
    if (stopAt) return;
    stopAt = Date.now();
    log.info('shutting down', { signal });
    clearInterval(housekeeping);
    clearInterval(digestTimer);
    clearInterval(sendTimer);
    keyMember?.stop();
    // Calls in flight get 2.5 s to finish; then the database closes and the
    // process exits, so the next container (same volume) starts seconds sooner.
    void drainHttp(server, 2500).then(async () => {
      try {
        checkpoint(db, 'TRUNCATE');
      } catch {
        /* best effort */
      }
      db.close();
      log.info('stopped', { ms: Date.now() - stopAt });
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
