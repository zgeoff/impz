import { join } from 'node:path';
import type { ReconcilerRunner } from '@impz/durable';
import packageJson from '../../package.json' with { type: 'json' };
import type { Config } from '../config';
import { readTailscaleStatus } from '../host-net/net/tailscale-status';
import { token } from '../identity/token';
import { createBackupService } from '../imp-ops/backup/backup-service';
import { removeCutOffRestore } from '../imp-ops/backup/remove-cut-off-restore';
import { createIdleLoop } from '../imp-ops/idle/idle-loop';
import { createBuilders } from '../imps/images/builders/create-builders';
import { readMke2fsTarFailure } from '../imps/images/rootfs/read-mke2fs-tar-failure';
import { importBootTemplates } from '../imps/imps/import-boot-templates';
import { importSleepSnapshots } from '../imps/imps/import-sleep-snapshots';
import { HOST_TAINT_PATH, createKernelOopsWatch } from '../imps/imps/kernel-oops-watch';
import { removeUnusedDrives } from '../imps/imps/remove-unused-drives';
import { readReservedName, requireNoImpNamedLikeApiHost } from '../imps/imps/require-free-name';
import { warnSharedLabels } from '../imps/imps/warn-shared-labels';
import { createAuthorizedKeys } from '../imps/ssh/authorized-keys';
import { createSecretFiles } from '../network/broker/secrets/secret-files';
import { createDnsToken } from '../network/https/dns/dns-token';
import { createPublicRecordsLink } from '../network/https/public-records-link';
import { createForwardedPeers } from '../network/proxy/forwarded-peers';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import type { TailnetNames } from '../network/tailnet-names/tailnet-names';
import { wireTailnetNames } from '../network/tailnet-names/wire-tailnet-names';
import { createStoppableWait } from '../platform/process/create-stoppable-wait';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { startOtlpExport } from '../platform/telemetry/start-otlp-export';
import { setupSshDir } from '../surface/ssh/load-or-create-host-key';
import { checkKsmHost } from '../vm/backends/firecracker/read-ksm-host-stats';
import { createArtifactRetention } from '../vm/storage/artifacts/create-artifact-retention';
import { removeStaleOperationHolders } from '../vm/storage/artifacts/remove-stale-operation-holders';
import { writeDiskOriginHolds } from '../vm/storage/artifacts/write-disk-origin-holds';
import { createDataDirs } from '../vm/storage/build-imp-paths';
import { createStorageBackend } from '../vm/storage/create-storage-backend';
import { readLiveStorage } from '../vm/storage/read-live-storage';
import { setupSystemFiles } from '../vm/storage/setup-system-files';
import { createImpdApp } from './create-impd-app';
import { createImpdFirewall } from './create-impd-firewall';
import type { LeaseView } from './create-impd-firewall';
import { createImpdHost } from './create-impd-host';
import { createImpdImps } from './create-impd-imps';
import { createImpdMoves, createImpdTrust } from './create-impd-moves';
import { createImpdServices } from './create-impd-services';
import { createImpdStorage } from './create-impd-storage';
import { createImpdTables } from './create-impd-tables';
import { createTailnetAccess } from './create-tailnet-access';
import {
  createImpdBackground,
  createWriteWork,
  stopBackground,
  stopOperations,
} from './create-write-work';
import { followDbWrites } from './follow-db-writes';
import type { ImpdBoundaries, ImpdDeps } from './impd-deps';
import type { ImpdStartupStep, RunImpdStartupStep } from './impd-startup-steps';
import { loadImpdAccess } from './load-impd-access';
import { loadImpdHost } from './load-impd-host';
import { registerLeaseDrains } from './register-lease-drains';
import { registerReconcilers, registerSealReconciler } from './register-reconcilers';
import { setupDefaultImage } from './setup-default-image';
import { startImpdListeners } from './start-impd-listeners';
import { startImpdTickers } from './start-impd-tickers';
import { stopImpd } from './stop-impd';
import type { ImpdStopOptions, ImpdStopParts, ImpdStopStep } from './stop-impd';

export async function createImpd(config: Config, boundaries: Readonly<ImpdBoundaries>) {
  const plan: ImpdStopParts = {};

  try {
    return await startImpdParts(config, boundaries, plan);
  } catch (error) {
    await stopImpd(plan, { sleepImps: false });

    throw error;
  }
}

export type Impd = Awaited<ReturnType<typeof createImpd>>;

// within the 10 s that a step of the stop gets, so the names of unfinished work reach the log
const STOP_WRITES_MAX_MS = 9000;

