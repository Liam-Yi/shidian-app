import {groupMapPlaces,mapPosition,placeMarker,markerLabel,mapPointSignature} from '/map-interactions.js';

const minZoom=3, maxZoom=17;
const coordinate=point=>[point.lng,point.lat];
let loading;

export function loadAmap(key) {
  if (window.AMap?.Map) return Promise.resolve(window.AMap);
  loading??=new Promise((resolve,reject)=>{
    window._AMapSecurityConfig={serviceHost:location.origin+'/_AMapService'};
    const script=document.createElement('script');
    const timeout=setTimeout(fail,6500);
    function fail() {
      clearTimeout(timeout);
      script.remove();
      reject(new Error('高德 JS API 暂未载入'));
    }
    script.onerror=fail;
    script.onload=()=>{
      if (!window.AMap?.Map) return fail();
      clearTimeout(timeout);
      resolve(window.AMap);
    };
    script.src='https://webapi.amap.com/maps?'+new URLSearchParams({v:'2.0',key});
    document.head.append(script);
  }).catch(error=>{
    loading=null;
    throw error;
  });
  return loading;
}

function bounds(points) {
  let west=180,east=-180,south=90,north=-90;
  for (const {lng,lat} of points) {
    west=Math.min(west,lng); east=Math.max(east,lng);
    south=Math.min(south,lat); north=Math.max(north,lat);
  }
  return {west,east,south,north};
}

function fitViewport(points,width,height,limit=15,padding) {
  if (!points.length) return {center:[105,35.5],zoom:minZoom};
  const {west,east,south,north}=bounds(points);
  const northing=lat=>Math.asinh(Math.tan(Math.max(-85,Math.min(85,lat))*Math.PI/180));
  const top=northing(north),bottom=northing(south);
  const widthAtZero=(east-west)*256/360, heightAtZero=(top-bottom)*256/(2*Math.PI);
  const topPadding=padding?Math.min(padding.top,height*.33):28;
  const bottomPadding=padding?Math.min(padding.bottom,height*.25):28;
  const scale=Math.min(Math.max(1,width-56)/widthAtZero,Math.max(1,height-topPadding-bottomPadding)/heightAtZero);
  const zoom=Math.max(minZoom,Math.min(limit,Math.floor(Math.log2(scale))));
  const mapCenter=(top+bottom)/2+(topPadding-bottomPadding)*Math.PI/(256*2**zoom);
  return {center:[(west+east)/2,Math.atan(Math.sinh(mapCenter))*180/Math.PI],zoom};
}

