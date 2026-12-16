const W = 1080;
const H = 1350;
const $ = id => document.getElementById(id);
const preview = $('preview');
const api = '/admin/api/';
const originals = await request('/admin/original.json');
let project = structuredClone(originals);
let index = 0;
let active = null;
let dragging;
let drawVersion = 0;
const history = [];
const images = new Map();
const fonts = {paper:'CardGothic, sans-serif', sans:'system-ui, sans-serif', serif:'serif'};
const current = () => project.cards[index];
const selection = () => current().layers.find(layer => layer.id === active);
const message = text => { $('status').textContent = text; };
const clamp = (n,min,max) => Math.max(min,Math.min(max,n));

async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) throw Error('요청을 처리하지 못했습니다. HTTP ' + response.status);
  return response.headers.get('Content-Type')?.includes('json') ? response.json() : response;
}

function remember() {
  history.push({project:structuredClone(project),index});
  if (history.length > 50) history.shift();
  $('undo').disabled = false;
}

function edit(change) {
  remember();
  change();
  update();
  message('저장하지 않은 변경 사항이 있습니다.');
}

function imageFor(key) {
  if (!images.has(key)) {
    const image = new Image();
    image.src = api + 'media/' + key;
    images.set(key,image.decode().then(() => image).catch(() => null));
  }
  return images.get(key);
}

function fitImage(ctx,img,x,y,w,h) {
  const scale = Math.min(w/img.naturalWidth,h/img.naturalHeight);
  const width = img.naturalWidth*scale;
  const height = img.naturalHeight*scale;
  ctx.drawImage(img,x+(w-width)/2,y+(h-height)/2,width,height);
}

function wrap(ctx,text,width) {
  return text.split('\n').flatMap(paragraph => {
    const lines = [];
    let line = '';
    for (const token of paragraph.match(/\S+\s*|\s+/gu) || []) {
      if (line && ctx.measureText((line+token).trimEnd()).width > width) {
        lines.push(line.trimEnd());line = '';
      }
      for (const ch of token) {
        if (line && ctx.measureText((line+ch).trimEnd()).width > width) {
          lines.push(line.trimEnd());line = '';
        }
        line += ch;
      }
    }
    lines.push(line.trimEnd());
    return lines;
  });
}

function textLayout(ctx,layer) {
  const height = layer.h || H-layer.y;
  let size = layer.size;
  let lines;
  do {
    ctx.font = layer.weight + ' ' + size + 'px ' + fonts[layer.font];
    lines = wrap(ctx,layer.text,layer.w);
    if (lines.length*size*1.15 <= height || size <= 1) break;
    size = Math.max(1, Math.floor(size*.91));
  } while (true);
  return {lines,step:size*1.15,height:layer.h || Math.max(30,lines.length*size*1.15)};
}

function layerBounds(ctx,layer) {
  return {x:layer.x,y:layer.y,w:layer.w,h:layer.kind==='text'?textLayout(ctx,layer).height:layer.h};
}

async function draw(canvas,card,selectedId=null) {
  const version = canvas===preview ? ++drawVersion : 0;
  const media = new Map(await Promise.all([card.image,...card.layers.map(l=>l.image)].filter(Boolean)
    .map(async key=>[key,await imageFor(key)])));
  if (version && version !== drawVersion) return;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = card.background;
  ctx.fillRect(0,0,W,H);
  if (media.get(card.image)) {
    fitImage(ctx,media.get(card.image),0,0,W,H);
    const shade=ctx.createLinearGradient(0,0,0,H);
    shade.addColorStop(0,'#081321e8');shade.addColorStop(.57,'#08132148');shade.addColorStop(1,'#081321e8');
    ctx.fillStyle=shade;ctx.fillRect(0,0,W,H);
  }
  for (const layer of card.layers) {
    if (layer.kind === 'image') {
      const image = media.get(layer.image);
      if (image) fitImage(ctx,image,layer.x,layer.y,layer.w,layer.h);
      continue;
    }
    const {lines,step} = textLayout(ctx,layer);
    ctx.fillStyle = layer.color;
    ctx.textBaseline = 'top';
    ctx.textAlign = layer.align;
    const x = layer.x + layer.w*({left:0,center:.5,right:1}[layer.align]);
    lines.forEach((line,i)=>ctx.fillText(line,x,layer.y+i*step,layer.w));
  }
  const selected = card.layers.find(layer=>layer.id===selectedId);
  if (selected) {
    const b = layerBounds(ctx,selected);
    ctx.strokeStyle='#a5edfb';ctx.lineWidth=4;ctx.strokeRect(b.x,b.y,b.w,b.h);
    ctx.fillStyle='#a5edfb';ctx.fillRect(b.x+b.w-25,b.y+b.h-25,25,25);
  }
}

