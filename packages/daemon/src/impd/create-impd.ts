import { join } from 'node:path';
import type { ReconcilerRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import packageJson from '../../package.json' with { type: 'json' };
import type { Config } from '../config';
import { readTailscaleStatus } from '../host-net/net/tailscale-status';
import { token } from '../identity/token';
import { createBackupService } from '../imp-ops/backup/backup-service';
import { createIdleLoop } from '../imp-ops/idle/idle-loop';
import { createBuilders } from '../imps/images/builders/create-builders';
import { readMke2fsTarFailure } from '../imps/images/rootfs/read-mke2fs-tar-failure';
import { importBootTemplates } from '../imps/imps/import-boot-templates';
import { importSleepSnapshots } from '../imps/imps/import-sleep-snapshots';
import { createKernelOopsWatch } from '../imps/imps/kernel-oops-watch';
import { removeUnusedDrives } from '../imps/imps/remove-unused-drives';
import { requireNoImpNamedLikeApiHost } from '../imps/imps/require-free-name';
import { warnSharedLabels } from '../imps/imps/warn-shared-labels';
import { createAuthorizedKeys } from '../imps/ssh/authorized-keys';
import { createSecretFiles } from '../network/broker/secrets/secret-files';
import { createDnsToken } from '../network/https/dns/dns-token';
import { createPublicRecordsLink } from '../network/https/public-records-link';
import { createForwardedPeers } from '../network/proxy/forwarded-peers';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import type { TailnetNames } from '../network/tailnet-names/tailnet-names';
import { wireTailnetNames } from '../network/tailnet-names/wire-tailnet-names';
import { isImpSetChange } from '../platform/db/is-imp-set-change';
import { openDatabase } from '../platform/db/open-database';
import { loadOrCreateHostId } from '../platform/host/load-or-create-host-id';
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
import { isUsageChange } from '../vm/storage/is-usage-change';
import { readLiveStorage } from '../vm/storage/read-live-storage';
import { setupSystemFiles } from '../vm/storage/setup-system-files';
import { createImpdApp } from './create-impd-app';
import { createImpdFirewall } from './create-impd-firewall';
import type { LeaseView } from './create-impd-firewall';
import { createImpdHost } from './create-impd-host';
import { createImpdImps } from './create-impd-imps';
import { createImpdMoves } from './create-impd-moves';
import { createImpdServices } from './create-impd-services';
import { createImpdStorage } from './create-impd-storage';
import type { ImpdStorage } from './create-impd-storage';
import { createTailnetAccess } from './create-tailnet-access';
import { createWriteWork } from './create-write-work';
import type { ImpdBoundaries, ImpdDeps } from './impd-deps';
import type { ImpdStartupStep, RunImpdStartupStep } from './impd-startup-steps';
import { loadImpdAccess } from './load-impd-access';
import { registerLeaseDrains } from './register-lease-drains';
import { registerReconcilers, registerSealReconciler } from './register-reconcilers';
import { startImpdListeners } from './start-impd-listeners';
import { startImpdTickers } from './start-impd-tickers';
import { stopImpd } from './stop-impd';
import type { ImpdStopOptions, ImpdStopParts, ImpdStopStep } from './stop-impd';

export async function createImpd(config: Config, boundaries: Readonly<ImpdBoundaries> = {}) {
  const plan: ImpdStopParts = {};

  try {
    return await startImpdParts(config, boundaries, plan);
  } catch (error) {
    await stopImpd(plan, { sleepImps: false });

    throw error;
  }
}

export type Impd = Awaited<ReturnType<typeof createImpd>>;

async function startImpdParts(
  config: Config,
  boundaries: Readonly<ImpdBoundaries>,
  plan: ImpdStopParts,
) {
  const now = boundaries.now ?? Date.now;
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

  runStep('ksm', () => {
    if (config.ksm === null) {
      return;
    }

    const ksm = host.ksm?.readHostStats() ?? null;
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

    const files = await (boundaries.systemFiles ?? setupSystemFiles(config));
    const mke2fsFailure = await (boundaries.readMke2fsTarFailure ?? readMke2fsTarFailure)();

    if (mke2fsFailure !== null) {
      throw new Error(mke2fsFailure);
    }

    return files;
  });

  const hostId = loadOrCreateHostId(config.dataDir);

  const db = await runStep(
    'database',
    () => boundaries.db ?? openDatabase(join(config.dataDir, 'db', 'imp.sqlite'), now),
  );

  plan.db = boundaries.db === undefined ? db : null;

  await requireNoImpNamedLikeApiHost(db, config.https);
  await warnSharedLabels(db);

  const kernelOops = boundaries.imps?.kernelOops ?? createKernelOopsWatch();

  const storage =
    boundaries.storage ??
    createStorageBackend(config, { zfs: { isKernelOopsed: kernelOops.isOopsed } });

  const deps: ImpdDeps = {
    ...boundaries,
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
  const readTailscale = deps.readTailscale ?? (() => readTailscaleStatus(config.tailscaleEnabled));
  const reconcilerHolder: { runner: ReconcilerRunner | null } = { runner: null };

  const governed = runStep('imps', () =>
    createImpdImps(config, deps, {
      storage: stored,
      host: hostParts,
      broker,
      egress,
      ipv6: firewall.ipv6,
      readServiceUrl: (impId) => namesHolder.names?.readUrl(impId) ?? null,
      readTailscale,
      triggerSeal: () => reconcilerHolder.runner?.trigger('artifact-seal'),
    }),
  );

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

  const governor = governed.governor;
  const identity = governed.identity;

  plan.imps = imps;
  leaseView.network = imps.guestNetwork;

  registerLeaseDrains({
    network: imps.guestNetwork,
    egress,
    broker,
    proxyHolder,
  });

  const writeWork = createWriteWork();

  const unsubscribeWrites = db.log.subscribe((event) => {
    if (isUsageChange(event)) {
      diskUsage.requestRefresh();
    }

    if (isImpSetChange(event)) {
      writeWork.run(proxyHolder.proxy?.syncListeners());
      writeWork.run(broker.applyGrants());
      writeWork.run(namesHolder.names?.trySync());
    }
  });

  const dbWrites = {
    stop: async (): Promise<void> => {
      unsubscribeWrites();

      await writeWork.stop();
    },
  };

  plan.dbWrites = dbWrites;

  const operations = governed.operations;

  // the leases and their namespaces come first, as an operation that a restart cut can resume a
  // wake, and the wake needs its guest's namespace; the reconcile then reads the imps it left
  await runStep('reconcile', async () => {
    await imps.restoreNetwork();

    // before the runner resumes anything, so no operation that ended leaves a hold behind
    await removeStaleOperationHolders(db);

    // before recovery and the reconcile read any imp's memory, which now lives in artifacts
    await importSleepSnapshots({ db, storage });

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

    void imps.bootTemplates?.lockKept();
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
    loadImpdAccess(config, deps, authorizedKeys.probeListed, hostId),
  );

  plan.oauth = access.oauth.admin;

  const backups =
    config.backup === null
      ? null
      : createBackupService({
          dataDir: config.dataDir,
          backup: config.backup,
          db,
          imps,
          storage,
          artifacts: governed.artifacts,
          images: stored.images,
          grants: broker,
          tokens: access.tokens,
          networks: services.networks,
          storageGate: stored.storageGate,
          diskBudget: stored.diskBudget,
        });

  const peers = createForwardedPeers(now);

  const tailnetNames =
    config.tailnetNames === null
      ? null
      : wireTailnetNames({
          names: config.tailnetNames,
          hostId,
          dataDir: config.dataDir,
          proxyHolder,
          db,
          imps,
          readTailscale,
          runCommand: deps.runCommand,
        });

  namesHolder.names = tailnetNames;

  const moves = createImpdMoves(
    config,
    deps,
    {
      storage: stored,
      imps,
      artifacts: governed.artifacts,
      broker,
      egress,
      audit: services.audit,
      readIdentity: () => identity,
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
        void tailnetNames?.trySync();
      },
    },
  );

  await runStep('moves', () => moves.recover());

  const api = createImpdApp(config, deps, {
    storage: stored,
    access,
    services,
    imps: { ...imps, ...deps.agent },
    artifacts: governed.artifacts,
    governor,
    broker,
    egress,
    identity,
    peers,
    tailnet: createTailnetAccess(config, deps, readTailscale, hostId),
    backups,
    moves,
    publicRecords,
    checkDnsToken: dnsToken?.check ?? null,
    readTailscale,
    readTailnetNames: tailnetNames === null ? null : tailnetNames.readStatus,
    host,
    isReady: () => state.ready,
    hostId,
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
      hostId,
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

  const idle = createIdleLoop({ config, db, imps, host });

  const tickers = runStep('tickers', () =>
    startImpdTickers(
      config,
      {
        idle,
        oauth: access.oauth.admin,
        governor,
        imps,
        memory: governed.memory,
        proxy: listeners.proxy,
        tailnetNames,
        broker,
        gc: services.gc,
        diskUsage,
        backups,
      },
      { ...(deps.tickerTimer !== undefined && { timer: deps.tickerTimer }) },
    ),
  );

  plan.tickers = tickers;

  const reconcilers = await runStep('reconcilers', async () => {
    const runner = registerReconcilers({
      db,
      now,
      operations,
      retention,
      artifactSealer: governed.artifactSealer,
      network: imps.guestNetwork,
      startTimer: deps.reconcilerTimer ?? startRealTimer,
    });

    await runner.start();

    reconcilerHolder.runner = runner;

    return runner;
  });

  plan.reconcilers = reconcilers;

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
    storage,
    systemFiles,
    governed,
    imps,
    governor,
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
    identity,
    state,
    startup,
    ready,
    stop: (options: Readonly<ImpdStopOptions>): Promise<readonly ImpdStopStep[]> =>
      stopImpd(plan, options),
  };
}

async function setupDefaultImage(
  config: Config,
  images: Readonly<ImpdStorage['images']>,
): Promise<void> {
  try {
    await images.addDefaultImage();

    if (!(await probeDefaultImageName(config, images))) {
      getImpdLogger('image').warning(
        'no image named {defaultImage} (IMP_DEFAULT_IMAGE); impz new uses ubuntu until `impz image add <ref> --name {defaultImage}` adds it',
        { defaultImage: config.defaultImage },
      );
    }
  } catch (error) {
    getImpdLogger('image').error('could not add the default image: {error}', {
      error: getErrorMessage(error),
    });
  }
}

// findDefaultImage reads without bumping an image's last use, and falls back to ubuntu, so the
// image it finds counts only when it holds the configured name itself or as an alias.
async function probeDefaultImageName(
  config: Config,
  images: Readonly<ImpdStorage['images']>,
): Promise<boolean> {
  const found = await images.findDefaultImage();

  if (found === undefined) {
    return false;
  }

  if (found.name === config.defaultImage) {
    return true;
  }

  const aliases = await images.listImageAliases([found.name]);

  return aliases.get(found.name)?.includes(config.defaultImage) ?? false;
}
