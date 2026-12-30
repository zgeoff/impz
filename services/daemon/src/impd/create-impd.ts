import { join } from 'node:path';
import type { ReconcilerRunner } from '@impz/durable';
import packageJson from '../../package.json' with { type: 'json' };
import type { Config } from '../config';
import type { FollowImpRows } from '../core/state/types';
import { readTailscaleStatus } from '../host-net/net/tailscale-status';
import { token } from '../identity/token';
import { createBackupService } from '../imp-ops/backup/backup-service';
import { removeCutOffRestore } from '../imp-ops/backup/remove-cut-off-restore';
import { createIdleLoop } from '../imp-ops/idle/idle-loop';
import { wireBuilders } from '../imps/images/builders/create-builders';
import { readMke2fsTarFailure } from '../imps/images/rootfs/read-mke2fs-tar-failure';
import { importBootTemplates } from '../imps/imps/import-boot-templates';
import { importSleepSnapshots } from '../imps/imps/import-sleep-snapshots';
import { HOST_TAINT_PATH, createKernelOopsWatch } from '../imps/imps/kernel-oops-watch';
import { removeUnusedDrives } from '../imps/imps/remove-unused-drives';
import { warnSharedLabels } from '../imps/imps/warn-shared-labels';
import { createSecretFiles } from '../network/broker/secrets/secret-files';
import { createForwardedPeers } from '../network/proxy/forwarded-peers';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import type { TailnetNames } from '../network/tailnet-names/tailnet-names';
import { wireTailnetNames } from '../network/tailnet-names/wire-tailnet-names';
import { createPublicRecordsLink } from '../platform/http/proxy/public-records-link';
import type { ProxyIngress } from '../platform/http/proxy/types';
import { createStoppableWait } from '../platform/process/create-stoppable-wait';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { startOtlpExport } from '../platform/telemetry/start-otlp-export';
import { checkKsmHost } from '../vm/backends/firecracker/read-ksm-host-stats';
import { createArtifactRetention } from '../vm/storage/artifacts/create-artifact-retention';
import { removeStaleOperationHolders } from '../vm/storage/artifacts/remove-stale-operation-holders';
import { writeDiskOriginHolds } from '../vm/storage/artifacts/write-disk-origin-holds';
import { createDataDirs, removeStartupStaging } from '../vm/storage/build-imp-paths';
import { readLiveStorage } from '../vm/storage/read-live-storage';
import { setupSystemFiles } from '../vm/storage/setup-system-files';
import { createActivityLoop } from './create-activity-loop';
import { createFitChecks } from './create-fit-checks';
import { createImpdApp } from './create-impd-app';
import { createImpdDisk } from './create-impd-disk';
import { createImpdFiles } from './create-impd-files';
import { createImpdFirewall } from './create-impd-firewall';
import type { LeaseView } from './create-impd-firewall';
import { createImpdHost } from './create-impd-host';
import { createImpdImps } from './create-impd-imps';
import { createImpdLifecycle } from './create-impd-lifecycle';
import { createImpdMoves, createImpdTrust } from './create-impd-moves';
import { captureHooks, createImpdAudit, createImpdServices } from './create-impd-services';
import { createImpdStorage } from './create-impd-storage';
import { createTailnetAccess } from './create-tailnet-access';
import {
  createImpdBackground,
  createWriteWork,
  stopBackground,
  stopOperations,
} from './create-write-work';
import { followDbWrites } from './follow-db-writes';
import type { ImpdBoundaries, ImpdDeps } from './impd-deps';
import { loadImpdAccess } from './load-impd-access';
import { loadImpdHost } from './load-impd-host';
import { matchImpdImps } from './match-impd-imps';
import { requireCompatibleHostDatabase } from './open-host-database';
import { registerLeaseDrains } from './register-lease-drains';
import { registerReconcilers, registerSealReconciler } from './register-reconcilers';
import { removeStaleBootTemplates } from './remove-stale-boot-templates';
import { setupDefaultImage } from './setup-default-image';
import { prepareImpdProxy, startImpdListeners } from './start-impd-listeners';
import { startImpdTickers } from './start-impd-tickers';
import { wireImpdRuntime } from './wire-impd-runtime';

export { captureHooks } from './create-impd-services';

export function createImpd(config: Config, boundaries: Readonly<ImpdBoundaries>) {
  const lifecycle = createImpdLifecycle(boundaries);

  return lifecycle.start(() => startImpdParts(config, boundaries, lifecycle));
}

