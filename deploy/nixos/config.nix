# What services.imp does to the system: the imp-host unit, and the network,
# firewall and kernel settings it needs. The
# options are in options.nix; module.nix imports both.
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.imp;
  podman = "${config.virtualisation.podman.package}/bin/podman";
  zfs = cfg.storage == "zfs";
  ownFirewall = cfg.hostFirewall == "own";
  ipv6 = cfg.ipv6.enable;
  # The podman run arguments, shared with deploy/imp-host.service and
  # bootstrap.sh (scripts/render/render-imp-host.ts writes those two from it). A
  # $NAME word is env-file words in the unit, and an option here.
  hostArgs = lib.importJSON ../imp-host.args.json;
  # The network imp-host runs on with IPv6, and its bridge, which the
  # forward rules below name; host-env.sh has the same from the same file.
  hostNetwork = hostArgs.network.name;
  hostBridge = hostArgs.network.bridge;
  # the bridge of Podman's default network, which imp-host runs on without IPv6
  defaultBridge = "podman0";
  # the seccomp profile from the store, not /etc/imp
  seccomp = "seccomp=${../imp-host.seccomp.json}";
  privileges = map (
    word: if word == "seccomp=/etc/imp/imp-host.seccomp.json" then seccomp else word
  ) (lib.flatten hostArgs.privileges);
  envWords = {
    "$IMP_PUBLIC_PORTS" = lib.concatMap (port: [
      "-p"
      port
    ]) cfg.publicPorts;
    "$IMP_HOST_NETWORK" = lib.optionals ipv6 [
      "--network"
      hostNetwork
    ];
  };
  # The unit passes IMP_HOST_ADDRESSES from its probe file with a bare -e;
  # here imp-host-env.sh writes it into the env file.
  addressesLine = [
    "-e"
    "IMP_HOST_ADDRESSES"
  ];
  # The unit's --env-file is on the system disk, and podman keeps every value
  # it reads in the container's config there too. Here imp-host-env.sh writes
  # the file to tmpfs, and the container gets it as a read-only mount that
  # host/entrypoint.sh exports from.
  envFileLine = [
    "--env-file"
    "/etc/imp/imp-host.env"
  ];
  envFile = "/run/imp-host/env";
  envFileInContainer = "/run/imp/env";
  sharedLines =
    lib.throwIfNot (lib.elem envFileLine hostArgs.lines)
      "services.imp: deploy/imp-host.args.json has no --env-file /etc/imp/imp-host.env line, which the module moves to tmpfs"
      (
        lib.concatMap (
          line:
          if line == addressesLine then
            [ ]
          else if line == envFileLine then
            [
              [
                "-v"
                "${envFile}:${envFileInContainer}:ro"
                "-e"
                "IMP_ENV_FILE=${envFileInContainer}"
              ]
            ]
          else
            [ line ]
        ) hostArgs.lines
      );
  sharedArgs = lib.concatMap (
    word:
    if lib.hasPrefix "$" word then
      envWords.${word}
        or (throw "services.imp: deploy/imp-host.args.json has ${word}, which the module has no option for")
    else
      [ word ]
  ) (lib.flatten sharedLines);
  # The unit probes for each path; the module knows from its config. A new
  # probed path fails evaluation here until it gets a condition.
  probedWhen = {
    "/dev/zfs" = zfs;
    # Linux 6.1 added the userfaultfd device
    "/dev/userfaultfd" = lib.versionAtLeast config.boot.kernelPackages.kernel.version "6.1";
    "/proc/sys/net/ipv6" = config.networking.enableIPv6;
  };
  # An entry with a setting goes in only where settings give it that value,
  # as the unit reads it from the env file.
  settingValue = name: toString (cfg.settings.${name} or "");
  settingOn = entry: !(entry ? setting) || settingValue entry.setting.name == entry.setting.value;
  probedArgs = lib.concatMap (
    entry: lib.optionals (probedWhen.${entry.path} && settingOn entry) entry.args
  ) hostArgs.probed;
  stateDir = "/var/lib/imp-host";
  # Secret files outside the store: each is copied before every start to
  # /run/imp-host (0400) and the copy is mounted read-only, so a missing
  # source never stops podman run; the copy is then empty, which the reader
  # treats as no secret. The Tailscale key is read by tailscale inside the
  # container only when the node has to join (host/scripts/tailscale-up.sh);
  # the backup password by restic, through IMP_BACKUP_PASSWORD_FILE, which
  # imp-host-env.sh sets only when the copy holds one.
  secrets = lib.filter (secret: secret.source != null) [
    {
      name = "tailscale-authkey";
      source = cfg.tailscaleAuthKeyFile;
      env = "IMP_TAILSCALE_AUTHKEY_FILE";
      missing = "the node starts from its saved state and cannot join again without a key";
    }
    {
      name = "backup-password";
      source = cfg.backupPasswordFile;
      env = null;
      missing = "backups stay off";
    }
  ];
  stagedPath = name: "/run/imp-host/${name}";
  containerPath = name: "/run/imp/${name}";
  secretArgs = lib.concatMap (
    secret:
    [
      "-v"
      "${stagedPath secret.name}:${containerPath secret.name}:ro"
    ]
    ++ lib.optionals (secret.env != null) [
      "-e"
      "${secret.env}=${containerPath secret.name}"
    ]
  ) secrets;
  stageSecrets = pkgs.writeShellScript "imp-host-secrets" ''
    set -euo pipefail
    export PATH=${lib.makeBinPath [ pkgs.coreutils ]}
    install -d -m 0700 /run/imp-host
    stage() {
      if [ -f "$1" ] && [ -s "$1" ] && [ -r "$1" ]; then
        install -m 0400 "$1" "$2"
      else
        install -m 0400 /dev/null "$2"
        echo "imp-host: $1 is missing or empty; $3" >&2
      fi
    }
    ${lib.concatMapStrings (secret: ''
      stage ${lib.escapeShellArg secret.source} ${stagedPath secret.name} ${lib.escapeShellArg secret.missing}
    '') secrets}
  '';
  # The DNS API token, staged on its own: impd reads it at each DNS call,
  # so a new token must reach the running container. The container mounts
  # the directory, where imp-host-dns-token.sh renames each new copy in; a
  # bind-mounted file would keep its old inode.
  dnsToken = cfg.dnsApiTokenFile != null;
  dnsStageDir = "/run/imp-host/dns";
  dnsContainerDir = "/run/imp/dns";
  dnsArgs = lib.optionals dnsToken [
    "-v"
    "${dnsStageDir}:${dnsContainerDir}:ro"
    "-e"
    "IMP_DNS_API_TOKEN_FILE=${dnsContainerDir}/token"
  ];
  stageDnsToken = pkgs.writeShellScript "imp-host-dns-token" ''
    export PATH=${
      lib.makeBinPath [
        pkgs.coreutils
        pkgs.diffutils
        pkgs.gnugrep
      ]
    }
    exec ${pkgs.bash}/bin/bash ${./imp-host-dns-token.sh} ${lib.escapeShellArg cfg.dnsApiTokenFile} ${dnsStageDir}
  '';
  runArgs = privileges ++ probedArgs ++ sharedArgs ++ secretArgs ++ dnsArgs ++ [ cfg.image ];
  # The keys podman run sets with -e KEY=value. host/entrypoint.sh exports the
  # env file over the container's env, so imp-host-env.sh leaves these keys
  # out of it, and they keep their -e values as they would over --env-file.
  containerKeys =
    let
      args = sharedArgs ++ secretArgs ++ dnsArgs;
    in
    lib.concatLists (
      lib.imap1 (
        i: word:
        let
          next = lib.elemAt args i;
        in
        lib.optional (word == "-e" && i < lib.length args && lib.hasInfix "=" next) (
          lib.head (lib.splitString "=" next)
        )
      ) args
    );

  # The module's own keys; settings may not set them (an assertion below).
  # No secret goes here: it is in the Nix store.
  moduleSettings = {
    IMP_HOST_IMAGE = cfg.image;
    IMP_STORAGE_BACKEND = cfg.storage;
    IMP_ZFS_ROOT = if zfs then cfg.zfs.root else "";
    IMP_HOST_FIREWALL = cfg.hostFirewall;
    IMP_HOST_IPV6 = if ipv6 then "on" else "off";
    IMP_HOST_SUBNET6 = lib.optionalString ipv6 cfg.ipv6.subnet;
    IMP_EGRESS_DENY = lib.concatStringsSep "," cfg.egressDeny;
  };
  overridden = lib.attrNames (
    lib.intersectAttrs (
      moduleSettings
      // {
        TAILSCALE_AUTHKEY = "";
        IMP_PUBLIC_PORTS = "";
        IMP_HOST_NETWORK = "";
        IMP_BACKUP_PASSWORD_FILE = "";
        IMP_DNS_API_TOKEN_FILE = "";
      }
    ) cfg.settings
  );
  settingsFile = pkgs.writeText "imp-host-settings.env" (
    lib.concatStrings (
      lib.mapAttrsToList (key: value: "${key}=${toString value}\n") (cfg.settings // moduleSettings)
    )
  );

  writeEnv = pkgs.writeShellScript "imp-host-env" ''
    export PATH=${
      lib.makeBinPath [
        pkgs.coreutils
        pkgs.gawk
        pkgs.gnused
        pkgs.gnugrep
        pkgs.iproute2
      ]
    }
    export IMP_SETTINGS=${settingsFile}
    export IMP_STORAGE=${cfg.storage}
    export IMP_RAM_BUDGET=${lib.optionalString (cfg.ramBudgetMiB != null) (toString cfg.ramBudgetMiB)}
    export IMP_ARC_MAX=${lib.optionalString (cfg.zfs.arcMaxMiB != null) (toString cfg.zfs.arcMaxMiB)}
    export IMP_SECRETS=${lib.optionalString (cfg.environmentFile != null) cfg.environmentFile}
    export IMP_BACKUP_STAGED=${
      lib.optionalString (cfg.backupPasswordFile != null) (stagedPath "backup-password")
    }
    export IMP_BACKUP_IN_CONTAINER=${containerPath "backup-password"}
    export IMP_CONTAINER_KEYS=${lib.escapeShellArg (lib.concatStringsSep " " containerKeys)}
    export IMP_ENV_OUT=${envFile}
    install -d -m 0700 /run/imp-host
    exec ${pkgs.bash}/bin/bash ${./imp-host-env.sh} ${../lib/host-env.sh}
  '';

  # The image the unit runs. With imageArchive, it is loaded whenever the
  # archive differs from the one loaded last: a store path names its
  # content, so a new archive is a new path. Without, it is pulled when
  # missing.
  ensureImage = pkgs.writeShellScript "imp-host-image" ''
    set -euo pipefail
    ref=${lib.escapeShellArg cfg.image}
    ${
      if cfg.imageArchive != null then
        ''
          stamp=${stateDir}/image-archive
          if ${podman} image exists "$ref" \
            && [ "$(cat "$stamp" 2>/dev/null)" = ${cfg.imageArchive} ]; then
            exit 0
          fi
          echo "imp-host: loading $ref from ${cfg.imageArchive}"
          ${podman} load -q -i ${cfg.imageArchive} >/dev/null
          ${podman} image exists "$ref" \
            || { echo "imp-host: ${cfg.imageArchive} does not hold $ref" >&2; exit 1; }
          echo ${cfg.imageArchive} >"$stamp"
        ''
      else
        ''
          ${podman} image exists "$ref" || ${podman} pull -q "$ref"
        ''
    }
  '';

  # The network imp-host runs on with IPv6, made as bootstrap.sh makes it,
  # and made again when it differs (the options say what it is) and nothing
  # else is on it. Without IPv6, one an earlier generation made goes.
  ensureNetwork = pkgs.writeShellScript "imp-host-network" ''
    set -euo pipefail
    export PATH=${
      lib.makeBinPath [
        config.virtualisation.podman.package
        pkgs.coreutils
        pkgs.gawk
        pkgs.gnugrep
      ]
    }
    source ${../lib/host-env.sh}
    ${
      if ipv6 then
        ''
          ipv6_subnet=$(subnet6 ${lib.escapeShellArg cfg.ipv6.subnet}) \
            || { echo "imp-host: services.imp.ipv6.subnet is ${cfg.ipv6.subnet}; want an IPv6 /64" >&2; exit 1; }
          if inspect=$(podman network inspect -f "$NETWORK_FORMAT" "$HOST_NETWORK" 2>/dev/null); then
            drift=$(network_drift "$ipv6_subnet" "$inspect")
            [ -n "$drift" ] || exit 0
            others=$(network_others)
            if [ -n "$others" ]; then
              echo "imp-host: the $HOST_NETWORK network differs ($drift), and $others use it; move them off it" >&2
              exit 1
            fi
            echo "imp-host: the $HOST_NETWORK network differs ($drift); making it again"
            podman network rm "$HOST_NETWORK" >/dev/null
          fi
          create_host_network "$ipv6_subnet"
        ''
      else
        ''
          if podman network exists "$HOST_NETWORK" && [ -z "$(network_others)" ]; then
            podman network rm "$HOST_NETWORK" >/dev/null
          fi
        ''
    }
  '';

  # How the host keeps its IPv6 default route once Podman turns on
  # forwarding (bootstrap.sh's ensure_router_adverts): a static route needs
  # nothing, networkd keeps router adverts with IPv6AcceptRA = true, and
  # otherwise the owner says (ipv6.routerAdverts).
  staticRoute6 = config.networking.defaultGateway6 != null;
  networkdKeepsRa =
    cfg.ipv6.uplink != null
    && lib.any (
      network:
      (network.matchConfig.Name or null) == cfg.ipv6.uplink
      && lib.elem (network.networkConfig.IPv6AcceptRA or null) [
        true
        "yes"
      ]
    ) (lib.attrValues config.systemd.network.networks);
  raKept = staticRoute6 || networkdKeepsRa || cfg.ipv6.routerAdverts != null;
  # NixOS's dhcpcd solicits router adverts itself (ipv6rs) and may set
  # accept_ra back, so "kernel" needs it off on the uplink.
  dhcpcdOnUplink =
    let
      uplink = config.networking.interfaces.${cfg.ipv6.uplink} or { useDHCP = null; };
    in
    config.networking.dhcpcd.enable
    && !config.networking.useNetworkd
    && (if uplink.useDHCP != null then uplink.useDHCP else config.networking.useDHCP);
  kernelRaClear =
    cfg.ipv6.routerAdverts != "kernel"
    || cfg.ipv6.uplink == null
    || !dhcpcdOnUplink
    || config.networking.dhcpcd.IPv6rs == false;
  # Forwarding from imp-host's bridge. Where networking.firewall filters it,
  # the module admits imp-host's bridge alone (br-imphost with IPv6, else
  # podman0); nothing is trusted for input. The denied ranges drop in a
  # chain of their own, from either bridge: a drop in any forward chain is
  # final, and NixOS's chain accepts ICMPv6 before any rule of ours could
  # run. Only new flows drop, so the replies of a flow from a denied range
  # (a pod that reaches a public imp) still pass.
  forwardFilter = config.networking.firewall.filterForward && config.networking.nftables.enable;
  nftSet = names: "{ ${lib.concatMapStringsSep ", " (name: ''"${name}"'') names} }";
  acceptSet = nftSet [ (if ipv6 then hostBridge else defaultBridge) ];
  denySet = nftSet (lib.optional ipv6 hostBridge ++ [ defaultBridge ]);
  denied = lib.partition (cidr: lib.hasInfix ":" cidr) cfg.forwardDeny;
  denyRule =
    family: cidrs:
    lib.optional (cidrs != [ ])
      "iifname ${denySet} ${family} daddr { ${lib.concatStringsSep ", " cidrs} } ct direction original drop";
  denyRules = denyRule "ip" denied.wrong ++ denyRule "ip6" denied.right;

  # host-env.sh's ruleset, which bootstrap.sh loads too, for hostFirewall =
  # "own", for the SSH ports.
  firewallRules = pkgs.runCommand "imp-firewall.nft" { } ''
    ${pkgs.bash}/bin/bash -c 'source "$1"; shift; render_firewall "$@"' render \
      ${../lib/host-env.sh} ${lib.escapeShellArgs (map toString config.services.openssh.ports)} >$out
  '';
in
{
  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = pkgs.stdenv.hostPlatform.system == "x86_64-linux";
        message = "services.imp: the imp-host image is x86_64 only";
      }
      {
        assertion = overridden == [ ];
        message = "services.imp.settings sets ${lib.concatStringsSep ", " overridden}; use the module's options (image, storage, zfs.root, hostFirewall, tailscaleAuthKeyFile, backupPasswordFile, dnsApiTokenFile, publicPorts, egressDeny) instead";
      }
      {
        assertion = !zfs || config.networking.hostId != null;
        message = "services.imp: ZFS needs networking.hostId, and a reinstall must keep the same one, or the pool will not import";
      }
      {
        assertion = zfs || (config.fileSystems ? "/var/lib/imp");
        message = "services.imp: with storage = \"xfs\", declare /var/lib/imp (XFS with reflink) in fileSystems";
      }
      {
        assertion = !(ownFirewall && config.networking.firewall.enable);
        message = "services.imp: hostFirewall = \"own\" needs networking.firewall.enable = false; two firewalls each drop what the other admits";
      }
      {
        assertion = !(config.networking.nftables.enable && config.networking.nftables.flushRuleset);
        message = "services.imp: networking.nftables.flushRuleset would flush netavark's rules on every reload; leave it false";
      }
      {
        assertion = !ipv6 || raKept;
        message = "services.imp.ipv6: Podman turns on IPv6 forwarding, and with it on, router adverts that set the host's IPv6 default route are dropped unless something keeps them. Set one of: a static networking.defaultGateway6; services.imp.ipv6.uplink with a systemd.network.networks entry for it that sets networkConfig.IPv6AcceptRA = true; services.imp.ipv6.routerAdverts = \"kernel\" (with ipv6.uplink: accept_ra = 2); or services.imp.ipv6.routerAdverts = \"handled\" when your DHCP client keeps them";
      }
      {
        assertion = cfg.ipv6.routerAdverts != "kernel" || cfg.ipv6.uplink != null;
        message = "services.imp.ipv6.routerAdverts = \"kernel\" needs services.imp.ipv6.uplink, the interface to set accept_ra = 2 on";
      }
      {
        assertion = kernelRaClear;
        message = "services.imp.ipv6.routerAdverts = \"kernel\": dhcpcd runs on ${toString cfg.ipv6.uplink} and solicits router adverts itself, and may set accept_ra back. Set networking.dhcpcd.IPv6rs = false, or use \"handled\"";
      }
      {
        assertion = cfg.forwardDeny == [ ] || config.networking.nftables.enable;
        message = "services.imp.forwardDeny needs networking.nftables.enable = true, for its table";
      }
    ];

    virtualisation.podman.enable = true;
    # nft, to inspect the imp table
    environment.systemPackages = lib.mkIf ownFirewall [ pkgs.nftables ];

    boot.kernelModules = [
      "kvm"
      "tun"
      "loop"
    ]
    ++ lib.optional zfs "zfs";
    boot.kernel.sysctl = {
      # Guests are sized past RAM by design: the governor sleeps imps to keep
      # the awake ones under the budget, so large sparse maps must not fail.
      "vm.overcommit_memory" = 1;
      # Keep guest memory in RAM; the governor measures RAM per VM.
      "vm.swappiness" = 1;
    }
    # the slash form keeps a dotted interface name (eth0.100) whole
    // lib.optionalAttrs (ipv6 && cfg.ipv6.routerAdverts == "kernel") {
      "net/ipv6/conf/${cfg.ipv6.uplink}/accept_ra" = 2;
    };

    boot.supportedFilesystems.zfs = lib.mkIf zfs true;
    boot.zfs.extraPools = lib.mkIf (zfs && cfg.zfs.importPool) [ cfg.zfs.pool ];
    # Virtio disks have no serial, so /dev/disk/by-id (the default) has no
    # link to them and the import finds the pool MISSING; ZFS partitions a
    # whole disk, so by-partuuid has one.
    boot.zfs.devNodes = lib.mkIf (zfs && cfg.zfs.importPool) (lib.mkDefault "/dev/disk/by-partuuid");
    boot.extraModprobeConfig = lib.mkIf (zfs && cfg.zfs.arcMaxMiB != null) ''
      options zfs zfs_arc_max=${toString (cfg.zfs.arcMaxMiB * 1024 * 1024)}
    '';

    networking.firewall.extraForwardRules = lib.mkIf forwardFilter ''iifname ${acceptSet} accept comment "imp: imp-host's egress"'';
    networking.nftables.tables.imp-forward = lib.mkIf (cfg.forwardDeny != [ ]) {
      family = "inet";
      content = ''
        # services.imp.forwardDeny, before networking.firewall's chain
        chain forward {
          type filter hook forward priority filter - 1; policy accept;
          ${lib.concatStringsSep "\n  " denyRules}
        }
      '';
    };

    systemd.tmpfiles.rules = [
      "d /etc/imp 0755 root root -"
      "d /var/lib/imp 0755 root root -"
      "d ${stateDir} 0700 root root -"
    ];

    # imp's dataset, with mountpoint=legacy: the host never mounts it. Made
    # only when missing; the pool is the operator's.
    systemd.services.imp-zfs-dataset = lib.mkIf zfs {
      description = "imp's ZFS dataset";
      wants = [ "zfs-import.target" ];
      after = [ "zfs-import.target" ];
      path = [ config.boot.zfs.package ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
      };
      script = ''
        root=${lib.escapeShellArg cfg.zfs.root}
        if ! zfs list -H -o name "$root" >/dev/null 2>&1; then
          zfs create -o mountpoint=legacy "$root"
        fi
        [ "$(zfs get -H -o value mountpoint "$root")" = legacy ] \
          || { echo "imp-zfs-dataset: $root has mountpoint $(zfs get -H -o value mountpoint "$root"), not legacy" >&2; exit 1; }
      '';
    };

    # deploy/bootstrap.sh's imp-firewall.service, for hostFirewall = "own".
    systemd.services.imp-firewall = lib.mkIf ownFirewall {
      description = "imp host firewall (inbound SSH only)";
      unitConfig.DefaultDependencies = false;
      wants = [ "network-pre.target" ];
      before = [
        "network-pre.target"
        "shutdown.target"
      ];
      conflicts = [ "shutdown.target" ];
      wantedBy = [ "sysinit.target" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = "${pkgs.nftables}/bin/nft -f ${firewallRules}";
        ExecReload = "${pkgs.nftables}/bin/nft -f ${firewallRules}";
        ExecStop = "${pkgs.nftables}/bin/nft delete table inet imp_host";
      };
    };

    # The image imp-host runs, loaded or pulled before it starts. A oneshot
    # that stays inactive, so each start of imp-host runs it again.
    systemd.services.imp-host-image = {
      description = "imp host image (load or pull)";
      # podman has no daemon whose start would wait for the network, and a
      # pull at boot needs it
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      # It runs at each start of imp-host, so systemd's default limit of 5
      # starts in 10 s would fail imp-host on a dependency before its own
      # limit applies.
      unitConfig.StartLimitIntervalSec = 0;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = ensureImage;
        TimeoutStartSec = "15min";
      };
    };

    # The token again whenever its file changes, and every 5 minutes for
    # what PathChanged misses, such as a symlink pointed somewhere new.
    systemd.services.imp-host-dns-token = lib.mkIf dnsToken {
      description = "imp host DNS API token (stage a new one for impd)";
      serviceConfig = {
        Type = "oneshot";
        ExecStart = stageDnsToken;
      };
    };
    systemd.paths.imp-host-dns-token = lib.mkIf dnsToken {
      description = "imp host DNS API token file";
      wantedBy = [ "multi-user.target" ];
      pathConfig.PathChanged = cfg.dnsApiTokenFile;
    };
    systemd.timers.imp-host-dns-token = lib.mkIf dnsToken {
      description = "imp host DNS API token, every 5 minutes";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "5min";
        OnUnitActiveSec = "5min";
      };
    };

    systemd.services.imp-host = {
      description = "imp host (impd, Firecracker, tailscaled)";
      documentation = [ "https://github.com/zgeoff/impz/blob/main/docs/guides/nixos.md" ];
      wantedBy = [ "multi-user.target" ];
      requires = [ "imp-host-image.service" ] ++ lib.optional zfs "imp-zfs-dataset.service";
      wants = [ "network-online.target" ];
      after = [
        "network-online.target"
        "imp-host-image.service"
      ]
      ++ lib.optional zfs "imp-zfs-dataset.service";
      unitConfig = {
        RequiresMountsFor = "/var/lib/imp";
        # A start that keeps failing (a refused budget, a missing pool) stops
        # after five tries instead of looping.
        StartLimitIntervalSec = 300;
        StartLimitBurst = 5;
      };
      serviceConfig = {
        Type = "exec";
        ExecStartPre =
          lib.optional (secrets != [ ]) stageSecrets
          ++ lib.optional dnsToken stageDnsToken
          ++ [
            writeEnv
            # A container left over from a crash would hold the name.
            "-${podman} rm -f imp-host"
            ensureNetwork
          ];
        ExecStart = "${podman} run ${lib.escapeShellArgs runArgs}";
        # SIGTERM makes impd sleep every awake imp; it gets up to 120 s.
        ExecStop = "${podman} stop -t 120 imp-host";
        TimeoutStartSec = "15min";
        TimeoutStopSec = 150;
        Restart = "on-failure";
        RestartSec = 5;
      };
    };
  };
}
