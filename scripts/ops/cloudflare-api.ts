/**
 * The few Workers API calls that need no build: reading what is deployed, and
 * freezing it by changing one variable. Every unexpected answer is an error.
 */
import { MigrationError } from "../migration/shared";
import { isRealDatabaseId } from "./environment";

interface Binding {
  type: string;
  name: string;
  text?: string;
  id?: string;
  database_id?: string;
}

export interface LiveState {
  /** The deployed version has MAINTENANCE_MODE on. */
  frozen: boolean;
  /** False after a rollback or a version upload that was not deployed. */
  latestIsDeployed: boolean;
  /** Recent deployments. A new ID means someone changed what serves traffic. */
  deploymentIds: string[];
}

/** The same spellings as `isMaintenanceMode` in `src/lib/env.ts`. */
export const isOn = (value: string | undefined) =>
  ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");

const NO_SUCH_WORKER = 10007;

export function createCloudflareApi({
  accountId,
  token,
  fetchImpl = fetch,
}: {
  accountId: string;
  token: string;
  fetchImpl?: typeof fetch;
}) {
  /** `undefined` means the Worker does not exist. */
  async function call<T>(worker: string, path: string, init: RequestInit = {}): Promise<T | undefined> {
    const response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${worker}${path}`,
      { ...init, headers: { Authorization: `Bearer ${token}` } },
    );
    const body = (await response.json()) as { success: boolean; result?: T; errors?: { code?: number }[] };
    if (response.status === 404 && body.errors?.some((e) => e.code === NO_SUCH_WORKER)) return undefined;
    if (!response.ok || !body.success || body.result === undefined) {
      throw new MigrationError(`The Workers API failed for ${worker} (HTTP ${response.status}).`);
    }
    return body.result;
  }

  async function liveState(worker: string): Promise<LiveState | undefined> {
    const deployments = await call<{ deployments: { id: string; versions: { version_id: string }[] }[] }>(worker, "/deployments");
    if (!deployments) return undefined;
    const deploymentIds = deployments.deployments.map((d) => d.id);
    if (!deploymentIds.every((id) => typeof id === "string" && id)) {
      throw new MigrationError(`Cannot identify the deployments of ${worker}.`);
    }
    const deployed = deployments.deployments[0]?.versions ?? [];
    const versions = await call<{ items: { id: string; metadata: { created_on: string } }[] }>(
      worker,
      "/versions?deployable=true",
    );
    // The list's order is not documented, so the newest is picked by date.
    const latest = versions?.items.toSorted((a, b) => b.metadata.created_on.localeCompare(a.metadata.created_on))[0];
    if (deployed.length === 0 || !latest) {
      throw new MigrationError(`Cannot tell which version of ${worker} is deployed.`);
    }
    let frozen = false;
    for (const { version_id } of deployed) {
      const version = await call<{ resources: { bindings: Binding[] } }>(worker, `/versions/${version_id}`);
      if (!version) throw new MigrationError(`Cannot read the deployed version of ${worker}.`);
      frozen ||= isOn(version.resources.bindings.find((b) => b.name === "MAINTENANCE_MODE")?.text);
    }
    return {
      frozen,
      latestIsDeployed: deployed.length === 1 && deployed[0].version_id === latest.id,
      deploymentIds,
    };
  }

  /**
   * Patching settings builds on the latest upload, so it is refused when that
   * is not what serves traffic: it would bring the other code back.
   */
  async function freeze(worker: string): Promise<void> {
    const state = await liveState(worker);
    if (!state) throw new MigrationError(`${worker} does not exist.`);
    if (!state.latestIsDeployed) {
      throw new MigrationError(
        `The deployed version of ${worker} is not the latest upload. Nothing was changed; freeze outside the Worker.`,
      );
    }
    const settings = await call<{ bindings: Binding[] }>(worker, "/settings");
    if (!settings) throw new MigrationError(`Cannot read the settings of ${worker}.`);
    const form = new FormData();
    const bindings = [
      ...settings.bindings
        .filter((b) => b.name !== "MAINTENANCE_MODE")
        .map((b) => ({ type: "inherit", name: b.name })),
      { type: "plain_text", name: "MAINTENANCE_MODE", text: "true" },
    ];
    form.set("settings", new Blob([JSON.stringify({ bindings })], { type: "application/json" }));
    await call(worker, "/settings", { method: "PATCH", body: form });
    if (!(await liveState(worker))?.frozen) {
      throw new MigrationError(`${worker} is still not frozen. Freeze outside the Worker.`);
    }
  }

  /** The D1 UUID a version binds as `DB`. Anything unclear is an error. */
  async function databaseOf(worker: string, versionId: string): Promise<string> {
    const version = await call<{ id: string; resources?: { bindings?: Binding[] } }>(worker, `/versions/${versionId}`);
    const bindings = version?.resources?.bindings;
    if (version?.id !== versionId || !Array.isArray(bindings)) {
      throw new MigrationError(`Cannot read version ${versionId} of ${worker}.`);
    }
    const [db, ...others] = bindings.filter((b) => b.name === "DB");
    const ids = new Set([db?.id, db?.database_id].filter((id) => id !== undefined));
    const [id] = ids;
    if (others.length > 0 || db?.type !== "d1" || ids.size !== 1 || !isRealDatabaseId(id)) {
      throw new MigrationError(`Version ${versionId} of ${worker} has no single, readable D1 binding named DB.`);
    }
    return id;
  }

  /** What serves traffic now and what a rollback would bring back. */
  async function rollbackDatabases(worker: string, versionId: string) {
    const deployments = await call<{ deployments: { versions: { version_id: string }[] }[] }>(worker, "/deployments");
    const serving = deployments?.deployments[0]?.versions;
    if (serving?.length !== 1) {
      throw new MigrationError(`${worker} does not have exactly one deployed version.`);
    }
    return {
      deployed: await databaseOf(worker, serving[0].version_id),
      target: await databaseOf(worker, versionId),
    };
  }

  return { liveState, freeze, rollbackDatabases };
}