export type Impd = Awaited<ReturnType<typeof createImpd>>;

// within the 10 s that a step of the stop gets, so the names of unfinished work reach the log
const STOP_WRITES_MAX_MS = 9000;

async function startImpdParts(
  config: Config,
  boundaries: Readonly<ImpdBoundaries>,
  lifecycle: ReturnType<typeof createImpdLifecycle>,
) {
  const plan = lifecycle.plan;
  const begin = lifecycle.begin;
  const now = boundaries.clock.now;
  const dbPath = join(config.dataDir, 'db', 'imp.sqlite');

  begin('build');

  await (boundaries.db ?? requireCompatibleHostDatabase(dbPath, boundaries));

  for (const warning of config.warnings) {
    getImpdLogger('https').warning('{warning}', { warning });
  }

  const hostParts = createImpdHost(config, boundaries);
  const host = hostParts.host;

  if (config.ksm !== null) {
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
  }

  // OpenTelemetry leaves a meter taken before the export starts a no-op
  plan.stopTelemetry = await startOtlpExport(process.env, packageJson.version);

  createDataDirs(config.dataDir);

  const systemFiles = await (boundaries.systemFiles ?? setupSystemFiles(boundaries.spawn, config));

  const mke2fsFailure = await (
    boundaries.readMke2fsTarFailure ?? (() => readMke2fsTarFailure(boundaries.runCommand))
  )();

  if (mke2fsFailure !== null) {
    throw new Error(mke2fsFailure);
  }

  const self = await loadImpdHost(config.dataDir);

  const openHostDatabase = boundaries.openHostDatabase ?? boundaries.openDatabase;

  const db = await (boundaries.db ?? openHostDatabase(dbPath, now, boundaries.parts));

  plan.db = boundaries.db === undefined ? db : null;

  removeStartupStaging(config.dataDir);

  await warnSharedLabels(db);

  const kernelOops = boundaries.imps?.kernelOops ?? createKernelOopsWatch(HOST_TAINT_PATH, now);
  const disk = createImpdDisk(config, boundaries, kernelOops.isOopsed);
  const storage = disk.storage;
  const background = createImpdBackground();

  const deps: ImpdDeps = {
    ...boundaries,
    disk,
    background,
    db,
    rootToken: boundaries.rootToken ?? token(config.dataDir),
    storage,
    systemFiles,
    imps: { ...boundaries.imps, kernelOops },
  };

  const proxyHolder: { proxy: (WakeProxy & ProxyIngress) | null } = { proxy: null };
  const peers = createForwardedPeers(now);

  const ingress = prepareImpdProxy(config, { ...deps, peers }, (target, options) =>
    imps.openGuest(target, options),
  );

  const readTailscale =
    deps.readTailscale ?? (() => readTailscaleStatus(config.tailscaleEnabled, deps.runCommand));

  const impRows: { follow?: FollowImpRows } = {};

  const parts = await wireImpdRuntime(config, deps, {
    readImps: () => imps,
    readFiles: () => savedFiles.files,
    createAudit: (tables) => createImpdAudit(deps, tables),
    stopping: lifecycle.stopping,
    boundaries,
    checkList: begin.bind(null, 'check-list'),
    followImpRows: (before, after) => impRows.follow?.(before, after),
    https: { ...deps, ...ingress, config, readTailscale },
  });

  Object.assign(plan, { https: parts.https, stopSessionLogs: parts.sessions?.close });

  const publicRecords = createPublicRecordsLink(parts.https);

  begin('disks');

  // before the sweep, so it finds a row for each template folder that an older impd built
  await importBootTemplates({ db, dataDir: config.dataDir });

  const live = await readLiveStorage(db);

  plan.storage = storage;

  await storage.start(live);

  await writeDiskOriginHolds(db, storage);

  const stored = createImpdStorage(config, deps, parts.tableCore, captureHooks);

  plan.diskUsage = stored.diskUsage;

  begin('beforeImps');

  const secretFiles = createSecretFiles(config.dataDir);

  // the guest network exists once the imps do, and the firewall's services read leases from it
  const leaseView: LeaseView = { network: null };
  const core = parts.tableCore;

  const firewall = await createImpdFirewall(config, deps, { secretFiles, plan, leaseView }, core);

  const egress = firewall.egress;
  const broker = firewall.broker;
  const namesHolder: { names: TailnetNames | null } = { names: null };
  const reconcilerHolder: { runner: ReconcilerRunner | null } = { runner: null };

  const governed = createImpdImps(config, deps, {
    ...parts.forImps,
    storage: stored,
    host: hostParts,
    programs: parts.forImps.wirePrograms(broker.readExecEnv, deps.clock.schedule),
    egress,
    ipv6: firewall.ipv6,
    readServiceUrl: (imp) => namesHolder.names?.readUrl(imp) ?? null,
    readTailnetHostname: async () => {
      const status = await readTailscale();

      return status.hostname;
    },
    triggerSeal: () => reconcilerHolder.runner?.trigger('artifact-seal'),
  });

  impRows.follow = governed.governor.follow;
  plan.stopMetrics = governed.stopMetrics;

  // before the recovery, which can resume a fetch from a peer
  const trust = createImpdTrust(config, deps, self, governed.peerRepositories);
  const imps = governed.imps;
  const retention = createArtifactRetention({ db, storage });

  stored.setArtifacts(governed.artifacts, governed.writeImageTree);

  stored.setRetention(async () => {
    await retention.reconcile({
      signal: new AbortController().signal,
      log: getImpdLogger('events'),
      startOperation: governed.operations.start,
    });
  });

  const savedFiles = await createImpdFiles(config, deps, {
    stored,
    transactions: core.transactions,
    seal: governed.artifacts.waitForSeals,
  });

  plan.imps = imps;
  plan.operations = { stop: () => stopOperations(governed.operations, background) };
  leaseView.network = imps.guestNetwork;

  registerLeaseDrains({ network: imps.guestNetwork, egress, broker, proxyHolder });

  const writeWork = createWriteWork();

  const unsubscribeWrites = followDbWrites({
    log: db.log,
    writeWork,
    diskUsage: stored.diskUsage,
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

  // the leases and their namespaces come first, as an operation that a restart cut can resume a
  // wake, and the wake needs its guest's namespace; the reconcile then reads the imps it left
  await lifecycle.runPhase('beforeImps', parts.earlyParts);

  begin('networks');

  await imps.restoreNetwork();

  // A legacy checkpoint's operation hold can prove its addition was interrupted.
  await governed.capture.recoverEnded().then(() => removeStaleOperationHolders(db));

  // before recovery and the reconcile read any imp's memory, which now lives in artifacts
  await importSleepSnapshots({ db, storage });

  const memoryInventory = await governed.readVmInventory();

  governed.governor.rebuild(memoryInventory);

  begin('cut-work');

  // A recovered operation can wait for a seal, and the full runner starts after this step, so a
  // runner of the seal reconciler alone serves the recovery.
  const recoverySeals = registerSealReconciler({
    db,
    now,
    operations: governed.operations,
    artifactSealer: governed.artifactSealer,
    startTimer: deps.reconcilerTimer ?? startRealTimer,
  });

  try {
    await recoverySeals.start();

    reconcilerHolder.runner = recoverySeals;

    await savedFiles.recoverCaptures(governed.capture.recover);
  } finally {
    reconcilerHolder.runner = null;

    await recoverySeals.stop();
  }

  const builders = wireBuilders(config, deps, {
    imps,
    images: stored.images,
    testRegistry: firewall.testRegistry,
    stopping: lifecycle.stopping,
    openClaims: core.openClaims,
  });

  await matchImpdImps(deps, lifecycle, governed, core);

  stored.setBuilders(builders);

  // stale templates go first, so the drive sweep can remove their drives

  await removeStaleBootTemplates(config.dataDir, governed, hostParts.cgroups);

  background.run('lock the kept boot templates', () => imps.bootTemplates?.lockKept());

  // runs before anything can boot or sleep an imp, so the set of drives in use holds still

  const listedDrives = await imps.bootTemplates?.listDrivePaths();

  for (const name of await removeUnusedDrives(db, {
    dataDir: config.dataDir,
    findPaths: storage.resolveImpPaths,
    currentDrivePath: systemFiles.systemDrivePath,
    templateDrivePaths: listedDrives ?? [],
  })) {
    getImpdLogger('storage').info('removed system drive {name}: no imp uses it', { name });
  }

  await removeCutOffRestore({ dataDir: config.dataDir, db, imps });

  const capture = { ...governed, saved: savedFiles, transactions: core.transactions };

  const services = createImpdServices(config, deps, capture, {
    storage: stored,
    imps,
    artifacts: governed.artifacts,
    egress,
    secretFiles,
    audit: parts.audit,
    holdServicePorts: parts.holdServicePorts,
  });

  const state = { ready: false };

  const access = await loadImpdAccess(config, deps, {
    hostId: self.id,
    trust,
    accessTables: parts.access,
    revocations: parts.revocations,
  });

  plan.oauth = access.oauth.admin;

  const backups =
    config.backup === null
      ? null
      : createBackupService({
          dataDir: config.dataDir,
          ...services.backupWork,
          backup: config.backup,
          db,
          openDatabase: deps.openDatabase,
          imps,
          artifacts: governed.artifacts,
          images: stored.images,
          grants: broker,
          tokens: access.tokens,
          networks: services.networks,
          runCommand: deps.runCommand,
        });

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
      moveClaims: parts.forImps.moveClaims,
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
        stored.diskUsage.requestRefresh();
        background.run('sync the tailnet names', () => tailnetNames?.trySync());
      },
    },
  );

  const fitChecks = createFitChecks(config, deps, { host, stored, egress, services });
  const runtimeWiring = { imps, access, hostId: self.id, audit: services.audit, fitChecks };
  const runtime = parts.createRuntimeParts(config, deps, runtimeWiring, broker.applyGrants);

  // before the moves, which start every deferred operation
  await lifecycle.runPhase('afterImps', [...runtime.parts, stored.imageRecovery]);
  await governed.creates.resumeCreates();
  await moves.recover();

  begin('open');

  const api = createImpdApp(config, deps, {
    apiParts: runtime.apiParts,
    writeImpRights: core.writeImpRights,
    storage: stored,
    access,
    services,
    imps: { ...imps, ...deps.agent },
    readBuilderRemovalToken: builders.readRemovalToken,
    governed,
    artifacts: governed.artifacts,
    governor: governed.governor,
    fitChecks,
    broker,
    egress,
    identity: governed.identity,
    peers,
    tailnet: createTailnetAccess(config, deps, readTailscale, self.id),
    backups,
    moves,
    publicRecords,
    readTailscale,
    readTailnetNames: tailnetNames === null ? null : tailnetNames.readStatus,
    host,
    isReady: () => lifecycle.isReady(state.ready),
    hostId: self.id,
    ...(deps.keepaliveMs !== undefined && { keepaliveMs: deps.keepaliveMs }),
  });

  plan.closeExecSessions = () => {
    api.closeExecSessions('shutdown');
  };

  plan.releaseBuildUploads = api.releaseBuildUploads;

  const listeners = await startImpdListeners(
    config,
    deps,
    {
      api,
      access,
      broker,
      tailnetNames,
      proxy: ingress.proxy,
      proxyHolder,
    },
    plan,
  );

  await lifecycle.runPhase('open', runtime.parts);

  const idle = createActivityLoop(
    { db, imps, host, now, idle: createIdleLoop({ config, db, imps }) },
    parts,
  );

  broker.startRefreshes();
  parts.https?.start();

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
      storage: stored,
      backups,
    },
    {
      onStart: lifecycle.onStartTicker,
      ...(deps.tickerTimer !== undefined && { timer: deps.tickerTimer }),
    },
  );

  lifecycle.startLoops(runtime.parts);

  const runner = registerReconcilers({
    retryParked: governed.creates.retryParked,
    db,
    now,
    operations: governed.operations,
    retention,
    artifactSealer: governed.artifactSealer,
    moveExpirers: [moves.sendExpirer, moves.ticketExpirer, governed.moveReceive.reconciler],
    network: imps.guestNetwork,
    startTimer: deps.reconcilerTimer ?? startRealTimer,
  });

  plan.reconcilers = runner;

  await runner.start();

  reconcilerHolder.runner = runner;

  const ready = (async () => {
    await setupDefaultImage(config, stored.images);

    state.ready = true;
  })();

  background.run('seed the default image', () => ready);

  return {
    ...stored,
    ...savedFiles,
    ...access,
    ...services,
    ...listeners,
    db,
    rootToken: deps.rootToken,
    ...parts,
    ...runtime,
    disk,
    storage,
    systemFiles,
    governed,
    imps,
    governor: governed.governor,
    broker,
    egress,
    builders,
    backups,
    authorizedKeys: access.authorizedKeys,
    peers,
    tailnetNames,
    moves,
    api,
    idle,
    publicRecords,
    readTailscale,
    identity: governed.identity,
    state,
    startup: lifecycle.startup,
    ready,
    stopping: lifecycle.stopping,
    isStarted: lifecycle.isStarted,
    shutdown: lifecycle.stop,
    stop: lifecycle.stopSteps,
  };
}
