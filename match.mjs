import { Converter as SimplifiedConverter } from 'opencc-js/t2cn';
import { Converter as TraditionalConverter } from 'opencc-js/cn2t';

const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const toSimplified=SimplifiedConverter({from:'t',to:'cn'});
const toTraditional=TraditionalConverter({from:'cn',to:'t'});
const normalized = value => toSimplified(text(value,200).normalize('NFKC')).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
const region = value => normalized(value).replace(/(?:特别行政区|自治州|自治县|自治区|市|区|县)$/u, '');
const hints = words => words.map(normalized).filter(word => word.length >= 2);
const comparableName=value=>normalized(value).replace(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu,'');
const locationHints=mention=>hints([mention.branch,text(mention.branch,65).replace(/(?:分店|门店|店)$/u,''),
  text(mention.address,110).split(/[（(]/u)[0]]);
const cuisineSuffix=/(?:香辣蟹(?:火锅)?|浏阳(?:蒸)?菜馆|寿喜烧|日式烤肉|体验店)$/u;
const foodWords=/^(?:兰州牛肉面|牛肉拉面|牛肉面|拉面|牛拉|火锅|咖啡|中餐|餐厅|食堂|小吃|烤串|烧烤|烤肉|粗粮季|粗粮|凉粉|茶饮|烧麦|西北菜|西域美食)$/u;
const genericTail=/(?:(?:中国)?(?:兰州|河州)?(?:传统)?牛肉拉?面|羊蝎子火锅|西域美食|粗粮季|清真餐厅|特色餐厅)$/u;
export const openRestaurant=point=>Boolean(point?.dining&&
  !/暂停营业|暂停开放|停止营业|已关闭|已停业|永久关闭|歇业|[(（](?:装修中|筹备中|暂未营业)[)）]$/u.test(point.name));
const storefrontName=name=>text(name,120).split(/[（(]/u)[0].trim();
const numberedBrand=name=>normalized(storefrontName(name)).match(/^([\p{Script=Han}a-z]{2,})(\d{3,4})([\p{Script=Han}a-z]*)$/u);
export const sameCity=(mention,point)=>Boolean(region(mention.city)&&region(mention.city)===region(point.city));
const specificName=value=>value.length>=2&&!foodWords.test(value);

export function spokenBrand(mention) {
  const name=normalized(mention.name);
  const brand=name.replace(/(?:味道|口味|价格|环境|服务|性价比)$/u,'');
  if (brand===name||!specificName(brand)) return '';
  const sample=normalized(mention.evidence).split(name).slice(1);
  const opinion=/^(?:还可以|可以|不错|很好|挺好|蛮好|挺不错|还行|一般|很贵|比较贵|偏贵|很好吃|很棒)/u;
  return sample.some(fragment=>opinion.test(fragment))?brand:'';
}

function mallHint(mention) {
  const address=text(mention.address,50);
  const branch=text(mention.branch,50).replace(/(?:分店|门店|店)$/u,'');
  const mallSuffix=/(?:购物中心|商业中心|购物广场|万象城|万达广场|大悦城|来福士|环宇荟|太古坊|太古里|合生汇|凯德MALL|商场)$/iu;
  const name=normalized(address)===normalized(branch)?address:[branch,address].find(value=>mallSuffix.test(value));
  const key=normalized(name);
  if (key.length<3||!mention.city||[mention.city,mention.district].some(area=>region(area)===region(key))) return '';
  return name;
}

async function searchByMall(mention,amap) {
  const hint=mallHint(mention);
  if (!hint||!amap.nearby) return null;
  const points=await amap.search(hint,mention.city,false);
  const malls=points.filter(point=>point.mall&&sameCity(mention,point));
  const key=normalized(hint);
  const exact=malls.find(point=>normalized(point.name).includes(key));
  const addressEvidence=points.filter(point=>normalized(point.address).includes(key)||normalized(point.name).includes(key));
  const landmark=exact||(points[0]===malls[0]&&addressEvidence.length>=2?malls[0]:null);
  if (!landmark) return null;
  const nearby=await amap.nearby(mention.name,landmark);
  const match=decide(mention,nearby);
  return match.selected?match:{...match,options:[{...landmark,landmark:true}]};
}

function oneEdit(left,right) {
  if (left===right||Math.abs(left.length-right.length)>1) return false;
  if (left.length>right.length) [left,right]=[right,left];
  let start=0;
  while (start<left.length&&left[start]===right[start]) start++;
  const rest=left.slice(start), longer=right.slice(start);
  if (rest.length!==longer.length) return rest===longer.slice(1);
  return rest.slice(1)===longer.slice(1) ||
    (rest[0]===longer[1]&&rest[1]===longer[0]&&rest.slice(2)===longer.slice(2));
}

function similarName(source, candidate) {
  const a=numberedBrand(source), b=numberedBrand(candidate);
  if (a&&b&&a[1]===b[1]&&specificName(a[1])&&a[2].length===b[2].length&&
      (!a[3]||!b[3]||a[3]===b[3])&&oneEdit(a[2],b[2])) return true;
  // Keep number-bearing brands separate unless the name and number pattern agree.
  if (/\d/u.test(source+candidate)) return false;
  const [left,right]=[source,candidate].map(value=>value.replace(genericTail,'')||value)
    .sort((a,b)=>a.length-b.length);
  if (!specificName(left)||!specificName(right)) return false;
  if (left===right) return true;
  if (left.length>=3&&oneEdit(left,right)) return true;
  for (let length=Math.max(3,Math.ceil(left.length*.65));length<=left.length;length++) {
    const shared=left.slice(0,length);
    if (specificName(shared)&&right.includes(shared)) return true;
  }
  return false;
}

function addressKey(value,mention) {
  const local=[mention.city,mention.district].reduce((address,area)=>{
    const prefix=region(area);
    return prefix&&address.startsWith(prefix)?address.slice(prefix.length).replace(/^[市区县]/u,''):address;
  },normalized(value));
  const key=local.match(/^(.{3,38}?\d{1,5}号(?:院\d{1,5}号楼)?)/u)?.[1]||'';
  return /[路街巷里园道弄]|胡同|小区/u.test(key)?key:'';
}

export function restaurantSearchTerms(mention) {
  const original=[mention.name,...(mention.aliases||[])].map(value=>text(value,90)).filter(Boolean);
  const alternatives=original.flatMap(name=>{
    const spelling=name.replace(/^笨萝卜(?=$|浏阳|[\s·（(])/u,'笨罗卜');
    const simplified=toSimplified(spelling);
    const short=simplified.replace(cuisineSuffix,'').trim();
    return normalized(short).length>=3?[spelling,simplified,short]:[spelling,simplified];
  });
  return [...new Set([...original,...alternatives])];
}

export function agentSearchTerms(mention) {
  const name=text(mention.name,80);
  const spoken=spokenBrand(mention);
  const variants=[
    {keyword:spoken,category:'dining',reason:'口播简称'},
    ...[toTraditional(name),toSimplified(name)].map(keyword=>({keyword,category:'all',reason:'简繁体招牌'})),
    ...(mention.aliases||[]).map(keyword=>({keyword,category:'all',reason:'原帖别名或拼音'})),
    ...restaurantSearchTerms(mention).map(keyword=>({keyword,category:'dining',reason:'精简店名'})),
  ];
  const seen=new Set([name.normalize('NFKC').toLowerCase()]);
  return variants.filter(({keyword})=>{
    const key=text(keyword,80).normalize('NFKC').toLowerCase();
    if (!key||seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mentions(input) {
  const unique = new Set();
  if (!Array.isArray(input)) throw new Error('模型没有返回地点列表');
  return input.slice(0, 50).flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const name = text(item.name, 90);
    const city = text(item.city, 30);
    const district = text(item.district, 30);
    const branch = text(item.branch, 65);
    const address = text(item.address, 110);
    const evidence = text(item.evidence, 240);
    const aliases = Array.isArray(item.aliases) ? item.aliases.slice(0, 2).map(alias => text(alias, 60)).filter(Boolean) : [];
    const key = [name, city, district, branch, address].map(normalized).join('|');
    if (!name || !evidence || unique.has(key)) return [];
    unique.add(key);
    return [{ name, city, district, branch, address, evidence, aliases }];
  });
}

export function rankMatches(mention, candidates) {
  const target=comparableName(mention.name);
  const alternatives = hints(mention.aliases || []);
  const derived=restaurantSearchTerms(mention).map(comparableName).filter(value=>value!==target&&value.length>=3);
  const address=addressKey(mention.address,mention);
  const localHints=locationHints(mention);
  const matches=candidates.flatMap(candidate => {
    if (!candidate?.id || !candidate.name || !openRestaurant(candidate) ||
      !Number.isFinite(candidate.lng) || !Number.isFinite(candidate.lat)) return [];
    const candidateName = normalized(candidate.name);
    const titleName=candidate.name.match(/^[^《]{1,8}《([^》]+)》(.*)$/u);
    const displayName=titleName?titleName[1]+titleName[2]:candidate.name;
    const chineseName=comparableName(displayName)
      .replace(/^[a-z0-9]+(?=[\p{Script=Han}])/u,'');
    const storefront=storefrontName(displayName);
    const brands=[storefront,storefront.replace(cuisineSuffix,'')].map(comparableName);
    const inCity=sameCity(mention,candidate);
    const sameDistrict=Boolean(mention.district&&region(mention.district)===region(candidate.district));
    const otherDistrict=Boolean(mention.district&&candidate.district&&!sameDistrict);
    if (mention.city&&candidate.city&&!inCity) return [];
    const hasNamePrefix=value=>value.startsWith(target)&&!(/\d$/u.test(target)&&/^\d/u.test(value.slice(target.length)));
    const fullExact=specificName(target)&&(target===candidateName||hasNamePrefix(candidateName)||hasNamePrefix(chineseName));
    const aliasMatch=alternatives.some(alias=>specificName(alias)&&brands.some(brand=>brand.startsWith(alias)))||
      derived.some(alias=>brands.includes(alias));
    const locationText = normalized([candidate.address,candidate.name,candidate.businessArea].filter(Boolean).join(' '));
    const strongHint=localHints.some(word=>locationText.includes(word));
    const sameAddress=Boolean(inCity&&address&&address===addressKey(candidate.address,mention));
    const similar=Boolean(inCity&&brands.some(brand=>similarName(target,brand)));
    if (!fullExact&&!aliasMatch&&!sameAddress&&!similar) return [];
    const matchKind=fullExact?'name':aliasMatch?'alias':sameAddress?'address':'similar';
    const score=(fullExact?64:aliasMatch?55:similar?45:39)+(inCity?15:0)
      +(sameDistrict?15:otherDistrict?-12:0)+(strongHint?18:0)+(sameAddress?32:0);
    return [{...candidate,score,matchKind,fullExact,sameCity:inCity,sameDistrict,strongHint}];
  }).sort((a, b) => b.score - a.score);
  const anchor=matches.find(point=>point.matchKind==='address'||point.strongHint);
  if (!anchor) return matches;
  const nearby=point=>{
    const latitude=(point.lat+anchor.lat)*Math.PI/360;
    const distance=Math.hypot((point.lng-anchor.lng)*Math.cos(latitude),point.lat-anchor.lat)*111;
    return distance<=8;
  };
  return matches.filter(point=>point.fullExact||point.matchKind==='alias'||nearby(point));
}

export function decide(mention, candidates) {
  const ranked=rankMatches(mention,candidates);
  const [top, second] = ranked;
  const distinct = !second || top.score - second.score >= 15;
  const geographicEvidence = top && (top.sameDistrict || top.strongHint || (top.sameCity && normalized(mention.name).length >= 4 &&
    normalized(top.name) === normalized(mention.name) && !mention.district));
  const wrongDistrict=mention.district&&top?.district&&!top.sameDistrict;
  const confirmed=Boolean(top?.fullExact&&geographicEvidence&&!wrongDistrict&&distinct&&top.score>=73);
  return { state: confirmed ? 'confirmed' : top ? 'review' : 'unmatched',
    selected: top || null, options: ranked.slice(0, 6) };
}

export async function resolveMention(mention, amap) {
  const found = new Map();
  const direct = new Map();
  const preferredRegion = await amap.region(mention.city, mention.district);
  const merge = (points,originalName=false) => {
    for (const point of points) {
      found.set(point.id,point);
      if (originalName&&openRestaurant(point)&&sameCity(mention,point)) direct.set(point.id,point);
    }
  };
  merge(await amap.search(mention.name, preferredRegion, true),true);
  let result = decide(mention, [...found.values()]);
  const locationSupplied=Boolean(mention.branch||mention.address);
  const strongMatch=({state,selected})=>state==='confirmed'||((selected?.fullExact||selected?.matchKind==='alias')&&
    (!mention.district||selected.sameDistrict)&&(!locationSupplied||selected.strongHint));
  if (strongMatch(result)) return result;

  const placeHint=[mention.branch,mention.address].find(hint=>hint&&!mention.name.includes(hint));
  const expanded = [placeHint&&mention.name+' '+placeHint,...restaurantSearchTerms(mention)]
    .filter(query=>query&&query!==mention.name);
  for (const query of [...new Set(expanded)].slice(0,4)) {
    merge(await amap.search(query,preferredRegion,true));
    result=decide(mention,[...found.values()]);
    if (strongMatch(result)) return result;
  }
  if (mention.city&&preferredRegion!==mention.city) {
    merge(await amap.search(mention.name,mention.city,true),true);
    result = decide(mention, [...found.values()]);
    if (strongMatch(result)) return result;
  }
  if (!result.selected) {
    merge(await amap.search(mention.name,mention.city||preferredRegion,false),true);
    result=decide(mention,[...found.values()]);
  }
  if (!result.selected) {
    const brand=spokenBrand(mention);
    const [candidate]=direct.values();
    if (brand&&direct.size===1&&normalized(storefrontName(candidate.name)).startsWith(brand)) {
      const possible=decide({...mention,aliases:[...(mention.aliases||[]),brand]},[candidate]);
      if (possible.selected) return possible;
    }
    return (await searchByMall(mention,amap))||result;
  }
  if (result.selected?.matchKind==='similar'&&numberedBrand(mention.name)) {
    const canonical=storefrontName(result.selected.name);
    const branches=await amap.search(canonical,preferredRegion,true);
    const merged=new Map([...found.values(),...branches].map(point=>[point.id,point]));
    const preferred=[...new Set([...branches.map(point=>point.id),...merged.keys()])].map(id=>merged.get(id));
    return decide(mention,preferred);
  }
  return result;
}
