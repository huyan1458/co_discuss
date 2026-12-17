using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [
    (name = "public", address = "127.0.0.1:8787", http = (), service = "entry"),
    (name = "admin", address = "127.0.0.1:8788", http = (), service = (name = "entry", entrypoint = "management"))
  ],
  services = [
    (name = "entry", worker = (
      compatibilityDate = "2026-10-14",
      modules = [
        (name = "entry.mjs", esModule = embed "entry.mjs")
      ],
      bindings = [
        (name = "PUBLIC_URL", fromEnvironment = "PUBLIC_URL"),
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
