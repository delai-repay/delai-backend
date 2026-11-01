const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const root=fs.realpathSync(process.cwd());
const digest=(bytes,binary=false)=>crypto.createHash('sha256').update(binary?bytes:bytes.toString('utf8').replace(/\r\n/g,'\n')).digest('hex');
function safe(relative){if(typeof relative!=='string'||path.isAbsolute(relative)||relative.split(/[\\/]/).some(s=>s==='..'||!s))throw new Error('Invalid update path.');const target=path.resolve(root,relative);if(!target.startsWith(root+path.sep))throw new Error('Invalid update scope.');let part=root;for(const name of path.relative(root,target).split(path.sep)){part=path.join(part,name);if(fs.existsSync(part)&&fs.lstatSync(part).isSymbolicLink())throw new Error('Update paths must not be symbolic links.');}return target;}
function atomic(target,bytes){fs.mkdirSync(path.dirname(target),{recursive:true});const temp=target+'.delai-'+crypto.randomUUID()+'.tmp';try{fs.writeFileSync(temp,bytes,{flag:'wx'});fs.renameSync(temp,target);}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}}
function main(){
 const rollback=process.argv.indexOf('--rollback');
 if(rollback>=0){
  const folder=path.resolve(process.argv[rollback+1]||'');const journal=JSON.parse(fs.readFileSync(path.join(folder,'journal.json'),'utf8'));
  if(journal.root!==root)throw new Error('This backup belongs to a different checkout.');
  for(const file of journal.files){const target=safe(file.target);if(fs.existsSync(target)){const hash=digest(fs.readFileSync(target),file.binary);if(hash!==file.after&&hash!==file.original)throw new Error('A file changed after installation: '+file.target+'. Keep it for review instead of overwriting it.');}}
  for(const file of [...journal.files].reverse()){const target=safe(file.target);if(file.original!==null)atomic(target,fs.readFileSync(path.join(folder,'original',file.target)));else if(fs.existsSync(target))fs.unlinkSync(target);}
  console.log('Local source backup restored. No database, deployment or Git history was changed.');return;
 }
 const manifest=JSON.parse(fs.readFileSync(safe('BETA_READINESS_MANIFEST.json'),'utf8'));
 if(JSON.parse(fs.readFileSync(safe('package.json'),'utf8')).name!==manifest.project)throw new Error('Open the correct project directory first.');
 for(const guard of manifest.guards){const target=safe(guard.target);if(!fs.existsSync(target))throw new Error('Required existing release file is missing: '+guard.target);if(guard.hash&&digest(fs.readFileSync(target),guard.binary)!==guard.hash)throw new Error('An existing submission guard changed: '+guard.target);}
 const planned=[];
 for(const file of manifest.files){const payload=fs.readFileSync(safe(file.payload));if(digest(payload,file.binary)!==file.after)throw new Error('Update payload failed its integrity check: '+file.target);const target=safe(file.target);const current=fs.existsSync(target)?fs.readFileSync(target):null;const hash=current===null?null:digest(current,file.binary);if(hash===file.after)continue;if(hash!==file.before)throw new Error('Source differs from the tested 3.6 baseline: '+file.target+'. No source files were changed.');planned.push({...file,bytes:payload,original:current});}
 if(process.argv.includes('--check')){console.log(manifest.project+': preflight passed; '+planned.length+' source files to apply.');return;}
 if(!planned.length){console.log(manifest.project+': beta readiness update already installed.');return;}
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'delai-beta-readiness-'));
 for(const file of planned)if(file.original!==null){const backup=path.join(folder,'original',file.target);fs.mkdirSync(path.dirname(backup),{recursive:true});fs.writeFileSync(backup,file.original);}
 const journal={root,project:manifest.project,files:planned.map(f=>({target:f.target,after:f.after,binary:!!f.binary,original:f.original===null?null:digest(f.original,f.binary)}))};fs.writeFileSync(path.join(folder,'journal.json'),JSON.stringify(journal,null,2));
 const written=[];
 try{for(const file of planned){atomic(safe(file.target),file.bytes);written.push(file);}}
 catch(error){let restored=true;for(const file of written.reverse()){try{if(file.original===null)fs.unlinkSync(safe(file.target));else atomic(safe(file.target),file.original);}catch{restored=false;}}throw new Error('Installation stopped: '+error.message+'. '+(restored?'Source writes were rolled back.':'Some files need recovery from the backup.')+' Backup: '+folder);}
 console.log(manifest.project+': beta readiness source installed.');console.log('Source backup: '+folder);console.log('No SQL, live claim, approval, job, email, payment, commit or deployment was executed.');
}
try{main();}catch(error){console.error(error.message);process.exitCode=1;}
