/**
 * The few read-only Workers API calls: what is deployed and which database a
 * version binds. Every unexpected answer is an error.
 */
import { OpsError } from "./shared";
import { isRealDatabaseId } from "./environment";

interface Binding {
  type: string;
  name: string;
  id?: string;
  database_id?: string;
}

export interface LiveState {
  /** False after a rollback or a version upload that was not deployed. */
  latestIsDeployed: boolean;
  /** Recent deployments. A new ID means someone changed what serves traffic. */
  deploymentIds: string[];
}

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
  async function call<T>(worker: string, path: string): Promise<T | undefined> {
    const response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${worker}${path}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const body = (await response.json()) as { success: boolean; result?: T; errors?: { code?: number }[] };
    if (response.status === 404 && body.errors?.some((e) => e.code === NO_SUCH_WORKER)) return undefined;
    if (!response.ok || !body.success || body.result === undefined) {
      throw new OpsError(`The Workers API failed for ${worker} (HTTP ${response.status}).`);
    }
    return body.result;
  }

  async function liveState(worker: string): Promise<LiveState | undefined> {
    const deployments = await call<{ deployments: { id: string; versions: { version_id: string }[] }[] }>(worker, "/deployments");
    if (!deployments) return undefined;
    const deploymentIds = deployments.deployments.map((d) => d.id);
    if (!deploymentIds.every((id) => typeof id === "string" && id)) {
      throw new OpsError(`Cannot identify the deployments of ${worker}.`);
    }
    const deployed = deployments.deployments[0]?.versions ?? [];
    const versions = await call<{ items: { id: string; metadata: { created_on: string } }[] }>(
      worker,
      "/versions?deployable=true",
    );
    // The list's order is not documented, so the newest is picked by date.
    const latest = versions?.items.toSorted((a, b) => b.metadata.created_on.localeCompare(a.metadata.created_on))[0];
    if (deployed.length === 0 || !latest) {
      throw new OpsError(`Cannot tell which version of ${worker} is deployed.`);
    }
    return {
      latestIsDeployed: deployed.length === 1 && deployed[0].version_id === latest.id,
      deploymentIds,
    };
  }

  /** The D1 UUID a version binds as `DB`. Anything unclear is an error. */
  async function databaseOf(worker: string, versionId: string): Promise<string> {
    const version = await call<{ id: string; resources?: { bindings?: Binding[] } }>(worker, `/versions/${versionId}`);
    const bindings = version?.resources?.bindings;
    if (version?.id !== versionId || !Array.isArray(bindings)) {
      throw new OpsError(`Cannot read version ${versionId} of ${worker}.`);
    }
    const [db, ...others] = bindings.filter((b) => b.name === "DB");
    const ids = new Set([db?.id, db?.database_id].filter((id) => id !== undefined));
    const [id] = ids;
    if (others.length > 0 || db?.type !== "d1" || ids.size !== 1 || !isRealDatabaseId(id)) {
      throw new OpsError(`Version ${versionId} of ${worker} has no single, readable D1 binding named DB.`);
    }
    return id;
  }

  /** What serves traffic now and what a rollback would bring back. */
  async function rollbackDatabases(worker: string, versionId: string) {
    const deployments = await call<{ deployments: { versions: { version_id: string }[] }[] }>(worker, "/deployments");
    const serving = deployments?.deployments[0]?.versions;
    if (serving?.length !== 1) {
      throw new OpsError(`${worker} does not have exactly one deployed version.`);
    }
    return {
      deployed: await databaseOf(worker, serving[0].version_id),
      target: await databaseOf(worker, versionId),
    };
  }

  return { liveState, rollbackDatabases };
}
