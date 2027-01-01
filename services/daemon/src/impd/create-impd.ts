import { join } from 'node:path';
import packageJson from '../../package.json' with { type: 'json' };
import type { Config } from '../config';
import { createImpActivity } from '../core/create-imp-activity';
import { findHttpsLabel } from '../core/create/find-https-label';
import { warnSharedLabels } from '../core/create/warn-shared-labels';
import { removeStaleOperationHolders } from '../core/files/artifacts/remove-stale-operation-holders';
import { writeDiskOriginHolds } from '../core/files/artifacts/write-disk-origin-holds';
import { readLiveStorage } from '../core/files/read-live-storage';
import { removeUnusedDrives } from '../core/files/remove-unused-drives';
import { importSleepSnapshots } from '../core/life/saved-memory/import-sleep-snapshots';
import { importBootTemplates } from '../core/life/templates/import-boot-templates';
import { removePartialDatabaseCopies } from '../platform/db/write-database-copy';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { writeFileDurably } from '../platform/process/write-file-durably';
import { mintSecret } from '../platform/secrets/mint-secret';
import { readTailscaleStatus } from '../services/access/auth/tailscale-status';
import { token } from '../services/access/auth/token';
import { readMke2fsTarFailure } from '../services/images/rootfs/read-mke2fs-tar-failure';
import { createSecretFiles } from '../services/secrets-and-grants/secrets/secret-files';
import { createForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import { checkKsmHost } from '../vm/backends/firecracker/read-ksm-host-stats';
import { HOST_TAINT_PATH, createKernelOopsWatch } from '../vm/host/create-kernel-oops-watch';
import { createDataDirs, removeImageTars } from '../vm/storage/build-imp-paths';
import { setupSystemFiles } from '../vm/storage/setup-system-files';
import { buildNetworkStartParts } from './build-network-start-parts';
import { createActivityLoop } from './create-activity-loop';
import { createImpdDisk } from './create-impd-disk';
import { createImpdFiles } from './create-impd-files';
import { createImpdFirewall } from './create-impd-firewall';
import { createImpdHost } from './create-impd-host';
import { createImpdImages } from './create-impd-images';
import { createImpdLifecycle } from './create-impd-lifecycle';
import { createImpdStorage } from './create-impd-storage';
import { createParts, startOtlpExport } from './create-parts';
import { createImpdBackground, createWriteWork } from './create-write-work';
import { followDbWrites } from './follow-db-writes';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { ImpdBoundaries, ImpdDeps } from './impd-deps';
import { loadImpdAccess } from './load-impd-access';
import { loadImpdHost } from './load-impd-host';
import { matchImpdImps } from './match-impd-imps';
import { requireCompatibleHostDatabase } from './open-host-database';
import { openImpdTables } from './open-impd-tables';
import { removeStaleBootTemplates } from './remove-stale-boot-templates';
import { requireAnswer } from './require-answer';
import { resolveImpdIpv6 } from './resolve-impd-ipv6';
import { setupDefaultImage } from './setup-default-image';
import { startImpdListeners } from './start-impd-listeners';
import { startLongWork } from './start-long-work';
import { TABLES_ONLY_OWNERS } from './tables-only-owners';
import { toImpFieldSnapshot } from './to-imp-field-snapshot';
import { wireCore } from './wire-core';
import { wireImageBuilders } from './wire-image-builders';

export function createImpd(
  config: Config,
  boundaries: Readonly<ImpdBoundaries>,
  onStarting?: (stop: ReturnType<typeof createImpdLifecycle>['stop']) => void,
) {
  const lifecycle = createImpdLifecycle(boundaries);

  onStarting?.(lifecycle.stop);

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

  // a start of impd runs no image write, so any tar here is one that a crash left
  removeImageTars(config.dataDir);

  // a copy that a crash left half scrubbed still holds the ticket secrets
  removePartialDatabaseCopies(config.dataDir);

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
    rootToken: boundaries.rootToken ?? token(config.dataDir, mintSecret),
    storage,
    systemFiles,
    imps: { ...boundaries.imps, kernelOops },
  };

  const peers = createForwardedPeers(now);

  const readTailscale =
    deps.readTailscale ?? (() => readTailscaleStatus(config.tailscaleEnabled, deps.runCommand));

  const activity = createImpActivity();

  const tables = await openImpdTables(db, {
    activity: activity.activity,
    reservedLabel: findHttpsLabel(config.https),
    parts: boundaries.parts,
    extraTablePart: boundaries.extraTablePart,
    claimOwners: boundaries.claimOwners,
  });

  begin('check-list');

  tables.requireDeclaredTables();

  const access = await loadImpdAccess(config, deps, {
    hostId: self.id,
    accessTables: tables.accessTables,
  });

  plan.oauth = access.oauth.admin;

  begin('disks');

  // before the sweep, so it finds a row for each template folder that an older impd built
  await importBootTemplates({ db, dataDir: config.dataDir });

  const live = await readLiveStorage(db);

  plan.storage = storage;

  await storage.start(live);

  await writeDiskOriginHolds(db, storage);

  const stored = createImpdStorage(config, deps);

  plan.diskUsage = stored.diskUsage;

  begin('beforeImps');

  const secretFiles = createSecretFiles(config.dataDir, writeFileDurably);

  const ipv6 = await resolveImpdIpv6(config, deps);

  const core = wireCore(config, deps, {
    tables,
    activity,
    storage: stored,
    host: hostParts,
    ipv6,
    secretFiles,
    stopping: lifecycle.stopping,
  });

  const imps = core.imps;

  tables.followRows(core.governor.follow);

  const savedFiles = await createImpdFiles(config, deps, {
    stored,
    core: tables,
    seal: core.artifacts.waitForSeals,
    runRetention: core.runRetention,
  });

  const images = createImpdImages(config, deps, {
    tables,
    saved: savedFiles,
    diskBudget: stored.diskBudget,
    writeImageTree: core.writeImageTree,
  });

  const firewall = await createImpdFirewall(
    config,
    deps,
    { secretFiles, ipv6, plan, findLease: imps.guestNetwork.findLease },
    tables,
  );

  const egress = firewall.egress;
  const secrets = firewall.secrets;
  const broker = firewall.broker;
  const state = { ready: false };

  const made = createParts(config, deps, {
    selection: boundaries.parts,
    self,
    host,
    tables,
    core,
    storage: stored,
    saved: savedFiles,
    images,
    firewall,
    access,
    peers,
    readTailscale,
    flushSpans: otlpExport?.flushSpans ?? null,
    stopping: lifecycle.stopping,
    isReady: () => lifecycle.isReady(state.ready),
  });

  const owners = boundaries.parts === 'none' ? TABLES_ONLY_OWNERS : new Set(Object.keys(folders));

  tables.requireOwners(owners);

  const sessions = made.sessions;

  Object.assign(plan, { https: made.https, stopSessionLogs: sessions?.close });

  // the network comes first, so each part after it is asked about a guest whose traffic is ruled
  core.join({
    startParts: [
      ...buildNetworkStartParts({ db, egress, broker, dialImp: imps.dialImp }),
      ...made.parts,
      ...(boundaries.startParts ?? []),
    ],
    stopParts: [...made.parts, ...(boundaries.stopParts ?? [])],
    egress: {
      requirePolicy: (policy) => {
        requireAnswer(egress.checkPolicy(policy));
      },
      writeNewPolicy: firewall.writeNewPolicy,
    },
    countSessions: (imp) =>
      sessions?.countSessions(toImpFieldSnapshot(imp)) ?? Promise.resolve(undefined),
    readLegacySessions: sessions?.readLegacySessions ?? (() => []),
    forget: made.activity?.forget ?? (() => {}),
  });

  plan.imps = imps;
  plan.operations = core.operations;
  plan.background = background;

  const writeWork = createWriteWork();

  const unsubscribeWrites = followDbWrites({
    log: db.log,
    writeWork,
    diskUsage: stored.diskUsage,
    egress,
    secrets,
  });

  plan.dbWrites = {
    stop: (timeoutMs) => {
      unsubscribeWrites();

      return writeWork.stop(timeoutMs);
    },
  };

  // the leases and their namespaces come first, as an operation that a restart cut can resume a
  // wake, and the wake needs its guest's namespace; the reconcile then reads the imps it left
  await lifecycle.runPhase('beforeImps', made.parts);

  begin('networks');

  await imps.restoreNetwork();

  await removeStaleOperationHolders(db);

  // before recovery and the reconcile read any imp's memory, which now lives in artifacts
  await importSleepSnapshots({ db, storage });

  const memoryInventory = await core.readVmInventory();

  core.governor.rebuild(memoryInventory);

  begin('cut-work');

  await core.reconcilers.withSeals(() => savedFiles.recoverCaptures(core.operations.recover));

  const builders = wireImageBuilders(config, deps, {
    governed: core,
    images: images.images,
    testRegistry: firewall.testRegistry,
    stopping: lifecycle.stopping,
    openClaims: tables.openClaims,
  });

  await matchImpdImps(lifecycle, core);

  images.setBuilders(builders);

  // stale templates go first, so the drive sweep can remove their drives

  await removeStaleBootTemplates(config.dataDir, core, hostParts.cgroups);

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

  await startLongWork(deps, lifecycle, core, tables);

  begin('afterImps');

  await lifecycle.runPhase('afterImps', made.parts);
  await core.operations.runDeferred();

  begin('open');

  const api = made.api;

  plan.closeExecSessions = api.closeExecSessions.bind(null, 'shutdown');

  const listeners = await startImpdListeners(config, deps, { api, access, broker }, plan);

  await lifecycle.runPhase('open', made.parts);

  const idle = createActivityLoop({ imps, now }, { ...made, tableCore: tables });

  secrets.startRefreshes();
  made.https?.start();

  lifecycle.startTickers([
    { name: 'idle', everyMs: 2000, run: idle.runCheck },
    ...core.loops,

    // a pass runs FIEMAP over every file on XFS, so it runs rarely
    { name: 'disk-usage', everyMs: 300_000, run: stored.diskUsage.runPass },
    ...images.imageLoops,
  ]);

  stored.diskUsage.requestRefresh();
  lifecycle.startLoops(made.parts);

  plan.reconcilers = core.reconcilers;

  await core.reconcilers.start();

  const ready = (async () => {
    await setupDefaultImage(config, images.images);

    state.ready = true;
  })();

  background.run('seed the default image', () => ready);

  return {
    ...stored,
    ...images,
    ...savedFiles,
    ...access,
    ...made,
    ...listeners,
    self,
    db,
    rootToken: deps.rootToken,
    tableCore: tables,
    gc: core.gc,
    proxy: { ...made.wakeProxy, port: made.wakeProxy.readPort() },
    disk,
    storage,
    systemFiles,
    governed: core,
    imps,
    governor: core.governor,
    secrets,
    broker,
    egress,
    networks: firewall.networks,
    policies: firewall.policies,
    builders,
    peers,
    idle,
    readTailscale,
    identity: core.identity,
    state,
    startup: lifecycle.startup,
    ready,
    stopping: lifecycle.stopping,
    isStarted: lifecycle.isStarted,
    shutdown: lifecycle.stop,
    stop: lifecycle.stopSteps,
  };
}
