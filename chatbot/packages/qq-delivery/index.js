// Shared QQ transport, document delivery and receipts. Contracts: docs/21, docs/22, docs/32, docs/40.
import {sendDocument as uploadDocument, sendFile as uploadPrivateFile} from './files.js';
import {sendImage, sendImages, sendPayload} from './transport.js';
import {sendVoice} from './voice.js';
import {recordImageFeedback} from './image-feedback.js';

export {account, CHANNEL, ownerAuthorized, ownerTarget, token} from './config.js';
export {
  MAX_PRIVATE_FILE_BYTES,
  MAX_WORKSPACE_FILE_BYTES,
  OWNER_WORKSPACE_FILE_TYPES,
  PRIVATE_FILE_KINDS,
  qqFileUrl,
  readDocumentDeliveries,
  resolveControlledFile,
  sendDocument,
  sendFile,
  stageAttachment,
  stagePdf,
  stageWorkspaceImage,
  traceFile,
} from './files.js';
export {Ledger} from './ledger.js';
export {presentForQQ} from './presentation.js';
export {localImage, MAX_MEDIA_PER_PAYLOAD, onebot, sendImage, sendImages, sendPayload, sendSegments} from './transport.js';
export {IMAGE_TYPES, imageType, MAX_IMAGE_BYTES} from './image.js';
export {MAX_VOICE_BYTES, sendVoice, VOICE_TYPES, voiceDeliveryPrefix} from './voice.js';
export {splitForQQ} from './vendor/md-to-plain.js';
export {findSticker, formatStickerList, loadStickerStore} from './vendor/sticker-lib.js';

// cfg is a getter so each send uses the current runtime config.
export function createQqDelivery(cfg) {
  return {
    sendDocument: ({to, documentId, key, signal}) => uploadDocument({cfg: cfg(), to, documentId, key, signal}),
    sendFile: options => uploadPrivateFile({...options, cfg: cfg()}),
    sendText: ({to, text, key, signal}) => sendPayload({cfg: cfg(), to, text, key, signal}),
    sendImage: options => sendImage({...options, cfg: cfg()}),
    sendImages: options => sendImages({...options, cfg: cfg()}),
    sendVoice: options => sendVoice({...options, cfg: cfg()}),
    recordImageFeedback: options => recordImageFeedback(cfg(), options),
  };
}
