import { check } from './store.mjs';
export const maxImageBytes = 50 * 1024 * 1024;
export const imageTypes = new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.webp','image/webp'],['.gif','image/gif'],['.avif','image/avif']]);
// 只识别图片容器与尺寸，不在服务端执行或渲染用户内容。
export function inspectImage(b) {
  let mime, width, height;
  if (b.length >= 33 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && b.toString('ascii',12,16)==='IHDR') { mime='image/png'; width=b.readUInt32BE(16); height=b.readUInt32BE(20); }
  else if (b.length >= 13 && ['GIF87a','GIF89a'].includes(b.toString('ascii',0,6))) { mime='image/gif'; width=b.readUInt16LE(6); height=b.readUInt16LE(8); }
  else if (b.length >= 12 && b[0]===255 && b[1]===216) {
    mime='image/jpeg'; let i=2;
    while(i+4<=b.length){if(b[i++]!==255)break;while(i<b.length&&b[i]===255)i++;const marker=b[i++];if(marker===0xd9||marker===0xda)break;if(marker===1||marker>=0xd0&&marker<=0xd7)continue;const n=b.readUInt16BE(i);if(n<2||i+n>b.length)break;if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)&&n>=7){height=b.readUInt16BE(i+3);width=b.readUInt16BE(i+5);break}i+=n;}
  } else if(b.length>=30&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP') {
    mime='image/webp';const kind=b.toString('ascii',12,16);
    if(kind==='VP8X'){width=1+b.readUIntLE(24,3);height=1+b.readUIntLE(27,3)}
    else if(kind==='VP8 '&&b[23]===0x9d&&b[24]===1&&b[25]===0x2a){width=b.readUInt16LE(26)&0x3fff;height=b.readUInt16LE(28)&0x3fff}
    else if(kind==='VP8L'&&b[20]===0x2f){const n=b.readUInt32LE(21);width=(n&0x3fff)+1;height=((n>>>14)&0x3fff)+1}
  } else if(b.length>=32&&b.toString('ascii',4,8)==='ftyp'&&/avif|avis/.test(b.toString('ascii',8,Math.min(b.readUInt32BE(0),128)))) {
    mime='image/avif';const pos=b.indexOf(Buffer.from('ispe'));if(pos>=4&&pos+16<=b.length){width=b.readUInt32BE(pos+8);height=b.readUInt32BE(pos+12)}
  }
  check(mime&&Number.isInteger(width)&&Number.isInteger(height)&&width>0&&height>0, '无法识别图片内容或尺寸，请使用完整的 PNG、JPG、WebP、GIF 或 AVIF 文件。',415);
  check(width<=20000&&height<=20000&&width*height<=100000000,'图片尺寸过大，请将单边控制在 20000 像素内，总像素不超过一亿。',413);
  return {mime,width,height};
}
