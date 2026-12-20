import {launchBrowser} from '../../client/tests/e2e/_launch.mjs';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const browser=await launchBrowser();
try {
 const p=await browser.newPage({viewport:{width:390,height:844}});
 await p.goto(new URL('index.html',import.meta.url).href);
 const pages=await p.evaluate(()=>window.prototypePages);
 await p.goto(new URL('review.html',import.meta.url).href);
 assert.equal(await p.locator('nav a').count(),pages.length);
 await p.evaluate(async()=>{await Promise.all(Array.from(document.images,im=>{im.loading='eager';return im.decode()}))});
 const file=fileURLToPath(new URL('mobile.pdf',import.meta.url));
 await p.setContent(`<style>@page{margin:0;size:430px 1050px}body{margin:0;font:15px/1.55 system-ui;color:#163d35}section{height:1048px;padding:12px 20px;box-sizing:border-box;break-after:page;overflow:hidden}section:last-of-type{break-after:auto}strong{font-size:19px}p{margin:6px 0}small{display:block;color:#496b61;margin:2px 0 8px}img{height:816px;display:block;width:390px;object-fit:contain;object-position:center top}</style>`+pages.map(([url,name,path,ux,scope],i)=>`<section><strong>${i+1} / ${pages.length}　${name}</strong><small>${path}</small><img src="screens/m${i+1}.png"><p><b>操作　</b>${ux}</p><p><b>覆盖　</b>${scope}</p></section>`).join(''));
 await p.evaluate(async()=>{await Promise.all(Array.from(document.images,im=>im.decode()))});
 assert.deepEqual(await p.evaluate(()=>Array.from(document.querySelectorAll('section')).filter(el=>el.scrollHeight>el.clientHeight+1).map(el=>el.innerText.slice(0,12))),[]);
 await p.pdf({path:file,preferCSSPageSize:true,printBackground:true});
 const n=(await readFile(file)).toString('latin1').match(/\/Type \/Page\b/g).length;
 assert.equal(n,pages.length);console.log(n,'pages and',2*n,'images checked');
} finally {await browser.close()}
