/** No protocol observation is an isolation or account-readiness attestation. */
export type AgyQualificationEvent=
  |{kind:'protocol';state:'initialize_passed_auth_required'}
  |{kind:'authorization_url';url:string}
  |{kind:'login_status';state:'local_auth_present'}
  |{kind:'blocked';reason:'protocol_unverified'|'login_interaction_unverified'|'login_status_unverified'|'worker_disabled'|'qualification_failed'};
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
export function agyInitializePassed(x:unknown):boolean{
  if(!object(x)||x.jsonrpc!=='2.0'||x.id!==1||x.error!==undefined||!object(x.result))return false;
  const r=x.result,caps=r.agentCapabilities,info=r.agentInfo,auth=r.authMethods;
  return r.protocolVersion===1&&object(info)&&info.name==='Antigravity ACP Server'&&info.version==='1.6.2'&&
    object(caps)&&object(caps.mcpCapabilities)&&caps.mcpCapabilities.http===true&&Array.isArray(auth)&&auth.some(v=>object(v)&&v.id==='oauth-personal');
}
export function agyAuthenticationRequired(x:unknown):boolean{
  return object(x)&&x.jsonrpc==='2.0'&&x.id===2&&x.result===undefined&&object(x.error)&&x.error.code===-32000;
}
/** Extract only the documented Google OAuth HTTPS route; raw CLI output is never forwarded. */
export function agyAuthorizationUrl(text:string):string|null{
  const clean=text.replace(/\x1b\[[\d;?]*[A-Za-z]/g,'');
  const urls=clean.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>\x00-\x1f]+/g)??[];
  for(const raw of urls){
    if(raw.length>8192)continue;
    try{
      const url=new URL(raw);
      if(url.protocol==='https:'&&url.hostname==='accounts.google.com'&&!url.port&&!url.username&&!url.password&&!url.hash&&
        ['/o/oauth2/auth','/o/oauth2/v2/auth'].includes(url.pathname)){
        const client=url.searchParams.getAll('client_id'),redirect=url.searchParams.getAll('redirect_uri');
        if(client.length===1&&redirect.length===1&&[client[0],redirect[0]].every(v=>v.length>0&&v.length<2048&&!/[\x00-\x20\x7f]/.test(v)))return url.href;
      }
    }catch{}
  }
  return null;
}
/** Exactly one paste of a bounded authorization code, not a shell command or an OAuth callback exchange. */
export function agyAuthorizationCode(value:unknown):string|null{
  return typeof value==='string'&&/^[A-Za-z0-9._~+/=-]{1,4096}$/.test(value)?value:null;
}
export function parseAgyQualificationEvent(raw:string):AgyQualificationEvent|null{
  if(raw.length>10000)return null;
  try{
    const v=JSON.parse(raw);
    if(!object(v))return null;
    if(v.kind==='protocol'&&v.state==='initialize_passed_auth_required'&&Object.keys(v).length===2)return {kind:v.kind,state:v.state};
    if(v.kind==='login_status'&&v.state==='local_auth_present'&&Object.keys(v).length===2)return {kind:v.kind,state:v.state};
    if(v.kind==='authorization_url'&&typeof v.url==='string'&&agyAuthorizationUrl(v.url)===v.url&&Object.keys(v).length===2)return {kind:v.kind,url:v.url};
    if(v.kind==='blocked'&&Object.keys(v).length===2&&['protocol_unverified','login_interaction_unverified','login_status_unverified','worker_disabled','qualification_failed'].includes(String(v.reason)))return v as AgyQualificationEvent;
  }catch{}
  return null;
}
