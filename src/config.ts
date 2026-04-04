export interface Config {
  port: number;
  target: string;
  mappings: Record<string, string>;
  log: boolean;
  logDir: string;
}

const HELP = `
Usage: model-proxy [options]

Options:
  --target <url>           Upstream API base URL (required)
                           e.g. https://api.openai.com
                               https://api.anthropic.com
  --map <alias>:<model>    Model name mapping, repeatable
                           e.g. --map mcs-5:claude-sonnet-4-6
  --port <n>               Local port to listen on (default: 3000)
  --config <path>          Load options from a JSON config file
  --log                    Enable request/response logging
  --log-dir <path>         Log directory (default: ./logs), implies --log
  --help, -h               Show this help message

Config file format (config.json):
  {
    "port": 3000,
    "target": "https://api.openai.com",
    "mappings": {
      "mcs-5": "claude-sonnet-4-6",
      "mcs-3": "claude-haiku-4-5"
    },
    "log": false,
    "logDir": "./logs"
  }

Examples:
  model-proxy --target https://api.openai.com --map mcs-5:claude-sonnet-4-6
  model-proxy --config config.json --log
  model-proxy --config config.json --log-dir /tmp/proxy-logs
`.trimStart();

export async function loadConfig(): Promise<Config> {
  const args = process.argv.slice(2);

  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  let configFilePath: string | undefined;
  let port: number | undefined;
  let target: string | undefined;
  let log: boolean | undefined;
  let logDir: string | undefined;
  const mappings: Record<string, string> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--config" && args[i + 1]) {
      configFilePath = args[++i];
    } else if (arg === "--port" && args[i + 1]) {
      port = parseInt(args[++i], 10);
      if (isNaN(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${args[i]}`);
      }
    } else if (arg === "--target" && args[i + 1]) {
      target = args[++i].replace(/\/$/, "");
    } else if (arg === "--map" && args[i + 1]) {
      const mapArg = args[++i];
      const colonIdx = mapArg.indexOf(":");
      if (colonIdx === -1) {
        throw new Error(
          `Invalid --map value "${mapArg}": expected format "alias:real-model"`
        );
      }
      const alias = mapArg.slice(0, colonIdx);
      const real = mapArg.slice(colonIdx + 1);
      mappings[alias] = real;
    } else if (arg === "--log") {
      log = true;
    } else if (arg === "--log-dir" && args[i + 1]) {
      logDir = args[++i];
    }
  }

  // Load config file if specified
  let fileConfig: Partial<Config> = {};
  if (configFilePath) {
    try {
      fileConfig = await Bun.file(configFilePath).json();
    } catch (e) {
      throw new Error(`Failed to read config file "${configFilePath}": ${e}`);
    }
  }

  // CLI args override file config
  const resolvedPort = port ?? fileConfig.port ?? 3000;
  const resolvedTarget = (target ?? fileConfig.target ?? "").replace(/\/$/, "");
  const resolvedMappings = { ...(fileConfig.mappings ?? {}), ...mappings };
  // Explicitly providing --log-dir implies the user wants logging enabled
  const resolvedLog = log ?? (logDir !== undefined ? true : undefined) ?? fileConfig.log ?? false;
  const resolvedLogDir = logDir ?? fileConfig.logDir ?? "./logs";

  if (!resolvedTarget) {
    throw new Error(
      'Missing required option: --target <url> (e.g. "https://api.openai.com")'
    );
  }

  return {
    port: resolvedPort,
    target: resolvedTarget,
    mappings: resolvedMappings,
    log: resolvedLog,
    logDir: resolvedLogDir,
  };
}
