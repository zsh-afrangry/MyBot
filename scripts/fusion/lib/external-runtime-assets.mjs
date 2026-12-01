// Only the explicitly deployed Fusion connectors, never an entire user profile.
import fs from 'node:fs';
import path from 'node:path';

export const MEDIA_ROOT='/home/afrangry/.local/share/kurumi-media';
export const FLYCLAW_ROOT='/home/afrangry/.local/share/kurumi-fusion/FlyClaw';
export const CONNECTOR_ARTIFACTS=['media-python','media-speech-model','flyclaw'];

export function externalRuntimeAssets(config) {
  const entries=config?.plugins?.entries??{},assets=[],credentials=[];
  const media=entries['kurumi-media'];
  if(media?.enabled){
    const cfg=media.config?.bilibili;
    // The personal acceptance login must never enter production or its backup.
    if(cfg?.sessionPath!==MEDIA_ROOT+'/credentials/dedicated.json'
      ||cfg?.pythonPath!==MEDIA_ROOT+'/venv/bin/python'
      ||!/^[1-9]\d{0,19}$/u.test(cfg?.account??''))throw Error('Unrecognized dedicated media runtime assets');
    assets.push({kind:'media-python',version:'python3',source:MEDIA_ROOT+'/venv'});
    if(cfg.speechModelPath){
      if(cfg.speechModelPath!==MEDIA_ROOT+'/models/whisper-tiny')throw Error('Unrecognized media speech model');
      assets.push({kind:'media-speech-model',version:'whisper-tiny',source:cfg.speechModelPath});
    }
    credentials.push({source:cfg.sessionPath,backup:'config/bilibili-dedicated-session.json'});
  }
  const flight=entries['kurumi-flights'];
  if(flight?.enabled&&flight.config?.flyClawRoot){
    if(flight.config.flyClawRoot!==FLYCLAW_ROOT)throw Error('Unrecognized flight runtime assets');
    assets.push({kind:'flyclaw',version:'0.4.4',source:FLYCLAW_ROOT});
  }
  return {assets,credentials};
}

export function captureConnectorCredentials(plan,destination) {
  for(const {source,backup} of plan.credentials){
    const stat=fs.lstatSync(source);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||fs.realpathSync(source)!==source
      ||stat.size>65536||(stat.mode&0o077)!==0)throw Error('Unsafe dedicated connector credential file');
    const out=path.join(destination,backup);
    fs.mkdirSync(path.dirname(out),{recursive:true,mode:0o700});
    fs.copyFileSync(source,out,fs.constants.COPYFILE_EXCL);fs.chmodSync(out,0o600);
  }
}
