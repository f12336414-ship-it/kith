/** Host-owned network configuration. Only represent an upstream proxy, never a URL to fetch.
 * SOCKS5 and SOCKS5H both send the target hostname through the proxy; no direct fallback.
 * Error strings must not contain input: proxy credentials are private. */
export function configuredProxyUrl(raw:string):URL{
  try{
    if(typeof raw!=='string'||raw.length>2048||!/^([a-z][a-z0-9+.-]*):\/\//i.test(raw)||
      /[\s\\?#]/u.test(raw))throw Error();
    const url=new URL(raw);
    if(!['http:','https:','socks5:','socks5h:'].includes(url.protocol)||!url.hostname||!(/^[a-z0-9._-]+$/i.test(url.hostname)||/^\[[a-f0-9:.]+\]$/i.test(url.hostname))||
      (url.pathname!==''&&url.pathname!=='/')||url.port==='0')throw Error();
    if(url.protocol.startsWith('socks')&&url.hostname.startsWith('['))throw Error();
    if(Boolean(url.username)!==Boolean(url.password))throw Error();
    for(const field of [url.username,url.password]){
      const value=decodeURIComponent(field);
      if(/[\u0000-\u001f\u007f]/u.test(value)||url.protocol.startsWith('socks')&&new TextEncoder().encode(value).length>255)throw Error();
    }
    return url;
  }catch{throw Error('Invalid proxy URL; use HTTP, HTTPS, SOCKS5 or SOCKS5H with both credentials or neither, without a path, query or fragment; SOCKS IPv6 literals are not supported');}
}

/** Common driver representation: both public SOCKS spellings use a SOCKS5 domain-name request.
 * Never use this structure for diagnostics or pass proxy credentials to a guest. */
export function proxyDriverOptions(raw:string){
  const url=configuredProxyUrl(raw.trim());
  if(url.protocol==='socks5h:')url.protocol='socks5:';
  if(url.protocol==='socks5:'&&!url.port)url.port='1080';
  return {uri:url.href,username:decodeURIComponent(url.username),password:decodeURIComponent(url.password)};
}
