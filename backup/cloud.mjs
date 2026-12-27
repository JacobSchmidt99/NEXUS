import {save} from './daily.mjs';

const token=process.env.NEXUS_BACKUP_TOKEN?.trim()??'';
const keyHex=process.env.NEXUS_BACKUP_KEY?.trim()??'';
const folder=process.env.NEXUS_BACKUP_DIR?.trim()||'archives';
if(!/^nxb_[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{64}$/.test(keyHex)){
  console.error('Set NEXUS_BACKUP_TOKEN and NEXUS_BACKUP_KEY. No archive written.');
  process.exit(1);
}
try{
  console.log(await save(folder,token,Buffer.from(keyHex,'hex')));
}catch{
  console.error('Cloud backup failed. Previous archives unchanged.');
  process.exit(1);
}
