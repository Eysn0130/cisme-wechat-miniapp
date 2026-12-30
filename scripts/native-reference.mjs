// Independent design boards. Inputs are reviewed scenarios, original product art
// and shared primitives. Never use WXML or a simulator frame as a reference.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), "..");
const appRoot = resolve(root, "apps/miniprogram");
const directory = resolve(root, "docs/design/native-reference");
const json = file => JSON.parse(readFileSync(file, "utf8"));
const digest = data => createHash("sha256").update(data).digest("hex");
const app = json(resolve(appRoot, "app.json"));
const routes = [...app.pages, ...app.subPackages.flatMap(p => p.pages.map(name => p.root + "/" + name))];
const tokens = {};
for (const file of ["app.wxss", "styles/list-tokens.wxss"]) {
  const style = readFileSync(resolve(appRoot, file), "utf8").match(/page\s*\{([^}]+)\}/)[1];
  for (const [, name, value] of style.matchAll(/--cisme-([\w-]+):\s*([^;]+);/g)) tokens[name] = value.trim();
}
const stateKeys = ["loading","empty","error","unauthorized","long-copy","keyboard","modal","scroll-bottom","back-restore"];
const signature = value => digest(JSON.stringify(value));
const esc = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function loadBoards() {
  const pages = [];
  const prd = readFileSync(resolve(root, "docs/product/CISME-产品需求文档-PRD-V2.1-R4.md"), "utf8");
  for (const group of ["commerce", "community", "member", "legacy"]) {
    const scenes = json(resolve(directory, group + ".states.json"));
    const entries = json(resolve(directory, group + ".json"));
    if (Object.keys(scenes).some(id => !entries.some(row => String(row.id) === id))) throw Error("Unbound scenario");
    for (const page of entries) {
      const { states, ...layout } = page;
      const route = routes[page.id];
      if (!route || !page.prd?.length || !page.prd.every(name => prd.includes(name)) || !page.goal || !page.role
        || Object.keys(states).length !== stateKeys.length || stateKeys.some(key => !states[key]?.trim())
        || pages.some(item => item.route === route))
        throw Error("Invalid route contract " + page.id);
      const variants = { default: layout };
      for (const [state, patch] of Object.entries(scenes[page.id])) {
        if (!Object.hasOwn(states, state)) throw Error("Unknown state " + state);
        if (["id","role","prd","goal"].some(k => Object.hasOwn(patch,k))) throw Error("Scenario cannot change page identity");
        const blocks = (patch.blocks || [["base"]]).flatMap(row => row[0] === "base" ? layout.blocks : [row]);
        variants[state] = { ...layout, ...patch, blocks };
      }
      pages.push({ route, id: page.id, group, states, variants });
    }
  }
  if (pages.length !== routes.length) throw Error("Design route omitted");
  return pages.sort((a, b) => a.id - b.id);
}

const images = new Map();
function asset(path) {
  if (!images.has(path)) {
    const file = resolve(appRoot, path);
    if (!/^(assets|pages\/[\w-]+\/assets)\/[\w./-]+\.(png|jpg|jpeg|svg)$/.test(path)
      || path.split("/").includes("..") || !file.startsWith(appRoot + sep) || realpathSync(file) !== file) throw Error("Asset outside application");
    const bytes = readFileSync(file);
    const mime = path.endsWith(".svg") ? "svg+xml" : path.endsWith(".png") ? "png" : "jpeg";
    images.set(path, { hash: digest(bytes), src: "data:image/" + mime + ";base64," + bytes.toString("base64") });
  }
  return images.get(path);
}
const lengthOf = (t, size) => [...String(t)].reduce((a, c) =>
  a + size * (/[\u0000-\u007f]/.test(c) ? /[il .,:]/.test(c) ? .35 : /[MW]/.test(c) ? .96 : .67 : 1.02), 0);
function wrap(text, width, size) {
  const rows = [];
  for (const para of String(text).split("\n")) {
    let row = "";
    for (const ch of para) {
      if (row && lengthOf(row + ch, size) > width) { rows.push(row); row = ""; }
      row += ch;
    }
    rows.push(row);
  }
  return rows;
}

const tabs = { 1: "护理", 2: "商城", 0: "社区", 4: "我的" };
const iconNames = ["drop-muted", "storefront-plum", "users-muted", "user-muted"];

