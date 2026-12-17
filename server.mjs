import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT=path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM=process.env.ANIFAM_UPSTREAM_BASE || 'https://anifam.net/api/v1/app/';
const PORT=Number(process.env.PORT || 8080);
const ALLOW=['home','search','anime','episodes','genres','schedule','season','filters'];
const MEDIA_HOSTS=(process.env.ANIFAM_MEDIA_HOSTS || 'hls.dramahot.top').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
const IMAGE_HOSTS=['anifam.net','cdn.myanimelist.net','cdn.anipixcdn.co'];

function send(res,status,obj,headers={}) {
  res.writeHead(status,{
    'Content-Type':'application/json; charset=utf-8',
    'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Methods':'GET,POST,HEAD,OPTIONS',
    'Access-Control-Allow-Headers':'Content-Type,Accept,Authorization,Range',
    ...headers
  });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve,reject)=>{
    const chunks=[]; let n=0;
    req.on('data',c=>{
      n+=c.length;
      if(n>1024*1024){reject(new Error('Request body too large'));req.destroy();}
      else chunks.push(c);
    });
    req.on('end',()=>resolve(Buffer.concat(chunks)));
    req.on('error',reject);
  });
}
function isAllowedMediaHost(hostname) {
  const host=hostname.toLowerCase();
  return MEDIA_HOSTS.some(allowed=>host===allowed || host.endsWith('.'+allowed));
}
function safeMediaUrl(raw) {
  let target;
  try { target=new URL(raw); } catch { throw new Error('Invalid media URL'); }
  if(target.protocol!=='https:' || target.username || target.password || !isAllowedMediaHost(target.hostname)) {
    throw new Error('Media host is not on the configured allowlist');
  }
  target.hash='';
  return target;
}
function safeReferer(raw) {
  if(!raw) return '';
  try {
    const u=new URL(raw);
    if(u.protocol!=='https:' || u.username || u.password) return '';
    return u.origin+'/';
  } catch { return ''; }
}
function makeProxyPath(target,referer) {
  const p=new URL('/media','http://localhost');
  p.searchParams.set('url',target);
  if(referer) p.searchParams.set('referer',referer);
  return p.pathname+p.search;
}
function rewritePlaylist(body,baseUrl,referer) {
  const rewrite=raw=>{
    try {
      const target=new URL(raw,baseUrl);
      if(!isAllowedMediaHost(target.hostname) || target.protocol!=='https:') return raw;
      return makeProxyPath(target.href,referer);
    } catch { return raw; }
  };
  return body.split(/\r?\n/).map(line=>{
    if(!line) return line;
    if(line.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g,(_m,uri)=>'URI="'+rewrite(uri)+'"');
    }
    return rewrite(line.trim());
  }).join('\n');
}

async function proxyImage(req,res,u) {
  if(req.method!=='GET' && req.method!=='HEAD') { res.writeHead(405,{'Allow':'GET, HEAD'}); return res.end(); }
  let target; try { target=new URL(u.searchParams.get('url')||''); } catch { res.writeHead(400); return res.end('Invalid image URL'); }
  const allowed=host=>IMAGE_HOSTS.some(x=>host===x||host.endsWith('.'+x));
  if(target.protocol!=='https:' || target.username || target.password || !allowed(target.hostname.toLowerCase())) { res.writeHead(400); return res.end('Image host not allowed'); }
  try {
    const upstream=await fetch(target.href,{method:req.method,headers:{'User-Agent':'Mozilla/5.0 AniFamImageProxy/1.0','Accept':'image/avif,image/webp,image/*,*/*;q=0.8'},redirect:'follow',signal:AbortSignal.timeout(20000)});
    const finalUrl=new URL(upstream.url||target.href);
    if(!allowed(finalUrl.hostname.toLowerCase()) || !upstream.ok) { res.writeHead(upstream.status||502); return res.end(); }
    const type=upstream.headers.get('content-type')||'';
    if(!type.toLowerCase().startsWith('image/')) { res.writeHead(415); return res.end('Upstream did not return an image'); }
    const headers={'Content-Type':type,'Cache-Control':'public, max-age=86400, stale-while-revalidate=604800','Access-Control-Allow-Origin':'*'};
    const len=upstream.headers.get('content-length'); if(len) headers['Content-Length']=len;
    res.writeHead(upstream.status,headers);
    if(req.method==='HEAD'||!upstream.body) return res.end();
    await pipeline(Readable.fromWeb(upstream.body),res);
  } catch(e) { if(!res.headersSent){res.writeHead(502);res.end('Image upstream error: '+String(e.message||e));}else res.destroy(e); }
}

