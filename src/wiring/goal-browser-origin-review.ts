import {lookup} from 'node:dns/promises';
import {publicNativeAddress,type NativeLookup} from '../adapters/sandbox/goal-native-egress.js';

/** A dynamically added owner site has no reviewed proxy-side address proof. A host DNS result
 * would both reveal the destination and fail to verify what the proxy actually resolves. */
export function assertGoalBrowserOriginRoute(ownerAdded:boolean,getProxy:()=>string){
  if(ownerAdded&&getProxy().trim())throw Error('代理环境下新增站点须先审核浏览器来源；未执行本地域名解析或导航');
}
export async function reviewGoalBrowserOrigin(origin:string,ownerAdded:boolean,getProxy:()=>string,resolve:NativeLookup=host=>lookup(host,{all:true,verbatim:true})){
  if(!ownerAdded)return;
  assertGoalBrowserOriginRoute(ownerAdded,getProxy);
  const addresses=await resolve(new URL(origin).hostname);
  assertGoalBrowserOriginRoute(ownerAdded,getProxy);
  if(!addresses.length||addresses.some(a=>!publicNativeAddress(a.address,a.family)))throw Error('Owner site resolved outside public network');
}
