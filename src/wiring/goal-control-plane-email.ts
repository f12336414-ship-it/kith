import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {HttpError,type WebRouteModule} from '../adapters/channels/web-http.js';
import type {SettingsPort,SecretsPort} from '../contracts/ports.js';
import type {EmailAccountConfig,EmailAccountsPort,EmailPort} from '../contracts/email-types.js';
import {redactSecrets} from '../kernel/dlp.js';
const stamp=(value:string|undefined)=>createHash('sha256').update(value??'').digest('hex');

/** Account-ID verification never borrows a saved credential for a draft host or proxy. */
export function createGoalEmailTestRoute(settings:SettingsPort,secrets:SecretsPort,bindings:EmailAccountsPort,email:EmailPort,identityMatches:(a:EmailAccountConfig)=>boolean=()=>true):WebRouteModule{
  return {name:'goal-email-test',async handle(ctx){
    if(ctx.method!=='POST'||ctx.url.pathname!=='/api/emails/test')return false;
    if(!ctx.ownerSessionKey)throw new HttpError(403,'邮箱测试仅允许已配对的用户浏览器');
    const body=await ctx.readJson(32768),id=typeof body.accountId==='string'&&body.accountId.trim()?body.accountId.trim():undefined;
    const hasDraft=Object.hasOwn(body,'account')&&body.account!==undefined,hasPassword=typeof body.password==='string'&&body.password.trim().length>0;
    const old=id?settings.get().emails?.find(a=>a.id===id):undefined,proxy=settings.get().network.proxyUrl;
    let result,usedPassword:string|undefined;
    if(hasDraft||hasPassword){
      if(!hasDraft||!hasPassword||!body.account||typeof body.account!=='object'||Array.isArray(body.account))throw new HttpError(400,'测试新配置必须填写本次使用的新密码或授权码');
      usedPassword=String(body.password);
      // No accountId is forwarded: a draft can never retrieve a stored credential or mutate its saved verification.
      result=await email.testAccount({account:body.account as Partial<EmailAccountConfig>,password:usedPassword});
    }else{
      if(!id||!old)throw new HttpError(400,'请选择一个已保存的邮箱进行验证');
      if(!identityMatches(old))throw new HttpError(409,'邮箱身份与既有绑定不匹配或已退休，禁止使用旧凭据验证');
      usedPassword=secrets.get(old.secretKey);
      const credential=stamp(usedPassword);
      result=await email.testAccount({accountId:id});
      if(result.ok){
        const fresh=settings.get(),current=fresh.emails?.find(a=>a.id===id);
        if(!current||!identityMatches(current)||!isDeepStrictEqual(current,old)||stamp(secrets.get(current.secretKey))!==credential||
          (current.useProxy&&fresh.network.proxyUrl!==proxy))throw new HttpError(409,'测试期间账号或网络设置已更新，请重新验证');
        bindings.markVerified(id,current.secretKey);
      }
    }
    const clean=(text:string|undefined)=>text===undefined?undefined:redactSecrets(usedPassword?text.split(usedPassword).join('[已隐藏]'):text);
    ctx.sendJson(200,{result:{...result,detail:clean(result.detail),actionHint:clean(result.actionHint)},accounts:bindings.views()});
    return true;
  }};
}
