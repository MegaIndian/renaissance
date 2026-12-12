import Anthropic from '@anthropic-ai/sdk';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { LogController } from 'fastify';
import type { FastifyInstance } from 'fastify';

import { jellyfinAuthenticator } from './auth/authenticator.js';
import type { Authenticator } from './auth/authenticator.js';
import { deezerClient } from './catalogue/deezer.js';
import type { DeezerClient } from './catalogue/deezer.js';
import { discoverJobs } from './discover/jobs.js';
import { discoverService } from './discover/service.js';
import type { DiscoverService } from './discover/service.js';
import { discoverRoutes } from './routes/discover.js';
import { tagRoutes } from './routes/tags.js';
import { tagService } from './tags/service.js';
import { logRoutes } from './routes/log.js';
import { previewRoutes } from './routes/preview.js';
import { musicBrainzClient } from './catalogue/musicbrainz.js';
import type { MusicBrainzClient } from './catalogue/musicbrainz.js';
import { catalogueService } from './catalogue/service.js';
import type { CatalogueService } from './catalogue/service.js';
import type { HubConfig } from './config.js';
import { ownerAccess, transientCollection } from './contracts.js';
import type { AmbiguityPicker, CollectionSink, RequestAccess, RuleSource } from './contracts.js';
import { createStores } from './db/index.js';
import type { Stores } from './db/index.js';
import { createEventBus } from './events/bus.js';
import { lidarrClient } from './fetch/lidarr.js';
import type { LidarrClient } from './fetch/lidarr.js';
import { navidromeClient } from './fetch/navidrome.js';
import type { NavidromeClient } from './fetch/navidrome.js';
import { anthropicPickModel, modelPicker } from './fetch/pick.js';
import { createPipeline } from './fetch/pipeline.js';
import { createRunner } from './fetch/runner.js';
import { slskdClient } from './fetch/slskd.js';
import type { SlskdClient } from './fetch/slskd.js';
import { createHealthState } from './health.js';
import { HttpError } from './http.js';
import type { Fetch } from './http.js';
import { jellyfinLibrary } from './jellyfin/library.js';
import type { JellyfinLibrary } from './jellyfin/library.js';
import { teeLogger } from './log.js';
import type { Logger } from './log.js';
import { createRequestService } from './requests/service.js';
import { createBudget } from './ask/budget.js';
import { createEngine } from './ask/engine.js';
import type { Engine, ModelClient } from './ask/engine.js';
import { loadFixtures, recordedClient, RECORDED_MODEL } from './ask/recorded.js';
import { askRoutes } from './routes/ask.js';
import { aboutService } from './about/service.js';
import type { AboutService } from './about/service.js';
import { loadAboutFixtures, recordedAboutClient } from './about/recorded.js';
import { wikimediaClient } from './about/wikimedia.js';
import type { WikimediaClient } from './about/wikimedia.js';
import { aboutRoutes } from './routes/about.js';
import { userAgent } from './catalogue/musicbrainz.js';
import { budgetRoutes } from './routes/budget.js';
import { ruleRoutes } from './routes/rules.js';
import { catalogueRoutes } from './routes/catalogue.js';
import { eventRoutes } from './routes/events.js';
import { healthRoutes } from './routes/health.js';
import { requestRoutes } from './routes/requests.js';
import { version } from './version.js';

/** Every method a route answers; the preflight for a DELETE (cancel, undo) must allow it. */
export const CORS_METHODS = ['GET', 'HEAD', 'POST', 'DELETE'] as const;

/** Everything the app wires; each piece can be replaced in tests. */
export interface BuildOptions {
  config: HubConfig;
  logger?: boolean;
  stores?: Stores;
  authenticator?: Authenticator;
  library?: JellyfinLibrary;
  musicBrainz?: MusicBrainzClient;
  catalogue?: CatalogueService;
  slskd?: SlskdClient;
  lidarr?: LidarrClient;
  navidrome?: NavidromeClient;
  /** Per-profile collections (F86); default: nothing stored (contracts.ts). */
  collection?: CollectionSink;
  /** Who sees and manages a request (F87); default: the asker and the watchers. */
  access?: RequestAccess;
  /** Discover (F88); default: built on the Deezer client below. */
  discover?: DiscoverService;
  /** A Deezer client for Discover (tests). */
  deezer?: DeezerClient;
  /** False keeps Discover from fetching its songs in the background (tests). Default true. */
  discoverPrefetch?: boolean;
  /** How often Discover's weekly refresh and clean-up are checked. Default hourly; 0 turns it off. */
  discoverTickMs?: number;
  /** How often the mood tagger looks for new songs; 0 turns it off (tests). */
  tagTickMs?: number;
  /** Household rules for the ranking (F80); default: none. */
  rules?: RuleSource;
  /** The tie-break; default: the model when `config.modelPick`, else none. */
  picker?: AmbiguityPicker;
  fetch?: Fetch;
  /** The intent model's client (tests); default: the recorded answers, else the SDK with the key. */
  model?: ModelClient;
  /** The About summaries' client (tests); default: the recorded summaries, else the SDK with the key. */
  aboutModel?: ModelClient;
  /** Wikidata and Wikipedia for About (tests). */
  wikimedia?: WikimediaClient;
  /** About (F81) as a whole (tests). */
  about?: AboutService;
  /** Milliseconds between SSE keepalives; tests shorten it. */
  pingMs?: number;
  /** Milliseconds between Lidarr album polls. */
  albumPollMs?: number;
  /** How long a song import waits for Jellyfin to list it; tests set 0. */
  libraryWaitMs?: number;
  /** Start the pipeline runner (recovery and album polling) with the server. */
  startRunner?: boolean;
}