async function proxyMedia(req,res,u) {
  if(req.method!=='GET' && req.method!=='HEAD') {
    res.writeHead(405,{'Allow':'GET, HEAD','Access-Control-Allow-Origin':'*'}); return res.end('Method not allowed');
  }
  let target;
  try { target=safeMediaUrl(u.searchParams.get('url') || ''); }
  catch(e) { res.writeHead(400,{'Access-Control-Allow-Origin':'*'}); return res.end(e.message); }
  const referer=safeReferer(u.searchParams.get('referer') || '');
  const headers={
    'User-Agent':req.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
    'Accept':req.headers.accept || '*/*'
  };
  if(referer) headers['Referer']=referer;
  if(req.headers.range) headers['Range']=req.headers.range;
  if(req.headers['if-none-match']) headers['If-None-Match']=req.headers['if-none-match'];
  if(req.headers['if-modified-since']) headers['If-Modified-Since']=req.headers['if-modified-since'];

  try {
    const upstream=await fetch(target.href,{method:req.method,headers,redirect:'follow',signal:AbortSignal.timeout(45000)});
    const finalUrl=new URL(upstream.url || target.href);
    if(!isAllowedMediaHost(finalUrl.hostname)) {
      res.writeHead(502,{'Access-Control-Allow-Origin':'*'}); return res.end('Media redirect host is not allowed');
    }
    const contentType=upstream.headers.get('content-type') || '';
    const isPlaylist=/\.m3u8$/i.test(target.pathname) || /mpegurl/i.test(contentType);
    const common={
      'Access-Control-Allow-Origin':'*',
      'Access-Control-Expose-Headers':'Content-Length,Content-Range,Accept-Ranges',
      'Cache-Control':isPlaylist ? 'no-store' : 'public, max-age=3600, stale-while-revalidate=86400'
    };
    if(isPlaylist && upstream.ok && req.method!=='HEAD') {
      const body=await upstream.text();
      const rewritten=rewritePlaylist(body,finalUrl.href,referer);
      res.writeHead(upstream.status,{
        ...common,
        'Content-Type':'application/vnd.apple.mpegurl; charset=utf-8'
      });
      return res.end(rewritten);
    }

    const passthrough={...common};
    for(const h of ['content-type','content-length','content-range','accept-ranges','etag','last-modified']) {
      const value=upstream.headers.get(h);
      if(value) passthrough[h.replace(/(^|-)([a-z])/g,(_m,a,b)=>a+b.toUpperCase())]=value;
    }
    res.writeHead(upstream.status,passthrough);
    if(req.method==='HEAD' || !upstream.body) return res.end();
    await pipeline(Readable.fromWeb(upstream.body),res);
  } catch(e) {
    if(res.headersSent) return res.destroy(e);
    res.writeHead(502,{'Content-Type':'text/plain; charset=utf-8','Access-Control-Allow-Origin':'*'});
    res.end('Media upstream error: '+String(e.message || e));
  }
}

const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://localhost');
  if(req.method==='OPTIONS') {
    res.writeHead(204,{
      'Access-Control-Allow-Origin':'*',
      'Access-Control-Allow-Methods':'GET,POST,HEAD,OPTIONS',
      'Access-Control-Allow-Headers':'Content-Type,Accept,Authorization,Range',
      'Access-Control-Max-Age':'86400'
    });
    return res.end();
  }
  if(u.pathname==='/media') return proxyMedia(req,res,u);
  if(u.pathname==='/image') return proxyImage(req,res,u);

  if(u.pathname==='/api/v1/health') {
    return send(res,200,{
      ok:true,service:'AniFam API Bridge',upstream:UPSTREAM,
      features:['home','search','anime details','episodes','playback','HLS manifest proxy','HLS segment proxy'],
      mediaProxy:{enabled:true,allowedHosts:MEDIA_HOSTS}
    });
  }
  let apiPath=null;
  if(u.pathname.startsWith('/api/v1/')) apiPath=u.pathname.slice('/api/v1/'.length)+u.search;
  else if(u.pathname.startsWith('/api/')) apiPath=u.pathname.slice('/api/'.length)+u.search;
  if(apiPath!==null) {
    const clean=apiPath.split('?')[0];
    if(clean.split('/').some(x=>x==='..') || !ALLOW.includes(clean.split('/')[0])) {
      return send(res,404,{error:'API route not supported',allowed:ALLOW});
    }
    if(req.method!=='GET' && req.method!=='POST') return send(res,405,{error:'Method not allowed'});
    try {
      const body=['GET','HEAD'].includes(req.method)?undefined:await readBody(req);
      const isAllEpisodes=clean.endsWith('/episodes/all');
      const upstreamPath=isAllEpisodes?clean.slice(0,-4)+u.search:apiPath;
      const upstream=await fetch(UPSTREAM+upstreamPath,{
        method:req.method,
        headers:{
          'Accept':'application/json',
          'Content-Type':req.headers['content-type']||'application/json',
          'User-Agent':'AniFam-Web-Integration/1.0'
        },
        body,
        signal:AbortSignal.timeout(25000)
      });
      const raw=await upstream.text();
      let data; try { data=JSON.parse(raw); } catch { data=raw; }
      if(isAllEpisodes && upstream.ok) {
        const items=Array.isArray(data?.data)?data.data:(Array.isArray(data)?data:[]);
        return send(res,upstream.status,{
          ...((data&&typeof data==='object'&&!Array.isArray(data))?data:{}),
          data:items,total:items.length,all:true,source:'upstream',
          note:'Returns every episode record supplied by upstream; no local page-size cap.'
        });
      }
      return send(res,upstream.status,data,{'Cache-Control':'no-store'});
    } catch(e) {
      return send(res,502,{error:'Upstream API request failed',detail:String(e),upstream:UPSTREAM,requested:apiPath});
    }
  }

  const relative=decodeURIComponent(u.pathname==='/'?'index.html':u.pathname.slice(1));
  const file=path.resolve(ROOT,relative);
  if(file!==ROOT && !file.startsWith(ROOT+path.sep)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(file,(e,b)=>{
    if(e){res.writeHead(404);return res.end('Not found');}
    res.writeHead(200,{'Content-Type':file.endsWith('.html')?'text/html; charset=utf-8':'application/octet-stream'});
    res.end(b);
  });
});
server.listen(PORT,'0.0.0.0',()=>console.log('AniFam API Bridge listening on '+PORT+'; HLS proxy enabled for '+MEDIA_HOSTS.join(', ')));