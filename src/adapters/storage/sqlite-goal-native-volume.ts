import type {DatabaseSync} from 'node:sqlite';
import {nativeAuthMountTarget,type GoalNativeAuthVolume} from '../../contracts/goal-acp-sandbox.js';

/** Called inside the resource reservation transaction in either journal. Dirty/late-create
 * tombstones retain exclusive credential ownership until exact physical cleanup.
 */
export function nativeVolumeOccupied(db:DatabaseSync,daemonId:string,volume?:GoalNativeAuthVolume):boolean{
  if(!volume)return false;
  if(!nativeAuthMountTarget(volume))return true;
  for(const table of ['goal_acp_resources','goal_aux_acp_resources']){
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))continue;
    // A pre-native legacy table could not have stored a credential volume.
    if(!db.prepare('PRAGMA table_info('+table+')').all().some(r=>r.name==='auth_volume_json'))continue;
    if(db.prepare(`SELECT 1 FROM ${table} WHERE daemon_id=? AND cleaned=0 AND auth_volume_json IS NOT NULL AND CASE
      WHEN json_valid(auth_volume_json) THEN CASE WHEN json_type(auth_volume_json,'$.name')='text' THEN json_extract(auth_volume_json,'$.name')=? ELSE 1 END ELSE 1 END LIMIT 1`).get(daemonId,volume.name))return true;
  }
  return false;
}