export async function buildApp(options: BuildOptions): Promise<FastifyInstance> {
  const { config } = options;
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: config.trustProxy,
    // Never log request bodies or headers: they may carry tokens or what the user typed.
    logController: new LogController({ disableRequestLogging: true }),
    // A stop must not wait for an open `/events` stream to leave: its connection is ended with
    // the rest (production AK).
    forceCloseConnections: true,
  });
  const stores = options.stores ?? createStores(config.databasePath);
  // Warnings and errors also go to the error log, read in the player's Settings.
  const log: Logger = teeLogger(app.log, (level, obj, msg) =>
    stores.errors.add({
      source: 'hub',
      level,
      kind: typeof obj.kind === 'string' ? obj.kind : 'hub',
      message: msg,
      detail: scrubDetail(obj),
    }),
  );
  const doFetch = options.fetch ?? fetch;
  // An upstream failure a route did not catch is a hub-side 502 that names the service and
  // nothing else: Fastify's default would answer with Jellyfin's or Lidarr's own status and
  // message, so a revoked token read as the hub's 401 and a path leaked (production AI).
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      log.error(
        {
          kind: 'upstream',
          service: error.service,
          status: error.status,
          url: request.url.split('?')[0],
        },
        'upstream call failed inside a route',
      );
      return reply.code(502).send({ error: 'upstream_error', service: error.service });
    }
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500)
      log.error(
        { kind: 'route', status, url: request.url.split('?')[0], error: (error as Error).message },
        'a route failed',
      );
    return reply.send(error);
  });

  const bus = createEventBus();
  const authenticator =
    options.authenticator ??
    jellyfinAuthenticator({
      url: config.jellyfin.url,
      // Admins (F87) arrive with the whole-house view; Jellyfin's own flag sets the role meanwhile.
      admins: [],
      profiles: stores.profiles,
      cache: stores.cache,
      fetch: doFetch,
    });
  const library =
    options.library ??
    jellyfinLibrary({
      url: config.jellyfin.url,
      apiKey: config.jellyfin.apiKey,
      fetch: doFetch,
      dryRun: config.dryRun,
      log,
    });
  const musicBrainz =
    options.musicBrainz ?? musicBrainzClient({ version, contact: config.contact, fetch: doFetch });
  // One Deezer client (and so one limiter under Deezer's quota) for search and Discover.
  const deezer = deezerClient({ fetch: doFetch });
  const catalogue =
    options.catalogue ??
    catalogueService({
      musicBrainz,
      deezer,
      cache: stores.cache,
      // The full answer the typeahead could not wait for reaches the typist's open panel.
      onLateAnswer: (owner, result) => bus.publish(owner, { type: 'catalogue', result }),
    });

  const slskd =
    options.slskd ??
    (config.slskd.url && config.slskd.apiKey
      ? slskdClient({
          url: config.slskd.url,
          apiKey: config.slskd.apiKey,
          dryRun: config.dryRun,
          log,
          fetch: doFetch,
        })
      : undefined);
  const lidarr =
    options.lidarr ??
    (config.lidarr.url && config.lidarr.apiKey
      ? lidarrClient({
          url: config.lidarr.url,
          apiKey: config.lidarr.apiKey,
          dryRun: config.dryRun,
          log,
          fetch: doFetch,
        })
      : undefined);
  const navidrome =
    options.navidrome ??
    (config.navidrome.url && config.navidrome.user && config.navidrome.password
      ? navidromeClient({
          url: config.navidrome.url,
          user: config.navidrome.user,
          password: config.navidrome.password,
          fetch: doFetch,
          dryRun: config.dryRun,
        })
      : undefined);

  const collection = options.collection ?? transientCollection();
  const picker =
    options.picker ??
    (config.modelPick && config.anthropic.apiKey
      ? modelPicker({
          model: anthropicPickModel({
            apiKey: config.anthropic.apiKey,
            model: config.anthropic.intentModel,
          }),
          log,
        })
      : undefined);
  const pipeline = createPipeline({
    stores,
    bus,
    catalogue,
    library,
    collection,
    // The rules a person saved from the Ask bar (`set_rule`) steer their own fetches (F80).
    rules: options.rules ?? {
      list: (profile: string) => stores.rules.list(profile).map((r) => r.text),
    },
    ...(picker ? { picker } : {}),
    ...(slskd ? { slskd } : {}),
    ...(lidarr ? { lidarr } : {}),
    ...(navidrome ? { navidrome } : {}),
    lidarrDownloadsDir: config.lidarrDownloadsDir,
    dryRun: config.dryRun,
    albumDeadlineMs: config.albumDeadlineMs,
    ...(options.libraryWaitMs !== undefined ? { libraryWaitMs: options.libraryWaitMs } : {}),
    ...(config.lidarr.rootFolder ? { rootFolder: config.lidarr.rootFolder } : {}),
    ...(config.lidarrFailedImportsDir
      ? { lidarrFailedImportsDir: config.lidarrFailedImportsDir }
      : {}),
    log,
  });
  const health = createHealthState();
  const runner = createRunner({
    pipeline,
    stores,
    bus,
    log,
    health,
    ...(options.albumPollMs ? { albumPollMs: options.albumPollMs } : {}),
  });
  const requests = createRequestService({
    stores,
    collection,
    access: options.access ?? ownerAccess,
    library,
    bus,
    enqueue: (id, opts) => runner.enqueue(id, opts),
    promote: (id) => runner.promote(id),
    abandon: (req) => pipeline.abandon(req),
  });

  if (config.corsOrigins.length > 0) {
    // The browser preflights every DELETE (cancel, every undo): the methods must be listed, or the
    // app's Cancel and Undo die in the preflight while the hub never sees them.
    await app.register(cors, { origin: config.corsOrigins, methods: [...CORS_METHODS] });
  }
  // Per client address, every route but /health; 429 with retry-after past the limit.
  if (config.rateLimitPerMinute > 0) {
    await app.register(rateLimit, { max: config.rateLimitPerMinute, timeWindow: '1 minute' });
  }

  await healthRoutes(app, config, authenticator, health);
  await catalogueRoutes(app, { authenticator, catalogue, library });
  await requestRoutes(app, { authenticator, requests });
  // Discover (F88): the answer's songs are fetched in the background so they play at once; a weekly
  // refresh and the 14-day clean-up run on the hour.
  const jobs = discoverJobs({
    stores,
    bus,
    discover: () => discover,
    requests,
    library,
    ...(lidarr ? { lidarr } : {}),
    log,
  });
  const discover: DiscoverService =
    options.discover ??
    discoverService({
      deezer: options.deezer ?? deezer,
      cache: stores.cache,
      hidden: stores.hidden,
      onFresh: (profileId, answer) => {
        const profile = stores.profiles.get(profileId);
        if (profile && (options.discoverPrefetch ?? true))
          void jobs.prefetch(profile, answer).catch(() => undefined);
      },
    });
  await previewRoutes(app, { deezer: options.deezer ?? deezer, log });
  await logRoutes(app, { authenticator, errors: stores.errors, log });
  await discoverRoutes(app, {
    authenticator,
    discover,
    remember: (profile, input) => jobs.remember(profile, input),
  });
  // Mood and energy tags (F77): every library song, from MusicBrainz and Deezer, in the background.
  const tags = tagService({
    library,
    musicBrainz,
    deezer: options.deezer ?? deezer,
    cache: stores.cache,
    log,
  });
  await tagRoutes(app, { authenticator, tags });
  await eventRoutes(app, {
    authenticator,
    bus,
    ...(options.pingMs ? { pingMs: options.pingMs } : {}),
  });
  // The intent engine (F76, ADR 0010): the recorded answers when a folder is named (no model, no
  // key needed), else the model when a key is set, else off (the rows and hits stand alone).
  const budget = createBudget({
    usage: stores.usage,
    capUsd: config.ask.budgetUsdPerMonth,
    model: config.ask.recordedDir ? RECORDED_MODEL : config.anthropic.intentModel,
    dailyCalls: config.ask.dailyCalls,
  });
  const model: ModelClient | undefined =
    options.model ??
    (config.ask.recordedDir
      ? recordedClient(
          loadFixtures(config.ask.recordedDir, (file, why) =>
            log.warn({ kind: 'ask', file, why }, 'recorded answer skipped'),
          ),
        )
      : config.anthropic.apiKey
        ? (new Anthropic({ apiKey: config.anthropic.apiKey, maxRetries: 1 }) as ModelClient)
        : undefined);
  const engine: Engine = createEngine({
    client: model,
    model: config.ask.recordedDir ? RECORDED_MODEL : config.anthropic.intentModel,
    budget,
    stores,
    library,
    catalogue,
    requests,
    log,
  });
  await askRoutes(app, { authenticator, engine, perMinute: config.ask.perMinute });
  // About (F81, ADR 0021): MusicBrainz and Wikipedia read by the hub, summarised with sources by
  // the intent model (or the recorded summaries), on the same budget as the Ask bar.
  const aboutClient: ModelClient | undefined =
    options.aboutModel ??
    (config.ask.aboutRecordedDir
      ? recordedAboutClient(
          loadAboutFixtures(config.ask.aboutRecordedDir, (file, why) =>
            log.warn({ kind: 'about', file, why }, 'recorded summary skipped'),
          ),
        )
      : config.anthropic.apiKey
        ? (new Anthropic({ apiKey: config.anthropic.apiKey, maxRetries: 1 }) as ModelClient)
        : undefined);
  const about =
    options.about ??
    aboutService({
      musicBrainz,
      wikimedia:
        options.wikimedia ??
        wikimediaClient({ userAgent: userAgent(version, config.contact), fetch: doFetch }),
      library,
      cache: stores.cache,
      budget,
      client: aboutClient,
      model: config.ask.aboutRecordedDir ? RECORDED_MODEL : config.anthropic.intentModel,
      log,
    });
  await aboutRoutes(app, { authenticator, about, perMinute: config.ask.perMinute });
  await budgetRoutes(app, { authenticator, budget });
  await ruleRoutes(app, { authenticator, stores });

  app.decorate('hub', {
    stores,
    bus,
    runner,
    pipeline,
    requests,
    catalogue,
    library,
  });
  if (options.startRunner ?? true) {
    app.addHook('onReady', async () => runner.start());
  }
  const discoverTickMs = options.discoverTickMs ?? 60 * 60_000;
  let discoverTimer: NodeJS.Timeout | undefined;
  if ((options.startRunner ?? true) && discoverTickMs > 0) {
    app.addHook('onReady', async () => {
      discoverTimer = setInterval(() => void jobs.tick().catch(() => undefined), discoverTickMs);
      discoverTimer.unref();
    });
  }
  let tagTimer: NodeJS.Timeout | undefined;
  const tagTickMs = options.tagTickMs ?? 6 * 60 * 60_000;
  if ((options.startRunner ?? true) && tagTickMs > 0) {
    app.addHook('onReady', async () => {
      void tags.run();
      tagTimer = setInterval(() => void tags.run(), tagTickMs);
      tagTimer.unref();
    });
  }
  app.addHook('onClose', async () => {
    runner.stop();
    if (discoverTimer) clearInterval(discoverTimer);
    if (tagTimer) clearInterval(tagTimer);
    if (!options.stores) stores.close();
  });
  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    hub: {
      stores: Stores;
      bus: ReturnType<typeof createEventBus>;
      runner: ReturnType<typeof createRunner>;
      pipeline: ReturnType<typeof createPipeline>;
      requests: ReturnType<typeof createRequestService>;
      catalogue: CatalogueService;
      library: JellyfinLibrary;
    };
  }
}

