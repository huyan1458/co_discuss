using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [
    (name = "public", address = "127.0.0.1:8787", http = (), service = "entry"),
    (name = "admin", address = "127.0.0.1:8788", http = (), service = (name = "entry", entrypoint = "management")),
    (name = "hosted", address = "127.0.0.1:8789", http = (), service = (name = "entry", entrypoint = "hosted_entry"))
  ],
  services = [
    (name = "entry", worker = (
      compatibilityDate = "2026-10-14",
      modules = [
        (name = "entry.mjs", esModule = embed "entry.mjs")
      ],
      bindings = [
        (name = "PUBLIC_URL", fromEnvironment = "PUBLIC_URL"),
        (name = "SHARED_RELAY", fromEnvironment = "SHARED_RELAY"),
        (name = "MAX_MACHINES", fromEnvironment = "MAX_MACHINES"),
        (name = "HOSTED_ENTRY_URL", fromEnvironment = "HOSTED_ENTRY_URL"),
        (name = "HOSTED_ALLOWED_MACHINES", fromEnvironment = "HOSTED_ALLOWED_MACHINES"),
        (name = "HOSTED_PUBLIC_ORIGINS", fromEnvironment = "HOSTED_PUBLIC_ORIGINS"),
        (name = "RATE_LIMIT_PER_MACHINE_RPM", fromEnvironment = "RATE_LIMIT_PER_MACHINE_RPM"),
        (name = "RATE_LIMIT_GLOBAL_RPM", fromEnvironment = "RATE_LIMIT_GLOBAL_RPM"),
        (name = "RATE_LIMIT_CLAIM_PER_IP_RPH", fromEnvironment = "RATE_LIMIT_CLAIM_PER_IP_RPH"),
        (name = "DB", wrapped = (moduleName = "cloudflare-internal:d1-api",
          innerBindings = [(name = "fetcher", service = (name = "database", props = (json = "{\"database\":\"entry\"}")))])),
        (name = "RELAY", durableObjectNamespace = "MachineRelay"),
        (name = "ASSETS", service = "assets")
      ],
      durableObjectNamespaces = [(className = "MachineRelay", uniqueKey = "relay", enableSql = true)],
      durableObjectStorage = (localDisk = "state")
    )),
    (name = "database", worker = (
      compatibilityDate = "2026-10-14",
      modules = [(name = "d1.js", bundled = "/workerd/d1.js")],
      bindings = [(name = "DATABASE", durableObjectNamespace = "D1Database")],
      durableObjectNamespaces = [(className = "D1Database", uniqueKey = "d1", enableSql = true)],
      durableObjectStorage = (localDisk = "state")
    )),
    (name = "state", disk = (path = "/data/entry", writable = true)),
    (name = "assets", disk = (path = "/app/dist/pages"))
  ]
);
