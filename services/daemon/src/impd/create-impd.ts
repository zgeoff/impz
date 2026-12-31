import { join } from 'node:path';
import type { ReconcilerRunner } from '@impz/durable';
import packageJson from '../../package.json' with { type: 'json' };
import type { Config } from '../config';
import type { FollowImpRows } from '../core/state/types';
import { createBackupService } from '../features/backups/backup-service';
import { removeRestoreFiles } from '../features/backups/remove-restore-files';
import type { TailnetNames } from '../features/tailnet-names/tailnet-names';
import { wireTailnetNames } from '../features/tailnet-names/wire-tailnet-names';
import { readTailscaleStatus } from '../host-net/net/tailscale-status';
import { token } from '../identity/token';
import { importBootTemplates } from '../imps/imps/import-boot-templates';
import { importSleepSnapshots } from '../imps/imps/import-sleep-snapshots';
import { removeUnusedDrives } from '../imps/imps/remove-unused-drives';
import { warnSharedLabels } from '../imps/imps/warn-shared-labels';
import { createPublicRecordsLink } from '../platform/http/proxy/public-records-link';
import type { ProxyIngress } from '../platform/http/proxy/types';
import { createStoppableWait } from '../platform/process/create-stoppable-wait';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { wireBuilders } from '../services/images/builders/create-builders';
import { readMke2fsTarFailure } from '../services/images/rootfs/read-mke2fs-tar-failure';
import { createSecretFiles } from '../services/secrets-and-grants/secrets/secret-files';
import { createForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import type { WakeProxy } from '../services/wake-proxy/wake-proxy';
import { checkKsmHost } from '../vm/backends/firecracker/read-ksm-host-stats';
import { HOST_TAINT_PATH, createKernelOopsWatch } from '../vm/host/create-kernel-oops-watch';
import { createArtifactRetention } from '../vm/storage/artifacts/create-artifact-retention';
import { removeStaleOperationHolders } from '../vm/storage/artifacts/remove-stale-operation-holders';
import { writeDiskOriginHolds } from '../vm/storage/artifacts/write-disk-origin-holds';
import { createDataDirs, removeStartupStaging } from '../vm/storage/build-imp-paths';
import { readLiveStorage } from '../vm/storage/read-live-storage';
import { setupSystemFiles } from '../vm/storage/setup-system-files';
import { createActivityLoop } from './create-activity-loop';
import { createFitChecks } from './create-fit-checks';
import { createGrantCopies } from './create-grant-copies';
import { createHostUpkeepLink } from './create-host-upkeep-link';
import { createImageBuildDeps } from './create-image-build-deps';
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
import { createImpdStartHooks } from './create-impd-start-hooks';
import { createImpdStorage } from './create-impd-storage';
import { startOtlpExport } from './create-parts';
import { createTailnetAccess } from './create-tailnet-access';
import { createImpdBackground, createWriteWork } from './create-write-work';
import { followDbWrites } from './follow-db-writes';
import type { ImpdBoundaries, ImpdDeps } from './impd-deps';
import { loadImpdAccess } from './load-impd-access';
import { loadImpdHost } from './load-impd-host';
import { matchImpdImps } from './match-impd-imps';
import { requireCompatibleHostDatabase } from './open-host-database';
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
  const otlpExport = await startOtlpExport(process.env, packageJson.version);

  plan.stopTelemetry = otlpExport?.stop ?? null;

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
  const readImps = (): ReturnType<typeof createImpdImps>['imps'] => imps;

  const parts = await wireImpdRuntime(config, deps, {
    readImps,
    readFiles: () => savedFiles.files,
    createAudit: (tables) => createImpdAudit(deps, tables),
    stopping: lifecycle.stopping,
    boundaries,
    checkList: begin.bind(null, 'check-list'),
    flushSpans: otlpExport?.flushSpans ?? null,
    followImpRows: (before, after) => impRows.follow?.(before, after),
    https: { ...deps, ...ingress, config, readTailscale },
  });

  Object.assign(plan, { https: parts.https, stopSessionLogs: parts.sessions?.close });

  const access = await loadImpdAccess(config, deps, {
    hostId: self.id,
    accessTables: parts.access,
    revocations: parts.revocations,
  });

  plan.oauth = access.oauth.admin;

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
  const secrets = firewall.secrets;
  const broker = firewall.broker;
  const grantCopies = createGrantCopies(core, secrets);
  const namesHolder: { names: TailnetNames | null } = { names: null };
  const reconcilerHolder: { runner: ReconcilerRunner | null } = { runner: null };

  const governed = createImpdImps(config, deps, {
    ...parts.forImps,
    startHooks: createImpdStartHooks(deps, parts.startParts, firewall, { proxyHolder, readImps }),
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

  stored.setImageTreeWriter(governed.writeImageTree);

  stored.setRetention(async () => {
    await retention.reconcile({
      signal: new AbortController().signal,
      log: getImpdLogger('events'),
      startOperation: governed.operations.start,
    });
  });

  const savedFiles = await createImpdFiles(config, deps, {
    stored,
    core,
    seal: governed.artifacts.waitForSeals,
  });

  plan.imps = imps;
  plan.operations = governed.operations;
  plan.background = background;
  leaseView.network = imps.guestNetwork;

  const writeWork = createWriteWork();

  const unsubscribeWrites = followDbWrites({
    log: db.log,
    writeWork,
    diskUsage: stored.diskUsage,
    proxyHolder,
    namesHolder,
    egress,
    secrets,
  });

  // the waits of the move operations and the send poll, which stop with the writes so no loop
  // wakes on a closed database
  const moveWaits = createStoppableWait();

  plan.dbWrites = {
    stop: (timeoutMs) => {
      unsubscribeWrites();

      moveWaits.stop();

      return writeWork.stop(timeoutMs);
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
    governed,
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

  removeRestoreFiles(config.dataDir);

  const capture = { ...governed, saved: savedFiles, transactions: core.transactions };

  const access = await loadImpdAccess(config, deps, {
    hostId: self.id,
    trust,
    accessTables: parts.access,
    revocations: parts.revocations,
  });

  plan.oauth = access.oauth.admin;

  const services = createImpdServices(config, deps, capture, {
    storage: stored,
    imps,
    artifacts: governed.artifacts,
    egress,
    secretFiles,
    grantCopies,
    audit: parts.audit,
    holdServicePorts: parts.holdServicePorts,
    secretTables: core.secretTables,
    accessTables: parts.access,
    tokens: access.tokens,
  });

  const state = { ready: false };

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
      grants: grantCopies,
      egress,
      audit: services.audit,
      readIdentity: () => governed.identity,
      trust,
      governed,
      movePorts: parts.forImps,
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
  const network = { broker, egress, publicRecords, readTailscale, tailnetNames };
  const sources = { host, storage: stored, services, imps, governed, fitChecks, network };
  const buildUpkeepDeps = createHostUpkeepLink(config, deps, sources);

  const wiring = {
    imps,
    access,
    hostId: self.id,
    audit: services.audit,
    fitChecks,
    images: stored.imagesPart,
    imageBuilds: createImageBuildDeps(config, deps, { ...stored, db, audit: services.audit }),
    governed,
    buildUpkeepDeps,
  };

  const runtime = parts.createRuntimeParts(config, deps, wiring, secrets);

  // before the moves, which start every deferred operation
  await lifecycle.runPhase('afterImps', runtime.parts);
  await governed.creates.resumeCreates();
  await moves.recover();

  begin('open');

  const api = createImpdApp(config, deps, {
    apiParts: runtime.apiParts,
    writeImpRights: core.writeImpRights,
    storage: stored,
    access,
    trust,
    services,
    imps: { ...imps, ...deps.agent },
    readBuilderRemovalToken: builders.readRemovalToken,
    governed,
    broker,
    grantCopies,
    secretTables: core.secretTables,
    egress,
    peers,
    tailnet: createTailnetAccess(config, deps, readTailscale, self.id),
    backups,
    moves,
    publicRecords,
    isReady: () => lifecycle.isReady(state.ready),
    hostId: self.id,
    ...(deps.keepaliveMs !== undefined && { keepaliveMs: deps.keepaliveMs }),
  });

  plan.closeExecSessions = () => {
    api.closeExecSessions('shutdown');
  };

  const listeners = await startImpdListeners(
    config,
    deps,
    { api, access, broker, tailnetNames, proxy: ingress.proxy, proxyHolder },
    plan,
  );

  await lifecycle.runPhase('open', runtime.parts);

  const idle = createActivityLoop({ db, imps, host, now }, parts);

  secrets.startRefreshes();
  parts.https?.start();

  startImpdTickers(
    config,
    {
      idle,
      governor: governed.governor,
      imps,
      memory: governed.memory,
      proxy: listeners.proxy,
      tailnetNames,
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
    trust,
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
    secrets,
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