/**
 * The hub when its database cannot be used at start (a read-only volume, a bad path): instead of
 * exiting and restarting in a loop that nothing reports, the process stays up and answers `503`
 * everywhere, `/health` saying `database: error` and why, so the container check fails visibly
 * and the message is one `curl` away. Nothing else runs: no runner, no routes, no keys in use.
 */
export async function buildDegradedApp(options: {
  config: HubConfig;
  error: Error;
  logger?: boolean;
}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: options.config.trustProxy,
    logController: new LogController({ disableRequestLogging: true }),
    forceCloseConnections: true,
  });
  app.log.error({ error: options.error.message }, 'database unusable; serving degraded');
  app.get('/health', async (_request, reply) => {
    reply.code(503);
    return {
      status: 'degraded',
      service: 'renaissance-hub',
      version,
      database: 'error',
      error: options.error.message,
    };
  });
  app.setNotFoundHandler(async (_request, reply) => {
    reply.code(503);
    return { error: 'storage_error', message: 'The hub cannot use its database; see /health' };
  });
  return app;
}

/** A log line's fields for the error log: plain values only, never a token, key or password. */
function scrubDetail(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'kind' || /token|key|password|secret|authorization/i.test(key)) continue;
    if (value instanceof Error) out[key] = value.message;
    else if (value === null || ['string', 'number', 'boolean'].includes(typeof value))
      out[key] = value;
    else {
      try {
        out[key] = JSON.parse(JSON.stringify(value)) as unknown;
      } catch {
        /* left out */
      }
    }
  }
  return out;
}
