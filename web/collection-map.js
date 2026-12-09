import { circle, divIcon, featureGroup, imageOverlay, latLngBounds, map as leafletMap, marker, popup } from '/vendor/leaflet.js';
import { groupMapPlaces,mapPosition,placeMarker,markerLabel,mapPointSignature } from '/map-interactions.js';

const defaultCenter=[35.5,105];
const maximumZoom=17;
const minimumZoom=3;
const viewPadding=[28,28];
const position=point=>[point.lat,point.lng];

export function createCollectionMap(panel,{onPlace,basemap,showPlaceNames=false,padding}) {
  const surface=panel.querySelector('.map-surface');
  const status=panel.querySelector('.map-status');
  const attribution=panel.querySelector('.map-attribution');
  const controls=Object.fromEntries([...panel.querySelectorAll('[data-map]')].map(button=>[button.dataset.map,button]));
  const map=leafletMap(surface,{minZoom:minimumZoom,maxZoom:maximumZoom,worldCopyJump:true,
    zoomControl:false,attributionControl:false,zoomAnimation:false,fadeAnimation:false})
    .setView(defaultCenter,minimumZoom);
  const pins=featureGroup().addTo(map);
  let places=[],selected=null,scope=null,signature='';
  let basemapFrame,background,pending,locating=false,here,accuracy,destroyed=false;
  const lifetime=new AbortController();
  panel.dataset.mapEngine=basemap?'static':'preview';

  function fitPlaces() {
    const height=map.getSize().y;
    const margins=padding?{paddingTopLeft:[28,Math.min(padding.top,height*.33)],
      paddingBottomRight:[28,Math.min(padding.bottom,height*.25)]}:{padding:viewPadding};
    if (places.length) map.fitBounds(places.map(position),{...margins,maxZoom:15,animate:false});
    else map.setView(defaultCenter,minimumZoom,{animate:false});
  }

  function showGroups() {
    const focused=surface.contains(document.activeElement)?document.activeElement.dataset.poiGroup:null;
    pins.clearLayers();
    const visible=map.getBounds();
    const groups=groupMapPlaces(places,selected,point=>{
      const coordinate=position(point);
      return visible.contains(coordinate)?map.project(coordinate):null;
    });
    const labels=showPlaceNames&&map.getZoom()>=14&&groups.size<=15;
    for (const [cell,group] of groups) {
      const point=group[0], count=group.length;
      const coordinate=count===1?position(point):latLngBounds(group.map(position)).getCenter();
      const title=count===1?markerLabel(point):count+' 家门店，点击展开';
      const labelLeft=labels&&count===1&&map.latLngToContainerPoint(coordinate).x>map.getSize().x-118;
      const icon=divIcon({className:'poi-map-marker'+(point.id===selected?' selected':''),
        html:count===1?placeMarker(point,labels,labelLeft):'<span class="poi-map-cluster">'+count+'</span>',
        iconSize:[44,44],iconAnchor:[22,22]});
      const pin=marker(coordinate,{title,icon,riseOnHover:true,zIndexOffset:point.id===selected?100:0});
      pin.on('click',()=>{
        if (count===1) return onPlace(point.id);
        if (map.getZoom()<maximumZoom) {
          map.fitBounds(group.map(position),{padding:viewPadding,maxZoom:maximumZoom,animate:false});
          return;
        }
        const list=document.createElement('div');
        list.className='poi-map-popup';
        for (const place of group) {
          const button=document.createElement('button');
          button.type='button';
          button.textContent=place.name;
          button.addEventListener('click',()=>{map.closePopup();onPlace(place.id);});
          list.append(button);
        }
        popup({className:'poi-map-popup-shell'}).setLatLng(coordinate).setContent(list).openOn(map);
        list.firstElementChild.focus({preventScroll:true});
      });
      pins.addLayer(pin);
      const element=pin.getElement();
      element.setAttribute('aria-label',title);
      element.dataset.poiGroup=cell;
      if (cell===focused) element.focus({preventScroll:true});
    }
    if (focused&&document.activeElement===document.body) surface.focus({preventScroll:true});
  }

  async function loadBasemap() {
    if (!basemap||destroyed||document.hidden) return;
    const zoom=map.getZoom();
    const visible=map.getBounds();
    const covers=image=>image?.zoom===zoom&&image.bounds.contains(visible);
    if (covers(background)) {
      pending?.abort.abort();
      pending=null;
      return;
    }
    if (covers(pending)) return;
    const size=map.getSize();
    const width=Math.min(1024,Math.max(64,Math.ceil((size.x+128)/64)*64));
    const height=Math.min(1024,Math.max(64,Math.ceil((size.y+128)/64)*64));
    const pixel=map.project(map.getCenter(),zoom);
    const center=map.unproject([Math.round(pixel.x/32)*32,Math.round(pixel.y/32)*32],zoom).wrap();
    const lng=center.lng.toFixed(6), lat=Math.max(-85,Math.min(85,center.lat)).toFixed(6);
    const params=new URLSearchParams({lng,lat,zoom,width,height});
    const key=params.toString();
    if (pending?.key===key) return;
    pending?.abort.abort();
    if (background?.key===key) {
      pending=null;
      return;
    }
    const projected=map.project([Number(lat),Number(lng)],zoom);
    const offset=[width/2,height/2];
    const bounds=latLngBounds(map.unproject(projected.subtract(offset),zoom),map.unproject(projected.add(offset),zoom));
    const request={key,zoom,bounds,abort:new AbortController()};
    pending=request;
    let url;
    try {
      const response=await fetch('/api/map/viewport?'+params,{signal:request.abort.signal});
      if (!response.ok) throw new Error('地图服务暂不可用');
      url=URL.createObjectURL(await response.blob());
      const image=new Image();
      image.src=url;
      await image.decode();
      if (destroyed||pending!==request) return;
      const layer=imageOverlay(image,bounds,{pane:'tilePane',alt:'',interactive:false}).addTo(map);
      if (background) {
        background.layer.remove();
        URL.revokeObjectURL(background.url);
      }
      background={layer,url,key,zoom,bounds};
      url=undefined;
      attribution.textContent='地图数据 © 高德地图';
    } catch (error) {
      if (error.name!=='AbortError'&&!destroyed&&pending===request) attribution.textContent='底图暂不可用 · 收藏点位可用';
    } finally {
      if (url) URL.revokeObjectURL(url);
      if (pending===request) pending=null;
    }
  }

  function syncView() {
    showGroups();
    controls.in.disabled=map.getZoom()>=maximumZoom;
    controls.out.disabled=map.getZoom()<=minimumZoom;
    cancelAnimationFrame(basemapFrame);
    basemapFrame=requestAnimationFrame(loadBasemap);
  }

  async function locate() {
    if (locating) return;
    if (!navigator.geolocation||!window.isSecureContext) {
      status.textContent='请用 HTTPS 或本机地址打开页面后定位。';
      return;
    }
    locating=true;
    controls.locate.disabled=true;
    status.textContent='正在获取当前位置…';
    try {
      const {point:current,radius}=await mapPosition(basemap,lifetime.signal);
      if (destroyed) return;
      const coordinate=position(current);
      here?.remove();
      accuracy?.remove();
      accuracy=circle(coordinate,{radius,className:'map-location-accuracy',
        color:'#235ca4',fillOpacity:.12,weight:1,interactive:false}).addTo(map);
      here=marker(coordinate,{title:'我的位置',keyboard:false,interactive:false,zIndexOffset:200,
        icon:divIcon({className:'map-location-dot',iconSize:[18,18],iconAnchor:[9,9]})}).addTo(map);
      map.fitBounds(accuracy.getBounds(),{padding:[32,32],maxZoom:16,animate:false});
      status.textContent='已显示当前位置';
    } catch (error) {
      if (!destroyed) status.textContent=error.code===1?'定位权限未开启，请在浏览器设置里允许定位。':'暂时无法定位，可稍后再试。';
    } finally {
      locating=false;
      controls.locate.disabled=false;
    }
  }

  function onControl(event) {
    switch (event.target.closest('[data-map]')?.dataset.map) {
      case 'in': map.zoomIn(); break;
      case 'out': map.zoomOut(); break;
      case 'fit': fitPlaces(); break;
      case 'locate': locate(); break;
    }
  }
  panel.addEventListener('click',onControl);
  map.on('moveend',syncView);
  const resize=new ResizeObserver(()=>map.invalidateSize({pan:false,debounceMoveend:true}));
  resize.observe(surface);
  document.addEventListener('visibilitychange',loadBasemap);
  syncView();

  return {
    update({points,selected:nextSelection,scope:nextScope}) {
      const nextPoints=points.filter(point=>Number.isFinite(point.lng)&&Number.isFinite(point.lat));
      const nextSignature=mapPointSignature(nextPoints);
      panel.querySelector('.map-count').textContent=nextPoints.length+' 家店';
      if (nextSignature===signature&&nextSelection===selected&&nextScope===scope) return;
      const fit=nextScope!==scope||(!places.length&&nextPoints.length);
      const changedSelection=selected!==nextSelection;
      places=nextPoints;
      signature=nextSignature;
      selected=nextSelection;
      scope=nextScope;
      if (fit) fitPlaces();
      const active=changedSelection&&places.find(point=>point.id===selected);
      if (active&&(!map.getBounds().pad(-.13).contains(position(active))||map.getZoom()<11)) {
        map.setView(position(active),Math.max(14,map.getZoom()),{animate:false});
      }
      syncView();
    },
    destroy() {
      destroyed=true;
      lifetime.abort();
      cancelAnimationFrame(basemapFrame);
      pending?.abort.abort();
      if (background) URL.revokeObjectURL(background.url);
      document.removeEventListener('visibilitychange',loadBasemap);
      panel.removeEventListener('click',onControl);
      resize.disconnect();
      map.remove();
    },
  };
}
