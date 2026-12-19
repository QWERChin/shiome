{ defaultPackage ? null }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.shiome;
  defaultPkg =
    if defaultPackage != null then
      defaultPackage pkgs.stdenv.hostPlatform.system
    else
      pkgs.shiome;
  isDefaultVarLib = lib.hasPrefix "/var/lib/" cfg.stateDir;
  varLibSubdir = lib.removePrefix "/var/lib/" cfg.stateDir;
in
{
  options.services.shiome = {
    enable = lib.mkEnableOption "Shiome (潮目) personal resource subscription center";

    package = lib.mkOption {
      type = lib.types.package;
      default = defaultPkg;
      defaultText = lib.literalExpression "inputs.shiome.packages.\${pkgs.stdenv.hostPlatform.system}.default";
      description = "The Shiome package to run.";
    };

    host = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Listen address for the Shiome HTTP server and Web UI.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 3845;
      description = "Listen port for the Shiome HTTP server and Web UI.";
    };

    stateDir = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/shiome";
      description = ''
        Directory holding the SQLite WAL database, single-instance lock file,
        and per-source account sessions. Always keep this outside any source checkout.
      '';
    };

    poolMaxSlots = lib.mkOption {
      type = lib.types.ints.positive;
      default = 4;
      description = "Maximum resident ordinary source worker processes (Simplified-C pool).";
    };

    poolIdleTtlMs = lib.mkOption {
      type = lib.types.ints.positive;
      default = 600000;
      description = "Idle timeout in milliseconds before evicting an idle ordinary source worker.";
    };

    pollIntervalMs = lib.mkOption {
      type = lib.types.ints.positive;
      default = 5000;
      description = "Scheduler polling interval in milliseconds.";
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Whether to open `services.shiome.port` in the NixOS firewall.";
    };

    dynamicUser = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Whether to run Shiome with systemd DynamicUser. Set to false to use a static
        system user/group (useful when migrating or backing up stateDir directly).
      '';
    };

    user = lib.mkOption {
      type = lib.types.str;
      default = "shiome";
      description = "System user to run Shiome as when `dynamicUser = false`.";
    };

    group = lib.mkOption {
      type = lib.types.str;
      default = "shiome";
      description = "System group to run Shiome as when `dynamicUser = false`.";
    };

    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = ''
        Extra environment variables for `shiome.service` (e.g. standard HTTP_PROXY /
        HTTPS_PROXY / NO_PROXY or SHIOME_SUWAYOMI_URL).
      '';
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "Optional systemd EnvironmentFile for secret or host-specific environment variables.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.hasPrefix "/" cfg.stateDir;
        message = "services.shiome.stateDir must be an absolute path.";
      }
    ];

    users.groups = lib.mkIf (!cfg.dynamicUser && cfg.group == "shiome") {
      shiome = { };
    };

    users.users = lib.mkIf (!cfg.dynamicUser && cfg.user == "shiome") {
      shiome = {
        isSystemUser = true;
        group = cfg.group;
        home = cfg.stateDir;
        description = "Shiome subscription center service user";
      };
    };

    systemd.services.shiome = {
      description = "Shiome (潮目) personal resource subscription center";
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];

      # Standard proxy environment variables (HTTP_PROXY / HTTPS_PROXY / NO_PROXY) are never
      # hardcoded here; operators may supply them externally via services.shiome.environment
      # or services.shiome.environmentFile (the wrapped binary defaults NODE_USE_ENV_PROXY=1).
      environment = cfg.environment // {
        SHIOME_DATA_DIR = cfg.stateDir;
        SHIOME_HOST = cfg.host;
        SHIOME_PORT = toString cfg.port;
        SHIOME_POOL_MAX_SLOTS = toString cfg.poolMaxSlots;
        SHIOME_POOL_IDLE_TTL_MS = toString cfg.poolIdleTtlMs;
        SHIOME_POLL_INTERVAL_MS = toString cfg.pollIntervalMs;
      };

      serviceConfig = lib.mkMerge [
        {
          Type = "simple";
          ExecStart = lib.getExe cfg.package;
          DynamicUser = cfg.dynamicUser;
          WorkingDirectory = cfg.stateDir;

          # Ensure all child source worker processes exit if the main server stops or crashes.
          KillMode = "control-group";
          KillSignal = "SIGTERM";
          TimeoutStopSec = 15;
          Restart = "on-failure";
          RestartSec = 5;

          # Standard hardening compatible with Node.js V8 JIT, child_process.fork(), and SQLite WAL.
          NoNewPrivileges = true;
          PrivateTmp = true;
          ProtectSystem = "strict";
          ProtectHome = true;
          ProtectKernelTunables = true;
          ProtectKernelModules = true;
          ProtectControlGroups = true;
          RestrictNamespaces = true;
          RestrictRealtime = true;
          LockPersonality = true;
          MemoryDenyWriteExecute = false;
        }
        (lib.mkIf (!cfg.dynamicUser) {
          User = cfg.user;
          Group = cfg.group;
          UMask = "0077";
        })
        (lib.mkIf (cfg.environmentFile != null) {
          EnvironmentFile = cfg.environmentFile;
        })
        (lib.mkIf isDefaultVarLib {
          StateDirectory = varLibSubdir;
          StateDirectoryMode = "0700";
        })
        (lib.mkIf (!isDefaultVarLib) {
          ReadWritePaths = [ cfg.stateDir ];
        })
      ];
    };

    networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];
  };
}