export function drawBoard(layout, width = 393, height = 852, bottom = false, transitionMs = 0) {
  const { id, title, blocks, sheet, footer, selected = 0 } = layout;
  const copy = [], files = {}, layers = [], abbreviated = [];
  const C = tokens;
  const units = name => {
    const s = C[name];
    if (!s) throw Error("Missing design token " + name);
    return Number.parseFloat(s) * (s.endsWith("rem") ? 16 : s.endsWith("rpx") ? width / 750 : 1);
  };
  const pad = units("page-gutter"), radius = units("radius-card"), inside = units("space-3");
  const line = C.line, plum = C.plum, ink = C.ink, muted = C.muted;
  const small = units("text-small"), body = units("text-body"), action = units("text-action");
  const hit = units("hit-target"), rowHeight = units("list-row-min");
  const left = pad, content = width - pad * 2;
  const x = left + inside, space = content - 2 * inside;
  const bar = width===375 ? 95 : width===393 ? 98 : 103;
  const retired = [8,9,10].includes(id);
  const home = Object.hasOwn(tabs, id);
  let y = 0, serial = 0;
  const put = s => layers.push(s);
  const box = (a,b,w,h,fill,r=0,stroke="none") => put(`<rect x="${a}" y="${b}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}"/>`);
  const rule = (a,b,w) => box(a,b,w,.7,line);
  function text(value, a, b, size=body, color=ink, weight=400, anchor="start", max=Infinity) {
    if (!value) return;
    let t = String(value);
    if (lengthOf(t, size) > max) {
      const letters = [...t];
      abbreviated.push(t);
      while (letters.length && lengthOf(letters.join("")+"…", size) > max) letters.pop();
      t = letters.join("")+"…";
    }
    copy.push(t);
    put(`<text x="${a}" y="${b}" text-anchor="${anchor}" font-size="${size}" font-weight="${weight}" fill="${color}">${esc(t)}</text>`);
  }
  function picture(path,a,b,w,h,r=0,fit="slice") {
    const media = asset(path);
    files[path] = media.hash;
    const key = "mask"+serial++;
    put(`<clipPath id="${key}"><rect x="${a}" y="${b}" width="${w}" height="${h}" rx="${r}"/></clipPath><image x="${a}" y="${b}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid ${fit}" clip-path="url(#${key})" xlink:href="${media.src}"/>`);
  }
  const icon = (name,a,b,w=18) => picture("assets/icons/"+name+".svg",a,b,w,w,0,"meet");
  function avatar(a,b,w) {
    box(a,b,w,w,C.lilac,w/2);
    icon("user-circle-plum",a+3,b+3,w-6);
  }
  function cta(label,a,b,w,disabled=false) {
    box(a,b,w,50,disabled ? C.lilac : "url(#action)",25);
    text(label,a+w/2,b+31,action,disabled ? muted : C["on-plum"],600,"middle",w-20);
  }
  function nav() {
    box(0,0,width,bar,C.page);
    text("9:41",30,29,14,ink,600);
    box(width-49,19,23,11,"none",3,muted);
    box(width-47,21,18,7,ink,1.5);
    for (let i=0;i<4;i++) box(width-77+i*4,27-i*2,3,3+i*2,ink,1);
    if (!home && !retired) {
      box(12,bar-45,40,40,C.card,20);
      icon("arrow-left-ink",22,bar-35,20);
    }
    const headline=id===35 ? (width<390 ? 19 : 21) : 17;
    text(title,width/2,bar-16,headline,ink,id===35?400:600,"middle",width-209);
    box(width-95,bar-41,87,32,C.card,16,line);
    for (let i=0;i<3;i++) box(width-83+6*i,bar-27,4,4,ink,2);
    if (!retired) rule(0,bar,width);
    box(width-38,bar-33,16,16,"none",8,ink);box(width-33,bar-28,6,6,ink,3);
    y = bar+8;
    if (layout.tabs?.length) {
      const names = layout.tabs;
      const focus = Math.max(0, Math.min(names.length-1, selected));
      const cell=Math.max(content/names.length,hit,...names.map(t=>lengthOf(t,body)+16));
      let offset = pad - Math.max(0,(focus+1)*cell-content);
      for(let i=0;i<names.length;i++){
        const mid=offset+cell/2;
        text(names[i],mid,y+23,body,i===focus?plum:muted,i===focus?600:400,"middle");
        if(i===focus) box(mid-11,y+32,22,2.5,plum,2);
        offset+=cell;
      }
      y+=hit+4;
    }
  }
  function block(row) {
    const [kind,a,b,c,d,e,f,buyer,number]=row;
    switch (kind) {
    case "empty": {
      const mid = width / 2;
      if (id===35) {
        const top = bar+12+height*.17;
        box(mid-34,top,68,68,C.lilac,34);
        icon(c,mid-16,top+18,32);
        text(a,mid,top+100,action,ink,500,"middle",space);
        if (b) cta(b,mid-103,top+134,206);
        y=top+196;
        break;
      }
      y += 40;
      icon(c || "note-pencil-plum",mid-21,y,42);
      y += 66;
      for (const t of wrap(a,space,body)) {text(t,mid,y,body,muted,400,"middle");y+=22;}
      if (b) {text(b,mid,y+19,body,plum,600,"middle",space);y+=hit;}
      y+=12;
      break;
    }
    case "section":
      text(a,left,y+27,action,ink,600,"start",content-(b?lengthOf(b,small)+18:0));
      text(b,width-left,y+27,small,plum,500,"end",content*.46);
      y+=hit;break;
    case "image":
      picture(a,left,y,content,Number(b),radius);y+=Number(b)+10;break;
    case "heading":
    case "text":
    case "note": {
      const size=kind==="heading"?19:kind==="note"?small:body;
      const lines=wrap(a,content-4,size);
      y+=4;
      for (const t of lines) {text(t,left+2,y+size,size,kind==="note"?muted:ink,kind==="heading"?600:400);y+=size*1.54;}
      y+=8;break;
    }
    case "action":
      cta(a,left,y+6,content,id===3 && a==="微信登录");y+=68;break;
    case "metric":
      box(left,y,content,c?156:105,C.card,radius);
      text(a,x,y+29,body,ink,600);
      text(b,x,y+78,30,plum,600,"start",space);
      if (c) {
        rule(x,y+95,space);
        [c,d].forEach((value,i)=>{
          const split = /^(.*) (¥[\d,.]+|[\d,.]+(?: 天)?)$/.exec(value);
          const at=x+i*space/2;
          if (split) {
            text(split[1],at,y+115,small,muted);
            text(split[2],at,y+139,action,ink,600);
          } else text(value,at,y+128,body,ink,500,"start",space/2-4);
        });
      }
      y+=c?168:117;break;
    case "member":
      avatar(x,y+9,38);
      text(a,x+48,y+(b?24:34),body,ink,600,"start",space-56-(c?lengthOf(c,small):0));
      text(b,x+48,y+43,small,muted,400,"start",space-56);
      text(c,x+space,y+25,small,plum,500,"end",space*.43);y+=rowHeight;break;
    case "field":
    case "row": {
      if (kind==="field" && b==="未勾选") {
        box(x,y+14,18,18,C.card,4,muted);text(a,x+30,y+29,body,ink,500);
        y+=hit;break;
      }
      if (kind==="field" && d==="focus") {
        text(a,x,y+21,small,muted);
        const lines=wrap(b,space-24,body);
        box(x,y+30,space,lines.length*22+22,C.card,units("radius-control"),plum);
        y+=41;
        for(const t of lines){text(t,x+12,y+16,body,ink);y+=22;}
        y+=22;break;
      }
      const combined=lengthOf(a,body)+lengthOf(b,body)+18;
      const over=combined>space || String(a).includes("\n") || String(b).includes("\n");
      if(over) {
        y+=10;
        for (const t of wrap(a,space,body)) {text(t,x,y+body,body,ink,500);y+=22;}
        if (b) for (const t of wrap(b,space,body)) {text(t,x,y+body,body,kind==="field"?ink:plum);y+=22;}
        y+=8;
      } else {
        text(a,x,y+(c?22:30),body,ink,500);
        if (b) text(b,x+space,y+(c?22:30),body,kind==="field"?muted:plum,400,"end");
        else if(kind==="row") icon("caret-right-muted",x+space-14,y+16,14);
        y+=c?29:49;
      }
      if(c) {for(const t of wrap(c,space,small)){text(t,x,y+13,small,muted);y+=18;}y+=10;}
      break;
    }
    case "order": {
      const start=f?x+71:x;
      const room=x+space-start;
      const head=wrap(a,room,body);
      const sub=wrap(e,room,small);
      const bump=20*(head.length-1)+18*(sub.length-1)+(buyer?28:0);
      box(left,y,content,148+bump,C.card,radius);
      text(b,x,y+24,small,muted,400,"start",space*.67);
      text(c,x+space,y+24,small,plum,600,"end",space*.32);
      if(f)picture(f,x,y+37,59,59,units("radius-control"),"meet");
      head.forEach((t,i)=>text(t,start,y+57+i*20,body,ink,600));
      let p=y+57+(head.length-1)*20;
      if (buyer){
        avatar(start,p+7,21);
        text(buyer,start+28,p+22,small,ink,500,"start",room-34-lengthOf(number,small));
        text(number,x+space,p+22,small,muted,400,"end");
        p+=28;
      }
      sub.forEach((t,i)=>text(t,start,p+24+i*18,small,muted));
      y+=bump;
      rule(x,y+104,space);
      text(d,x+space,y+132,action,plum,600,"end",space);y+=160;break;
    }
    case "product": {
      const start=d?x+66:x;
      if(d)picture(d,x,y+12,54,54,units("radius-control"),"meet");
      const room=x+space-start;
      text(a,start,y+29,body,ink,600,"start",room);
      const wide=lengthOf(b,small)+lengthOf(c,body)>room-10;
      text(b,start,y+52,small,muted,400,"start",wide?room:room-lengthOf(c,body)-8);
      text(c,x+space,y+(wide?75:53),body,plum,600,"end",room);y+=wide?88:80;break;
    }
    case "search":
      box(left,y,content,hit,C.card,units("radius-control"));icon("magnifying-glass-ink",x,y+13,18);
      text(a,x+28,y+28,body,muted,400,"start",space-32);y+=hit+8;break;
    case "chips": {
      let pos=left;
      for (const item of row.slice(1)) {
        const w=lengthOf(item,body)+16;
        if (pos>left && pos+w>width-left) {y+=hit;pos=left;}
        text(item,pos+6,y+27,body,plum,500,"start",content-10);pos+=w+10;
      }
      y+=hit;break;
    }
    case "cells":
    case "columns": {
      const labels=row.slice(1), n=labels.length, isHead=kind==="columns";
      const identity=String(a).includes("\n");
      const cellH=isHead?39:identity?78:53;
      const sizes=n===4?[.39,.214,.198,.198]:[.205,.48,.315];
      let start=x;
      labels.forEach((label,i)=>{
        const w=space*sizes[i], at=start+(i?w:0), align=i?"end":"start";
        const values=String(label).split("\n");
        if (!i && identity) avatar(at,y+11,30);
        values.forEach((value,j)=>{
          const inset=!i&&identity&&j<2?36:0;
          const baseSize=j===2?11:j||isHead?small:body;
          const size=identity && !i && !j ? baseSize : Math.max(11, Math.min(baseSize,(w-inset-3)/Math.max(1,lengthOf(value,1))));
          text(value,at+inset,y+(identity&&!i?21+j*19:cellH/2+5),size,j||isHead?muted:ink,j||isHead?400:500,align,w-inset-2);
        });
        start+=w;
      });
      y+=cellH;break;
    }
    case "chat": {
      const mine=b==="右", max=space*.73;
      const lines=wrap(a,max-28,body);
      const w=Math.min(max,Math.max(52,28+Math.max(...lines.map(t=>lengthOf(t,body)))));
      const pos=mine?width-left-w-42:left+42;
      avatar(mine?width-left-33:left,y,33);
      box(pos,y,w,lines.length*22+20,mine?plum:C.card,12);
      lines.forEach((t,i)=>text(t,pos+13,y+25+i*22,body,mine?C.card:ink));
      y+=lines.length*22+36;break;
    }
    case "redirect":
      if(a==="loading") {
        if (!Number.isFinite(transitionMs) || transitionMs<0) throw Error("Invalid transition time");
        const base=bar+12, bone="#eee7f2", phase=(transitionMs%1500)/1500;
        const lines=(l,t,w)=>{
          box(l,t,w*.65,15,bone,5);
          box(l,t+25,w*.43,11,bone,5);
        };
        if (retired) {
          const gap = Math.floor(16 * width / 750), gutter = Math.floor(left);
          const w = (width - 2 * gutter - gap) / 2, tall = w * 1.135;
          const coverRadius = Math.floor(units("radius-control"));
          for (let column=0;column<2;column++) {
            const at = gutter + column * (w + gap), top = base + 20, h = column ? w * 0.957 : tall;
            box(at,top,w,h,bone,coverRadius);
            lines(at+2,top+h+12,w-4);
            box(at,top+h+70,w,tall,bone,coverRadius);
          }
          y = base + 114 + tall * 2;
        } else {
          box(left,base+8,38,38,bone,19);
          lines(left+50,base+9,content-50);
          const h=Math.min(width*.45,260);
          box(left,base+62,content,h,bone,12);
          box(left,base+80+h,content*.65,15,bone,5);
          for(let n=0;n<3;n++)box(left,base+105+h+n*21,content,11,bone,5);
          y=base+170+h;
        }
        put(`<defs><clipPath id="readBounds"><rect x="${left}" y="${base}" width="${content}" height="${y-base}"/></clipPath><linearGradient id="readLight" x1="0" y1="0" x2="1" y2=".17"><stop offset=".15" stop-color="white" stop-opacity="0"/><stop offset=".5" stop-color="white" stop-opacity=".5"/><stop offset=".85" stop-color="white" stop-opacity="0"/></linearGradient></defs>`);
        put(`<g clip-path="url(#readBounds)"><rect x="${left}" y="${base}" width="${content}" height="${y-base}" transform="translate(${(phase*2-1)*content} 0)" fill="url(#readLight)"/></g>`);
      }else{
        y=bar+24;
        box(left,y,content,48,C.card,units("radius-control"));
        text("跳转中断",left+14,y+29,body,ink,400);
        text("返回社区",width-left-34,y+28,small,plum,400,"end");
        icon("caret-right-muted",width-left-28,y+17,14);
        y+=60;
      }
      break;
    default: throw Error("Unsupported block " + kind);
    }
  }
  const grouped=new Set(["field","row","member","cells","columns","product"]);
  function render(list) {
    let j=0;
    while(j<list.length){
      if(!grouped.has(list[j][0])) {block(list[j++]);continue;}
      const start=layers.length,top=y;
      while (j<list.length && grouped.has(list[j][0])){
        block(list[j++]);
        if(j<list.length && grouped.has(list[j][0]))rule(x,y,space);
      }
      layers.splice(start,0,`<rect x="${left}" y="${top}" width="${content}" height="${y-top}" rx="${radius}" fill="${C.card}"/>`);
      y+=10;
    }
  }
  nav();
  const bodyStart=y;
  const header=layers.splice(0);
  render(blocks);
  const safe=height-(footer?93:home?82:20);
  const long=Math.max(0,Math.ceil(y+6-safe));
  const offset=bottom?long:0;
  const contentLayers=layers.splice(0);
  box(0,0,width,height,C.page);
  put(`<clipPath id="body"><rect x="0" y="${bodyStart}" width="${width}" height="${safe-bodyStart}"/></clipPath><g clip-path="url(#body)"><g transform="translate(0,-${offset})">${contentLayers.join("")}</g></g>`);
  layers.push(...header);
  if (footer) cta(footer,pad,height-82,content);
  else if(home) {
    box(0,height-82,width,82,C.card);rule(0,height-82,width);
    [1,2,0,4].forEach((n,i)=>{
      const a=width*(i+.5)/4;
      const active=["tab-drop-selected","tab-storefront-selected","tab-users-selected","tab-user-selected"];
      if (id===n) box(a-17,height-78,34,31,plum,15);
      icon(id===n?active[i]:iconNames[i],a-11,height-73,22);
      text(tabs[n],a,height-35,small,id===n?plum:muted,id===n?600:400,"middle");
      if(id===n)box(a-8,height-81,16,2,plum,1);
    });
  }
  let sheetOverflow=0;
  if(sheet){
    box(0,0,width,height,"rgba(27,11,39,.30)");
    y=0;const before=layers.length;
    render(sheet.blocks);
    const items=layers.splice(before);
    const extra=sheet.footer?95:40;
    const top=Math.max(bar+12,height-y-66-extra);
    sheetOverflow=Math.max(0,Math.ceil(y+top+66+extra-height));
    box(0,top,width,height-top+30,"#fcf9fd",23);
    box(width/2-15,top+9,30,3,"#d2c6d6",2);
    text(sheet.title,width/2,top+44,17,ink,600,"middle",content-56);
    icon("close-plum",width-pad-20,top+26,20);
    put(`<clipPath id="sheet"><rect x="0" y="${top+60}" width="${width}" height="${height-top-60-extra}"/></clipPath><g clip-path="url(#sheet)"><g transform="translate(0,${top+60-(bottom?sheetOverflow:0)})">${items.join("")}</g></g>`);
    if(sheet.footer)cta(sheet.footer,pad,height-82,content);
  }
  box(width/2-60,height-14,120,4,ink,2);
  return {
    svg:`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Hiragino Sans GB, PingFang SC, sans-serif"><defs><linearGradient id="action" x2="0%" y2="100%"><stop stop-color="#78528f"/><stop offset="1" stop-color="#3e2454"/></linearGradient></defs>${layers.join("")}</svg>`,
    designContentSha256:signature(copy), sourceAssets:files, abbreviated, overflow:sheet?sheetOverflow:long
  };
}

