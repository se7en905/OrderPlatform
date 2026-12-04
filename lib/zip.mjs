import {crc32} from 'node:zlib';

const ZIP32_MAX=0xffffffff;

function unicodePath(name){
  if(!name.some(byte=>byte>=128))return Buffer.alloc(0);
  const extra=Buffer.alloc(9+name.length);
  extra.writeUInt16LE(0x7075);
  extra.writeUInt16LE(5+name.length,2);
  extra[4]=1;
  extra.writeUInt32LE(crc32(name),5);
  name.copy(extra,9);
  return extra;
}

function zip64Extra(values){
  if(!values.length)return Buffer.alloc(0);
  const extra=Buffer.alloc(4+8*values.length);
  extra.writeUInt16LE(1);
  extra.writeUInt16LE(extra.length-4,2);
  values.forEach((value,index)=>extra.writeBigUInt64LE(BigInt(value),4+8*index));
  return extra;
}

// 使用预先计算的 CRC，直接输出 ZIP 文件流。
export function planZip(entries){
  const records=[];
  const directory=[];
  let offset=0;
  let needsZip64=false;
  for(const entry of entries){
    const start=offset;
    const name=Buffer.from(entry.path);
    const unicode=unicodePath(name);
    const largeSize=entry.size>=ZIP32_MAX,largeOffset=start>=ZIP32_MAX;
    needsZip64=needsZip64||largeSize||largeOffset;
    const localExtra=Buffer.concat([zip64Extra(largeSize?[entry.size,entry.size]:[]),unicode]);
    const centralExtra=Buffer.concat([zip64Extra([...(largeSize?[entry.size,entry.size]:[]),...(largeOffset?[start]:[])]),unicode]);
    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(largeSize?45:20,4);
    local.writeUInt16LE(0x800,6);
    local.writeUInt16LE(33,12);
    local.writeUInt32LE(entry.crc??0,14);
    local.writeUInt32LE(largeSize?ZIP32_MAX:entry.size,18);
    local.writeUInt32LE(largeSize?ZIP32_MAX:entry.size,22);
    local.writeUInt16LE(name.length,26);
    local.writeUInt16LE(localExtra.length,28);
    records.push({entry,header:Buffer.concat([local,name,localExtra])});
    offset+=local.length+name.length+localExtra.length+entry.size;
    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(largeSize||largeOffset?45:20,4);
    local.copy(central,6,4,30);
    central.writeUInt16LE(largeSize||largeOffset?45:20,6);
    central.writeUInt16LE(centralExtra.length,30);
    central.writeUInt32LE(entry.directory?0x10:0,38);
    central.writeUInt32LE(largeOffset?ZIP32_MAX:start,42);
    directory.push(central,name,centralExtra);
  }
  const directoryStart=offset;
  for(const block of directory)offset+=block.length;
  const directorySize=offset-directoryStart;
  needsZip64=needsZip64||directoryStart>=ZIP32_MAX||directorySize>=ZIP32_MAX||entries.length>=0xffff;
  if(needsZip64){
    const end64=Buffer.alloc(56),locator=Buffer.alloc(20);
    end64.writeUInt32LE(0x06064b50);
    end64.writeBigUInt64LE(44n,4);
    end64.writeUInt16LE(45,12);end64.writeUInt16LE(45,14);
    end64.writeBigUInt64LE(BigInt(entries.length),24);end64.writeBigUInt64LE(BigInt(entries.length),32);
    end64.writeBigUInt64LE(BigInt(directorySize),40);end64.writeBigUInt64LE(BigInt(directoryStart),48);
    locator.writeUInt32LE(0x07064b50);locator.writeBigUInt64LE(BigInt(offset),8);locator.writeUInt32LE(1,16);
    directory.push(end64,locator);offset+=end64.length+locator.length;
  }
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Math.min(entries.length,0xffff),8);end.writeUInt16LE(Math.min(entries.length,0xffff),10);
  end.writeUInt32LE(Math.min(directorySize,ZIP32_MAX),12);end.writeUInt32LE(Math.min(directoryStart,ZIP32_MAX),16);
  directory.push(end);offset+=end.length;
  return {
    size:offset,
    async *open(read,validate){
      for(const {entry,header} of records){
        yield header;
        if(!entry.directory)yield* read(entry);
      }
      await validate();
      for(const block of directory)if(block.length)yield block;
    }
  };
}
