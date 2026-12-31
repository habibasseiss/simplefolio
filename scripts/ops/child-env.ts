/**
 * What each subprocess of a build or deploy inherits. Everything is an
 * allowlist: a credential reaches only the tool that needs it.
 */
import { join } from "node:path";
import { sanitizedEnv } from "../migration/wrangler";

type Source = Record<string, string | undefined>;

function pick(source: Source, keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    keys.flatMap((key) => (source[key] === undefined ? [] : [[key, source[key]]])),
  );
}

/**
 * For the application build, which runs application and dependency code: no
 * credential and, through `home`, none of the operator's stored logins.
 */
export function buildEnv(home: string, source: Source = process.env): NodeJS.ProcessEnv {
  const asdfDataDir =
    source.ASDF_DATA_DIR ??
    source.PATH?.split(":")
      .map((entry) => entry.match(/^(.+\/\.asdf)(?:\/|$)/)?.[1])
      .find((dir): dir is string => Boolean(dir));

  return {
    ...pick(source, ["PATH", "TMPDIR", "LANG", "CI", "ASDF_DIR", "ASDF_DATA_DIR", "ASDF_NODEJS_VERSION"]),
    ...(asdfDataDir ? { ASDF_DATA_DIR: asdfDataDir } : {}),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    NEXT_TELEMETRY_DISABLED: "1",
    WRANGLER_SEND_METRICS: "false",
  } as unknown as NodeJS.ProcessEnv;
}

/** Git keeps the home directory for its global ignore rules. */
export function gitEnv(source: Source = process.env): NodeJS.ProcessEnv {
  return pick(source, ["PATH", "TMPDIR", "LANG", "HOME", "XDG_CONFIG_HOME"]) as NodeJS.ProcessEnv;
}

/**
 * For Wrangler and OpenNext during a deploy: the Cloudflare credentials and
 * proxy, nothing else. `CI` stays as the caller has it, so a local deploy can
 * still prompt.
 */
export function deployToolEnv(logDir: string, source: Source = process.env): NodeJS.ProcessEnv {
  const env: Source = { ...sanitizedEnv(logDir, true, source) };
  delete env.CI;
  return { ...env, ...pick(source, ["CI"]) } as NodeJS.ProcessEnv;
}