export function createAmapMap(panel,{amap,basemap,onPlace,initial,showPlaceNames=false,padding}) {
  const surface=panel.querySelector('.map-surface');
  const status=panel.querySelector('.map-status');
  const caption=panel.querySelector('.map-attribution');
  const count=panel.querySelector('.map-count');
  const controls=Object.fromEntries([...panel.querySelectorAll('[data-map]')].map(button=>[button.dataset.map,button]));
  const lifetime=new AbortController();
  const {signal}=lifetime;
  let places=initial.points,selected=initial.selected,scope=initial.scope;
  let signature=mapPointSignature(places),pins=[],locationLayers=[],frame;
  const {center,zoom}=fitViewport(places,surface.clientWidth,surface.clientHeight,15,padding);
  const active=places.find(point=>point.id===selected);
  const map=new amap.Map(surface,{viewMode:'2D',center:active&&zoom<11?coordinate(active):center,
    zoom:active&&zoom<11?14:zoom,zooms:[minZoom,maxZoom],resizeEnable:true,keyboardEnable:false,
    showIndoorMap:false,features:['bg','road','building','point']});
  panel.dataset.mapEngine='amap-js';
  surface.tabIndex=0;
  const popup=new amap.InfoWindow({offset:new amap.Pixel(0,-22),closeWhenClickMap:true});
  const ready=new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('高德底图加载超时')),6500);
    signal.addEventListener('abort',()=>{clearTimeout(timeout);resolve();},{once:true});
    map.on('complete',()=>{
      clearTimeout(timeout);
      if (!signal.aborted) caption.hidden=true;
      resolve();
    });
  });

  function fit(points=places,limit=15) {
    const viewport=fitViewport(points,surface.clientWidth,surface.clientHeight,limit,padding);
    map.setZoomAndCenter(viewport.zoom,viewport.center,true);
    schedulePins();
  }

  function openGroup(group,center) {
    if (group.length===1) return onPlace(group[0].id);
    const zoom=map.getZoom();
    if (zoom<maxZoom) {
      const viewport=fitViewport(group,surface.clientWidth,surface.clientHeight,maxZoom,padding);
      map.setZoomAndCenter(Math.max(Math.ceil(zoom+1),viewport.zoom),viewport.center,true);
      schedulePins();
      return;
    }
    const list=document.createElement('div');
    list.className='poi-map-popup';
    for (const point of group) {
      const button=document.createElement('button');
      button.type='button';
      button.textContent=point.name;
      button.onclick=()=>{popup.close();onPlace(point.id);};
      list.append(button);
    }
    popup.setContent(list);
    popup.open(map,center);
    list.firstElementChild.focus({preventScroll:true});
  }

  function showPins() {
    const focused=surface.contains(document.activeElement)?document.activeElement.dataset.poiGroup:null;
    const visible=map.getBounds();
    const zoom=map.getZoom();
    const groups=groupMapPlaces(places,selected,point=>visible.contains(coordinate(point))?map.lngLatToPixel(coordinate(point),zoom):null);
    const labels=showPlaceNames&&zoom>=14&&groups.size<=15;
    map.remove(pins);
    let focusTarget;
    pins=[...groups].map(([cell,group])=>{
      const point=group[0], single=group.length===1;
      const {west,east,south,north}=bounds(group);
      const center=single?coordinate(point):[(west+east)/2,(south+north)/2];
      const button=document.createElement('button');
      button.type='button';
      button.className='poi-map-marker amap-poi-marker'+(point.id===selected?' selected':'');
      button.setAttribute('aria-label',single?markerLabel(point):group.length+' 家门店，点击展开');
      button.title=button.getAttribute('aria-label');
      button.dataset.poiGroup=cell;
      const labelLeft=labels&&single&&map.lngLatToContainer(center).x>surface.clientWidth-118;
      const icon=single?placeMarker(point,labels,labelLeft):document.createElement('span');
      if (!single) { icon.className='poi-map-cluster';icon.textContent=group.length; }
      button.append(icon);
      button.onclick=event=>{event.stopPropagation();openGroup(group,center);};
      if (focused===cell) focusTarget=button;
      return new amap.Marker({position:center,content:button,anchor:'center',zIndex:point.id===selected?130:110});
    });
    map.add(pins);
    if (focused) (focusTarget||surface).focus({preventScroll:true});
    controls.in.disabled=zoom>=maxZoom;
    controls.out.disabled=zoom<=minZoom;
  }

  function schedulePins() {
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(showPins);
  }

  async function locate() {
    if (!navigator.geolocation||!window.isSecureContext) {
      status.textContent='请用 HTTPS 或本机地址打开页面后定位。';
      return;
    }
    controls.locate.disabled=true;
    status.textContent='正在获取当前位置…';
    try {
      const {point,radius}=await mapPosition(basemap,signal);
      if (signal.aborted) return;
      const center=coordinate(point);
      const dot=document.createElement('span');
      dot.className='map-location-dot amap-location-dot';
      dot.setAttribute('aria-label','我的位置');
      map.remove(locationLayers);
      const accuracy=new amap.Circle({center,radius,strokeColor:'#235ca4',strokeWeight:1,fillColor:'#235ca4',fillOpacity:.12,bubble:true});
      locationLayers=[accuracy,new amap.Marker({position:center,content:dot,anchor:'center',zIndex:200,bubble:true})];
      map.add(locationLayers);
      map.setFitView([accuracy],true,[32,32,32,32],16);
      status.textContent='已显示当前位置';
    } catch (error) {
      if (!signal.aborted) status.textContent=error.code===1?'定位权限未开启，请在浏览器设置里允许定位。':'暂时无法定位，可稍后再试。';
    } finally {
      if (!signal.aborted) controls.locate.disabled=false;
    }
  }

  panel.addEventListener('click',event=>{
    switch (event.target.closest('[data-map]')?.dataset.map) {
      case 'in': map.zoomIn(); break;
      case 'out': map.zoomOut(); break;
      case 'fit': fit(); break;
      case 'locate': locate(); break;
    }
  },{signal});
  surface.addEventListener('keydown',event=>{
    if (event.target!==surface) return;
    switch (event.key) {
      case 'ArrowLeft': map.panBy(64,0); break;
      case 'ArrowRight': map.panBy(-64,0); break;
      case 'ArrowUp': map.panBy(0,64); break;
      case 'ArrowDown': map.panBy(0,-64); break;
      case '+': case '=': map.zoomIn(); break;
      case '-': map.zoomOut(); break;
      default: return;
    }
    event.preventDefault();
  },{signal});
  for (const event of ['moveend','zoomend','resize','complete']) map.on(event,schedulePins);
  count.textContent=places.length+' 家店';
  schedulePins();

  return {ready,update({points,selected:nextSelection,scope:nextScope}) {
    const nextSignature=mapPointSignature(points);
    count.textContent=points.length+' 家店';
    if (nextSignature===signature&&nextSelection===selected&&nextScope===scope) return;
    const refit=scope!==nextScope||(!places.length&&points.length);
    const active=nextSelection!==selected&&points.find(point=>point.id===nextSelection);
    places=points; selected=nextSelection; scope=nextScope; signature=nextSignature;
    popup.close();
    if (refit) fit();
    if (active) {
      const pixel=map.lngLatToContainer(coordinate(active));
      const width=surface.clientWidth,height=surface.clientHeight;
      if (map.getZoom()<11||pixel.x<width*.13||pixel.y<height*.13||pixel.x>width*.87||pixel.y>height*.87) {
        map.setZoomAndCenter(Math.max(14,map.getZoom()),coordinate(active),true);
      }
    }
    schedulePins();
  },destroy() {
    lifetime.abort();
    cancelAnimationFrame(frame);
    popup.close();
    map.destroy();
    caption.hidden=false;
    if (controls.locate) controls.locate.disabled=false;
  }};
}
