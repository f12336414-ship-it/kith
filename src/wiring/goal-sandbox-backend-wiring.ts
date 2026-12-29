import type {GoalSandboxBackend} from '../contracts/goal-sandbox-backend.js';
import type {GoalAttempt} from '../contracts/goal-runtime-types.js';
import {SqliteGoalAcpResources} from '../adapters/storage/sqlite-goal-acp-resources.js';
import {SqliteGoalAuxAcpResources} from '../adapters/storage/sqlite-goal-aux-acp-resources.js';
import {SqliteGoalSandboxRoutes} from '../adapters/storage/sqlite-goal-sandbox-routes.js';
import {GoalDockerSandboxBackend,type DockerSandboxProfile} from '../adapters/sandbox/goal-docker-sandbox-backend.js';
import {GoalSandboxBackends} from '../runtime/goal-sandbox-backends.js';
export {dockerSandboxProfileRef,type DockerSandboxProfile} from '../adapters/sandbox/goal-docker-sandbox-backend.js';
interface Options{
  db:ConstructorParameters<typeof SqliteGoalAcpResources>[0];scopeActive(a:GoalAttempt,now:number):boolean;now:()=>number;
  dockerProfiles?:()=>readonly DockerSandboxProfile[];additionalBackends?:readonly GoalSandboxBackend[];
}
/** Always register recovery for legacy Docker resources, even if no Docker launch profile is configured. */
export function createGoalSandboxBackends(d:Options){
  const docker=new GoalDockerSandboxBackend({profiles:d.dockerProfiles??(()=>[]),worker:new SqliteGoalAcpResources(d.db,d.scopeActive),auxiliary:new SqliteGoalAuxAcpResources(d.db),now:d.now});
  return new GoalSandboxBackends([docker,...d.additionalBackends??[]],new SqliteGoalSandboxRoutes(d.db));
}
