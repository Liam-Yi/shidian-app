export function groupMapPlaces(places,selected,project) {
  const groups=new Map();
  for (const point of places) {
    const pixel=project(point);
    if (!pixel) continue;
    const cell=point.id===selected?point.id:Math.floor(pixel.x/48)+'/'+Math.floor(pixel.y/48);
    const group=groups.get(cell)||[];
    group.push(point);
    groups.set(cell,group);
  }
  return groups;
}

export async function mapPosition(convert,signal) {
  const {coords}=await new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(resolve,reject,{
    enableHighAccuracy:true,timeout:12_000,maximumAge:30_000,
  }));
  signal?.throwIfAborted();
  let point={lat:coords.latitude,lng:coords.longitude};
  if (convert) {
    const response=await fetch('/api/map/location',{method:'POST',headers:{'Content-Type':'application/json'},
      signal,body:JSON.stringify(point)});
    if (!response.ok) throw new Error('坐标转换失败');
    point=await response.json();
  }
  return {point,radius:Math.max(12,coords.accuracy||0)};
}
export function placeMarker(point,showName=false,labelLeft=false) {
  const {personal,name,avatar,more}=point.origin||{};
  const pin=document.createElement('span');
  pin.className='poi-map-pin'+(personal?' saved-pin':name?' creator-pin':'');
  pin.setAttribute('aria-hidden','true');
  if (name) {
    const face=document.createElement('span');
    face.className='author-avatar';
    face.textContent=[...name][0];
    if (avatar) {
      const image=document.createElement('img');
      image.alt='';
      image.referrerPolicy='no-referrer';
      image.addEventListener('error',()=>image.remove());
      image.src=avatar;
      face.append(image);
    }
    pin.append(face);
    if (more>0) {
      const count=document.createElement('span');
      count.className='origin-count';
      count.textContent='+'+more;
      pin.append(count);
    }
  }
  if (showName) {
    const label=document.createElement('span');
    label.className=labelLeft?'poi-map-label left':'poi-map-label';
    label.textContent=point.name;
    pin.append(label);
  }
  return pin;
}

export function markerLabel(point) {
  const {personal,name}=point.origin||{};
  return [point.name,personal?'个人收藏':'',name].filter(Boolean).join('，');
}

export function mapPointSignature(points) {
  return JSON.stringify(points.map(point=>[point.id,point.name,point.lat,point.lng,point.origin]));
}
