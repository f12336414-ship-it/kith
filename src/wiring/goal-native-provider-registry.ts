import type {AcpPreset,ModelConnection} from '../contracts/model-types.js';
import type {GoalNativeLaunchProfile,GoalNativeAdapterState,GoalNativeAdapterStatus,GoalNativeConnectionStatus} from '../contracts/goal-native-provider.js';
import {nativeLaunchProfile,type GoalNativeLaunchDescriptor} from './goal-native-config.js';

type AcpConnection=Extract<ModelConnection,{kind:'acp'}>;
type NativeDescriptor={preset:AcpPreset;label:string}&(
  {qualification:'candidate';protocolPreflight?:GoalNativeAdapterStatus['protocolPreflight']}|
  {qualification:'reviewed';imageEnv:string;launch:GoalNativeLaunchDescriptor}
);
const AGY_ADAPTER_REVISION='7a4c9f8e1b2d6a305c8f1e4a9b7d2c60e5a1f8b3d4c7e9a2b6f0d1c3e5a7b9d2';
/** Only code-reviewed descriptors can emit a launch profile. An environment variable cannot qualify a candidate. */
const descriptors:readonly NativeDescriptor[]=[
  {preset:'codex',label:'Codex',qualification:'reviewed',imageEnv:'KITH_GOAL_NATIVE_CODEX_IMAGE_ID',
    launch:{kind:'native-codex'}},
  {
    preset:'agy',label:'AGY',qualification:'reviewed',imageEnv:'KITH_GOAL_NATIVE_AGY_IMAGE_ID',
    launch:{
      kind:'native-acp',
      policy:{
        providerId:'agy',
        adapterRevision:AGY_ADAPTER_REVISION,
        requiredMode:'default',
        gatewayEncodings:['mcp_double_underscore'],
      },
      hosts:[
        'oauth2.googleapis.com',
        'www.googleapis.com',
        'daily-cloudcode-pa.googleapis.com',
        'aicode.googleapis.com',
        'businessaicode.googleapis.com',
        'cloudcode-pa.googleapis.com',
      ],
    },
  },
];
function result(adapter:GoalNativeAdapterState,detail:string):GoalNativeAdapterStatus{return {adapter,detail};}

/** One trusted resolver for routing, capacity, settings and backend profile registration.
 * Configured means eligible for existing runtime proof checks, not that login/isolation has passed.
 */
export class GoalNativeProviderRegistry {
  private readonly images=new Map<AcpPreset,string>();
  constructor(env:Readonly<Record<string,string|undefined>>){
    for(const d of descriptors){
      if(d.qualification!=='reviewed')continue;
      const image=env[d.imageEnv]?.replace(/^sha256:/,'');
      if(image&&!/^[a-f0-9]{64}$/.test(image))throw Error('Invalid reviewed native '+d.label+' image identity');
      if(image)this.images.set(d.preset,image);
    }
  }
  imageId(preset:AcpPreset):string|undefined{
    return this.images.get(preset);
  }
  adapter(preset:string):GoalNativeAdapterStatus{
    const d=descriptors.find(d=>d.preset===preset);
    if(!d)return result('unsupported','该原生 ACP 尚无已审核隔离适配器；历史连接保留。');
    if(d.qualification==='candidate')return {...result('qualification_required',d.label+' 隔离适配器待资格验证；重新绑定不会解决此问题。'),...(d.protocolPreflight?{protocolPreflight:{...d.protocolPreflight}}:{})};
    if(!this.images.has(d.preset))return result('image_required',d.label+' 隔离镜像尚未配置；历史连接保留。');
    return result('configured','已配置原生 '+d.label+' 隔离适配器；执行时核实隔离和登录。');
  }
  private inspect(c:AcpConnection,proxyUrl?:string):{status:GoalNativeAdapterStatus;profile:GoalNativeLaunchProfile|null}{
    const status=this.adapter(c.acp.preset);
    if(status.adapter!=='configured')return {status,profile:null};
    const d=descriptors.find(d=>d.preset===c.acp.preset),image=this.images.get(c.acp.preset);
    if(!d||d.qualification!=='reviewed'||!image)return {status:result('unsupported','已审核原生隔离适配器不可用。'),profile:null};
    try{return {status,profile:nativeLaunchProfile(d.launch,image,c.id,c.acp.profileId,proxyUrl)};}
    catch{return {status:result('invalid_binding','原生连接身份配置不符合隔离要求；原记录保留。'),profile:null};}
  }
  /** Credentials, arbitrary commands and user/model-supplied launch policy are deliberately absent. */
  profile(c:ModelConnection,proxyUrl?:string):GoalNativeLaunchProfile|null{
    return c.kind==='acp'?this.inspect(c,proxyUrl).profile:null;
  }
  connectionStatus(c:AcpConnection,proxyUrl?:string):GoalNativeConnectionStatus{
    const status=this.inspect(c,proxyUrl).status;
    return {...status,binding:'retained',login:'unknown',model:c.models.length?'history_only':'not_checked'};
  }
  profiles(connections:readonly ModelConnection[],proxyUrl?:string):GoalNativeLaunchProfile[]{
    return connections.flatMap(c=>{const profile=this.profile(c,proxyUrl);return profile?[profile]:[];});
  }
}