function update() {
  for (const key of ['title','url']) $(key).value=project[key];
  $('background').value=current().background;
  $('cards').replaceChildren(...project.cards.map((_,i)=>button(String(i+1)+'장',i===index,()=>{
    index=i;active=null;update();
  })));
  $('layers').replaceChildren(...current().layers.map(layer=>button(
    layer.kind==='image'?'이미지':(layer.text.trim().split('\n')[0].slice(0,18)||'새 글자'),layer.id===active,()=>{
      active=layer.id;update();
    })));
  const layer=selection();
  $('tools').disabled=!layer;
  $('text-tools').hidden=layer?.kind!=='text';
  if (layer?.kind==='text') for (const key of ['text','font','size','color','weight','align']) $(key).value=layer[key];
  $('earlier').disabled=index===0;
  $('later').disabled=index===3;
  $('undo').disabled=!history.length;
  draw(preview,current(),active);
}

function button(text,selected,click) {
  const control=document.createElement('button');
  control.type='button';control.textContent=text;
  control.setAttribute('aria-pressed',String(selected));control.onclick=click;
  return control;
}

for (const key of ['title','url']) $(key).onchange=()=>edit(()=>{project[key]=$(key).value;});
for (const key of ['text','font','size','color','weight','align']) $(key).onchange=()=>{
  const layer=selection();
  if (!layer) return;
  const value=$(key).value;
  edit(()=>{layer[key]=key==='size'?clamp(Math.round(Number(value)),12,180):key==='weight'?Number(value):value;});
};
$('background').onchange=()=>edit(()=>{current().background=$('background').value;});

function point(event) {
  const rect=preview.getBoundingClientRect();
  return {x:(event.clientX-rect.left)*W/rect.width,y:(event.clientY-rect.top)*H/rect.height};
}
preview.addEventListener('pointerdown',event=>{
  if (event.button!==0) return;
  const start=point(event),ctx=preview.getContext('2d');
  const layer=[...current().layers].reverse().find(l=>{
    const b=layerBounds(ctx,l);
    return start.x>=b.x && start.x<=b.x+b.w && start.y>=b.y && start.y<=b.y+b.h;
  });
  active=layer?.id??null;update();
  if (!layer) return;
  const bounds=layerBounds(ctx,layer);
  dragging={start,bounds,layer,resize:start.x>bounds.x+bounds.w-45 && start.y>bounds.y+bounds.h-45,changed:false};
  preview.setPointerCapture(event.pointerId);
});
preview.addEventListener('pointermove',event=>{
  if (!dragging) return;
  const {start,bounds,layer,resize}=dragging;
  const p=point(event),dx=p.x-start.x,dy=p.y-start.y;
  if (!dragging.changed) {
    if (Math.abs(dx)+Math.abs(dy)<3) return;
    remember();dragging.changed=true;
  }
  if (resize) {
    layer.w=Math.round(clamp(bounds.w+dx,60,W-layer.x));
    layer.h=Math.round(clamp(bounds.h+dy,40,H-layer.y));
  } else {
    layer.x=Math.round(clamp(bounds.x+dx,0,W-bounds.w));
    layer.y=Math.round(clamp(bounds.y+dy,0,H-bounds.h));
  }
  draw(preview,current(),active);
  message('저장하지 않은 변경 사항이 있습니다.');
});
preview.addEventListener('lostpointercapture',()=>{dragging=null;});

