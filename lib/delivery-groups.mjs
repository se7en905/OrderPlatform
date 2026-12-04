import { check } from './store.mjs';

// 来自已核对的麻将组图接口契约；通用渠道仍保留原来的两类数组格式。
const groups = [
  ['theme','wind','风牌'],['theme','dragon','龙牌'],['theme','bamboo','条牌'],
  ['theme','dots','筒牌'],['theme','characters','万牌'],['theme','joker','Joker'],
  ['theme','table_mat','桌垫'],['theme','flower','花牌',false],
  ['listing','solid_background','纯色底图'],['listing','lifestyle','效果图'],
].map(([category,key,label,required=true])=>({category,key,label,required,max:20}));
export function deliveryGroups(config={}) {
  return config.deliveryContract==='mahjong-v1'?groups.map(group=>({...group})):[];
}
export function deliveryCapacity(config={}) {
  const groups=deliveryGroups(config),maxImages=groups.length?groups.reduce((n,g)=>n+g.max,0):120;
  const maxImageBytes=(config.maxUploadMiB||50)*1024*1024;
  return {maxImages,maxImageBytes,maxStagedBytes:Math.max(500*1024*1024,groups.length?maxImages*maxImageBytes:0)};
}
export function validateGroup(config,category,key='') {
  const available=deliveryGroups(config);
  if(!available.length){check(!key,'该项目不使用细分类别。');return ''}
  check(available.some(group=>group.category===category&&group.key===key),'请为图片选择本项目对应的牌型或展示类别。');
  return key;
}
export function validateDeliveryGroups(config,files,{allowPartial=false}={}) {
  const available=deliveryGroups(config);
  for(const file of files)validateGroup(config,file.category,file.group_key||'');
  for(const group of available){const count=files.filter(file=>file.category===group.category&&file.group_key===group.key).length;check(count<=(group.max||20),`${group.label}最多20张。`);check(allowPartial||!group.required||count>0,`${group.label}图片是完整交付时的必需类别。`)}
}
export function resultImages(config,files,{allowPartial=false}={}) {
  validateDeliveryGroups(config,files,{allowPartial});
  const available=deliveryGroups(config);
  const categoryResult=category=>available.length?Object.fromEntries(available.filter(group=>group.category===category).map(group=>[group.key,files.filter(file=>file.category===category&&file.group_key===group.key).map(file=>file.remote_url)]).filter(([,urls])=>urls.length)):files.filter(file=>file.category===category).map(file=>file.remote_url);
  return {themeImages:categoryResult('theme'),listingImages:categoryResult('listing')};
}