async function startImpdParts(
  config: Config,
  boundaries: Readonly<ImpdBoundaries>,
  plan: ImpdStopParts,
) {
  const now = boundaries.clock.now;
  const startup: ImpdStartupStep[] = [];

  const runStep: RunImpdStartupStep = (step, task) => {
    startup.push(step);

    return task();
  };

  for (const warning of config.warnings) {
    getImpdLogger('https').warning('{warning}', { warning });
  }

  const hostParts = createImpdHost(config, boundaries);
  const host = hostParts.host;

  await runStep('ksm', async () => {
    if (config.ksm === null) {
      return;
    }

    const stats = await host.ksm?.readHostStats();

    const ksm = stats ?? null;
    const refusal = checkKsmHost(host.readKernel(), ksm);

    if (refusal !== null) {
      throw new Error(refusal);
    }

    if (ksm?.running === false) {
      getImpdLogger('memory').info(
        'IMP_KSM is on, but ksmd does not run (/sys/kernel/mm/ksm/run is 0)',
      );
    }
  });

  // OpenTelemetry leaves a meter taken before the export starts a no-op
  const stopTelemetry = await runStep('telemetry', () =>
    startOtlpExport(process.env, packageJson.version),
  );

  plan.stopTelemetry = stopTelemetry;

  const systemFiles = await runStep('data-dir', async () => {
    createDataDirs(config.dataDir);

    const files = await (boundaries.systemFiles ?? setupSystemFiles(boundaries.spawn, config));

    const mke2fsFailure = await (
      boundaries.readMke2fsTarFailure ?? (() => readMke2fsTarFailure(boundaries.runCommand))
    )();

    if (mke2fsFailure !== null) {
      throw new Error(mke2fsFailure);
    }

    return files;
  });

  const self = await loadImpdHost(config.dataDir);

  const openHostDatabase = boundaries.openHostDatabase ?? boundaries.openDatabase;
  const dbPath = join(config.dataDir, 'db', 'imp.sqlite');

  const db = await runStep('database', () => boundaries.db ?? openHostDatabase(dbPath, now));

  plan.db = boundaries.db === undefined ? db : null;

  await requireNoImpNamedLikeApiHost(db, config.https);
  await warnSharedLabels(db);

  const kernelOops = boundaries.imps?.kernelOops ?? createKernelOopsWatch(HOST_TAINT_PATH, now);

  const storage =
    boundaries.storage ??
    createStorageBackend(config, {
      now,
      run: boundaries.runCommand,
      streams: boundaries.createStreamRunner(),
      zfs: { isKernelOopsed: kernelOops.isOopsed },
    });

  const background = createImpdBackground();

  const deps: ImpdDeps = {
    ...boundaries,
    background,
    db,
    rootToken: boundaries.rootToken ?? token(config.dataDir),
    storage,
    systemFiles,
    imps: { ...boundaries.imps, kernelOops },
  };

  // on ZFS this mounts the disks, so it runs before any VM is re-adopted or woken
  await runStep('storage', async () => {
    // before the sweep, so it finds a row for each template folder that an older impd built
    await importBootTemplates({ db, dataDir: config.dataDir });

    const live = await readLiveStorage(db);

    await storage.start(live);

    await writeDiskOriginHolds(db, storage);
  });

  plan.storage = storage;

  const stored = createImpdStorage(config, deps);
  const diskUsage = stored.diskUsage;

  plan.diskUsage = diskUsage;

  const secretFiles = createSecretFiles(config.dataDir);

  // the guest network exists once the imps do, and the firewall's services read leases from it
  const leaseView: LeaseView = { network: null };

  const firewall = await runStep('firewall', () =>
    createImpdFirewall(config, deps, { secretFiles, plan, leaseView }),
  );

  const broker = firewall.broker;
  const egress = firewall.egress;
  const proxyHolder: { proxy: WakeProxy | null } = { proxy: null };
  const publicRecords = createPublicRecordsLink();
  const dnsTokenSource = config.https?.dns.token ?? null;
  const dnsToken = dnsTokenSource === null ? null : createDnsToken(dnsTokenSource, now);
  const namesHolder: { names: TailnetNames | null } = { names: null };

  const readTailscale =
    deps.readTailscale ?? (() => readTailscaleStatus(config.tailscaleEnabled, deps.runCommand));

  const reconcilerHolder: { runner: ReconcilerRunner | null } = { runner: null };

  const governed = runStep('imps', () =>
    createImpdImps(config, deps, {
      storage: stored,
      host: hostParts,
      broker,
      egress,
      ipv6: firewall.ipv6,
      readServiceUrl: (imp) => namesHolder.names?.readUrl(imp) ?? null,
      readTailscale,
      triggerSeal: () => reconcilerHolder.runner?.trigger('artifact-seal'),
    }),
  );

  // before the recovery, which can resume a fetch from a peer
  const trust = createImpdTrust(config, deps, self, governed.peerRepositories);
  const imps = governed.imps;
  const retention = createArtifactRetention({ db, storage });

  stored.setArtifacts(governed.artifacts);

  stored.setRetention(async () => {
    await retention.reconcile({
      signal: new AbortController().signal,
      log: getImpdLogger('events'),
      startOperation: governed.operations.start,
    });
  });

  plan.imps = imps;
  plan.operations = { stop: () => stopOperations(governed.operations, background) };

  const parts = await createImpdTables(db, imps, readReservedName(config.https), boundaries.parts);

  leaseView.network = imps.guestNetwork;

  registerLeaseDrains({ network: imps.guestNetwork, egress, broker, proxyHolder });

  const writeWork = createWriteWork();

  const unsubscribeWrites = followDbWrites({
    log: db.log,
    writeWork,
    diskUsage,
    proxyHolder,
    namesHolder,
    egress,
    broker,
  });

  // the waits of the move operations and the send poll, which stop with the writes so no loop
  // wakes on a closed database
  const moveWaits = createStoppableWait();

  plan.dbWrites = {
    stop: async (): Promise<void> => {
      unsubscribeWrites();

      moveWaits.stop();

      await stopBackground(writeWork, STOP_WRITES_MAX_MS);
    },
  };

  const operations = governed.operations;

  // the leases and their namespaces come first, as an operation that a restart cut can resume a
  // wake, and the wake needs its guest's namespace; the reconcile then reads the imps it left
  await runStep('reconcile', async () => {
    await imps.restoreNetwork();

    // before the runner resumes anything, so no operation that ended leaves a hold behind
    await removeStaleOperationHolders(db);

    // before recovery and the reconcile read any imp's memory, which now lives in artifacts
    await importSleepSnapshots({ db, storage });

    // before recovery, whose wakes ask the pool for pages beside the guests that run
    await imps.rebuildPoolCharges();

    // A recovered operation can wait for a seal, and the full runner starts after this step, so a
    // runner of the seal reconciler alone serves the recovery.
    const recoverySeals = registerSealReconciler({
      db,
      now,
      operations,
      artifactSealer: governed.artifactSealer,
      startTimer: deps.reconcilerTimer ?? startRealTimer,
    });

    await recoverySeals.start();

    reconcilerHolder.runner = recoverySeals;

    try {
      await operations.recover();
    } finally {
      reconcilerHolder.runner = null;

      await recoverySeals.stop();
    }

    await imps.reconcileImps();
  });

  const builders = createBuilders({
    config,
    db,
    imps: { ...imps, ...deps.agent },
    images: stored.images,
    ensureImage: stored.images.ensureBuilderImage,
    testRegistry: firewall.testRegistry,
  });

  stored.setBuilders(builders);

  await runStep('builders', () => builders.removeLeftovers());

  // stale templates go first, so the drive sweep can remove their drives
  await runStep('boot-templates', async () => {
    const stale = await imps.bootTemplates?.removeStale();

    for (const key of stale ?? []) {
      getImpdLogger('boot').info('removed boot template {key}: this host boots something else', {
        key: key.slice(0, 12),
      });
    }

    background.run('lock the kept boot templates', () => imps.bootTemplates?.lockKept());
  });

  // runs before anything can boot or sleep an imp, so the set of drives in use holds still
  await runStep('system-drives', async () => {
    const listedDrives = await imps.bootTemplates?.listDrivePaths();

    const removed = await removeUnusedDrives(db, {
      dataDir: config.dataDir,
      findPaths: storage.resolveImpPaths,
      currentDrivePath: systemFiles.systemDrivePath,
      templateDrivePaths: listedDrives ?? [],
    });

    for (const name of removed) {
      getImpdLogger('storage').info('removed system drive {name}: no imp uses it', { name });
    }
  });

  await runStep('restores', () => removeCutOffRestore({ dataDir: config.dataDir, db, imps }));

  const services = createImpdServices(config, deps, {
    storage: stored,
    imps,
    artifacts: governed.artifacts,
    egress,
    secretFiles,
  });

  const state = { ready: false };

  // a key in this file cannot be bound to a token, so the SSH gateway and the token store
  // share one reader
  const authorizedKeys = createAuthorizedKeys(join(setupSshDir(config.dataDir), 'authorized_keys'));

  const access = await runStep('access', () =>
    loadImpdAccess(config, deps, authorizedKeys.probeListed, { hostId: self.id, trust }),
  );

  plan.oauth = access.oauth.admin;

  const backups =
    config.backup === null
      ? null
      : createBackupService({
          dataDir: config.dataDir,
          backup: config.backup,
          db,
          openDatabase: deps.openDatabase,
          imps,
          storage,
          artifacts: governed.artifacts,
          images: stored.images,
          grants: broker,
          tokens: access.tokens,
          networks: services.networks,
          storageGate: stored.storageGate,
          diskBudget: stored.diskBudget,
          now,
          runCommand: deps.runCommand,
        });

  const peers = createForwardedPeers(now);

  const tailnetNames =
    config.tailnetNames === null
      ? null
      : wireTailnetNames({
          names: config.tailnetNames,
          hostId: self.id,
          config,
          proxyHolder,
          db,
          imps,
          readTailscale,
          runCommand: deps.runCommand,
          now,
          fetch: deps.fetch,
        });

  namesHolder.names = tailnetNames;

  const moves = createImpdMoves(
    config,
    deps,
    {
      storage: stored,
      imps,
      broker,
      egress,
      audit: services.audit,
      readIdentity: () => governed.identity,
      trust: access.trust,
      governed,
      wait: moveWaits.wait,
    },
    {
      readTailnetIp: async () => {
        const status = await readTailscale();

        return status.ip;
      },
      releaseName: async () => {
        await tailnetNames?.runSync();
      },
      onCommitted: () => {
        diskUsage.requestRefresh();
        background.run('sync the tailnet names', () => tailnetNames?.trySync());
      },
    },
  );

  // before the moves, which start every deferred operation
  await runStep('creates', () => governed.creates.resumeCreates());
  await runStep('moves', () => moves.recover());

  const api = createImpdApp(config, deps, {
    apiParts: parts.apiParts,
    storage: stored,
    access,
    services,
    imps: { ...imps, ...deps.agent },
    governed,
    artifacts: governed.artifacts,
    governor: governed.governor,
    broker,
    egress,
    identity: governed.identity,
    peers,
    tailnet: createTailnetAccess(config, deps, readTailscale, self.id),
    backups,
    moves,
    publicRecords,
    checkDnsToken: dnsToken?.check ?? null,
    readTailscale,
    readTailnetNames: tailnetNames === null ? null : tailnetNames.readStatus,
    host,
    isReady: () => state.ready,
    hostId: self.id,
    ...(deps.keepaliveMs !== undefined && { keepaliveMs: deps.keepaliveMs }),
  });

  plan.closeExecSessions = api.closeExecSessions;
  plan.releaseBuildUploads = api.releaseBuildUploads;

  const listeners = await startImpdListeners(
    config,
    deps,
    {
      api,
      access,
      imps,
      hostId: self.id,
      peers,
      broker,
      audit: services.audit,
      authorizedKeys,
      publicRecords,
      dnsToken,
      readTailscale,
      tailnetNames,
      proxyHolder,
    },
    { runStep, plan },
  );

  const idle = createIdleLoop({ config, db, imps, host, now });

  plan.tickers = runStep('tickers', () =>
    startImpdTickers(
      config,
      {
        idle,
        oauth: access.oauth.admin,
        governor: governed.governor,
        imps,
        memory: governed.memory,
        proxy: listeners.proxy,
        tailnetNames,
        broker,
        services,
        diskUsage,
        backups,
      },
      { ...(deps.tickerTimer !== undefined && { timer: deps.tickerTimer }) },
    ),
  );

  await runStep('reconcilers', async () => {
    const runner = registerReconcilers({
      retryParked: governed.creates.retryParked,
      db,
      now,
      operations,
      retention,
      artifactSealer: governed.artifactSealer,
      moveExpirers: [moves.sendExpirer, moves.ticketExpirer, governed.moveReceive.reconciler],
      network: imps.guestNetwork,
      startTimer: deps.reconcilerTimer ?? startRealTimer,
    });

    await runner.start();

    reconcilerHolder.runner = runner;
    plan.reconcilers = runner;
  });

  const ready = runStep('default-image', async () => {
    await setupDefaultImage(config, stored.images);

    state.ready = true;
  });

  return {
    ...stored,
    ...access,
    ...services,
    ...listeners,
    db,
    rootToken: deps.rootToken,
    ...parts,
    storage,
    systemFiles,
    governed,
    imps,
    governor: governed.governor,
    broker,
    egress,
    builders,
    backups,
    authorizedKeys,
    peers,
    tailnetNames,
    moves,
    api,
    idle,
    publicRecords,
    dnsToken,
    readTailscale,
    identity: governed.identity,
    state,
    startup,
    ready,
    stop: (options: Readonly<ImpdStopOptions>): Promise<readonly ImpdStopStep[]> =>
      stopImpd(plan, options),
  };
}