const id=()=>crypto.randomUUID?.() || String(Date.now())+'-'+Math.random().toString(36).slice(2);
$('add-text').onclick=()=>edit(()=>{
  if(current().layers.length>=30){message('한 장에 상자를 최대 30개까지 추가할 수 있습니다.');return;}
  active=id();current().layers.push({id:active,kind:'text',text:'새 문구',x:76,y:440,w:900,h:110,align:'left',weight:700,size:65,color:'#f2f6fc',font:'paper'});
});
$('remove').onclick=()=>edit(()=>{
  current().layers=current().layers.filter(layer=>layer.id!==active);
  active=null;
});
$('undo').onclick=()=>{
  const previous=history.pop();
  if (!previous) return;
  ({project,index}=previous);active=null;update();message('이전 편집으로 돌아갔습니다.');
};
function reorder(offset) {
  edit(()=>{
    const [card]=project.cards.splice(index,1);
    index+=offset; project.cards.splice(index,0,card);
  });
}
$('earlier').onclick=()=>reorder(-1);
$('later').onclick=()=>reorder(1);
$('import').onclick=()=>edit(()=>{project=structuredClone(originals);index=0;active=null;});
$('new').onclick=()=>edit(()=>{
  project={title:'',url:'',cards:Array.from({length:4},()=>({background:'#0c1525',image:null,layers:[]}))};
  index=0;active=null;
});

async function upload(blob, kind) {
  return request(api+kind,{method:'POST',headers:{'Content-Type':blob.type},body:blob});
}
$('upload').onchange=async()=>{
  const file=$('upload').files[0];
  $('upload').value='';
  if (!file) return;
  const target=current(), layer=selection();
  try {
    if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size>8_000_000) throw Error('8MB 이하 PNG, JPEG, WebP를 골라 주세요.');
    if (layer?.kind!=='image' && target.layers.length>=30) throw Error('상자를 최대 30개까지 추가할 수 있습니다.');
    const bitmap=await createImageBitmap(file);
    const scale=Math.min(1,1920/Math.max(bitmap.width,bitmap.height));
    const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/webp',.9));
    const {key}=await upload(blob,'media');
    if (!project.cards.includes(target)) throw Error('카드가 바뀌었습니다. 이미지를 다시 선택해 주세요.');
    edit(()=>{
      if (layer?.kind==='image' && target.layers.includes(layer)) layer.image=key;
      else {
        active=id();const empty=!target.layers.length&&!target.image;
        const image={id:active,kind:'image',image:key,x:empty?0:110,y:empty?0:440,w:empty?W:860,h:empty?H:620};
        target.layers.unshift(image);
      }
    });
    message('이미지를 불러왔습니다. 카드에 반영하려면 저장을 누르세요.');
  } catch (error) {message(error.message);}
};

async function load() {
  const data=await request(api+'project');
  project=data.project || structuredClone(originals);
  index=0;active=null;history.length=0;update();
}
async function action(control,run) {
  control.disabled=true;
  try {await run();}catch(error){message(error.message);}finally{control.disabled=false;}
}
$('save').onclick=()=>action($('save'),async()=>{
  const body=JSON.stringify(project);
  await request(api+'project',{method:'POST',headers:{'Content-Type':'application/json'},body});
  message(body===JSON.stringify(project)?'저장했습니다.':'저장 이후 변경 사항이 있습니다.');
});
$('reload').onclick=()=>action($('reload'),async()=>{await load();message('저장본을 불러왔습니다.');});
$('delete').onclick=()=>action($('delete'),async()=>{
  if (!confirm('저장한 카드 편집 내용을 삭제하고 기존 카드로 돌아갈까요?')) return;
  await request(api+'project',{method:'DELETE'});
  await load();message('저장본을 삭제했습니다.');
});
$('png').onclick=()=>action($('png'),async()=>{
  const canvas=document.createElement('canvas');
  canvas.width=W;canvas.height=H;
  const number=index+1;
  await draw(canvas,structuredClone(current()));
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
  await upload(blob,'exports');
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;a.download='동네일보-'+number+'.png';a.click();
  setTimeout(()=>URL.revokeObjectURL(url),5000);
  message('PNG를 보관하고 내려받았습니다.');
});

$('article-edit').hidden=location.port==='8080';
await Promise.all([400,700].map(weight=>document.fonts.load(weight+' 50px CardGothic','동네일보')));
try {await load();message('편집할 카드를 선택하세요.');}catch(error){message(error.message);}