export async function exportBoards(destination, width = 393, height = 852) {
  if (![width,height].every(n=>Number.isInteger(n)&&n>=320&&n<=1600) || height<640) throw Error("Invalid viewport");
  const folder=resolve(destination);
  // Render into a new review directory only. The exporter cannot sign off a
  // case, update the gate, or write into the source/archived evidence trees.
  if (folder.startsWith(appRoot+sep) || folder.startsWith(resolve(root,"docs")+sep)
       || existsSync(folder)) throw Error("Expected a new output folder outside the application and evidence");
  const parent = dirname(folder);
  if (realpathSync(parent) !== parent) throw Error("Expected a physical output parent");
  mkdirSync(folder);
  const contracts = [];
  const records=[];
  const reusable = new Map();
  for (const page of loadBoards()) {
    const { role, goal, prd } = page.variants.default;
    for (const [state, layout] of Object.entries(page.variants)) {
      const board = drawBoard(layout,width,height);
      for (const bottom of board.overflow ? [false,true] : [false]) {
        const {svg,...meta}=bottom ? drawBoard(layout,width,height,true) : board;
        const path=String(page.id).padStart(2,"0")+"-"+state+(bottom?"-end":"")+".png";
        const image=await sharp(Buffer.from(svg),{density:144}).png().toBuffer();
        const hash = digest(image);
        // Several return, guest and waiting scenarios share an unchanged view.
        // Keep their distinct contracts without making extra copies of a file.
        const existing = reusable.get(hash);
        if (!existing) {
          writeFileSync(resolve(folder,path), image, {flag:"wx"});
          reusable.set(hash,path);
        }
        records.push({id:page.id,route:page.route,state,atEnd:bottom,path:existing || path,
          sha256:hash,design:signature(layout),...meta});
      }
    }
    for (const state of ["default",...stateKeys]) {
      const variant=page.variants[state];
      const images=records.filter(r=>r.id===page.id && r.state===state).map(r=>r.path);
      contracts.push({id:page.id,route:page.route,role,prd,state,goal:state==="default"?goal:page.states[state],
        interaction:variant?.context,images});
    }
  }
  const result={purpose:"design-reference-only",viewport:[width,height],tokens:signature(tokens),contracts,records};
  writeFileSync(resolve(folder,"index.json"), JSON.stringify(result,null,2)+"\n",{flag:"wx"});
  return result;
}

if(process.argv[1] && resolve(process.argv[1])===here) {
  if (!process.argv[2]) throw Error("Pass a new reference output directory");
  const result=await exportBoards(process.argv[2],...process.argv.slice(3).map(Number));
  console.log(JSON.stringify({routes:new Set(result.records.map(r=>r.route)).size,views:result.records.length,files:new Set(result.records.map(r=>r.path)).size}));
}
