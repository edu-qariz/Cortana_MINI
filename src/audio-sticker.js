'use strict';

// WhatsApp "sound stickers" ship as a normal animated WebP sticker that also carries an
// uploaded Ogg/Opus AudioMessage. Baileys' generated protobuf (7.0.0-rc14) predates the
// feature, so the two extra wire fields are added here:
//
//   Message.audioStickerMessage   = 134  (FutureProofMessage{ message: { stickerMessage } })
//   StickerMessage.audioMessage   = 26   (AudioMessage)
//
// The numbers come from the community reverse-engineering that whatsmeow and
// wa-sticker-formatter use. If a future Baileys already defines a field it is left alone.

const crypto = require('crypto');
const baileys = require('@whiskeysockets/baileys');

const PATCHED = Symbol.for('cortana-mini.audioStickerPatch');
const AUDIO_STICKER_FIELD = 134;
const STICKER_AUDIO_FIELD = 26;

function readVarint(buf, pos) {
    let value = 0;
    let shift = 0;
    for (;;) {
        if (pos >= buf.length) throw new RangeError('truncated protobuf varint');
        const byte = buf[pos++];
        value += (byte & 0x7f) * 2 ** shift;
        if (byte < 0x80) return [value, pos];
        shift += 7;
        if (shift > 63) throw new RangeError('invalid protobuf varint');
    }
}

/** Last length-delimited `field` among the top-level fields in buf[start..end). */
function findField(buf, start, end, field) {
    let found;
    let pos = start;
    while (pos < end) {
        const [tag, afterTag] = readVarint(buf, pos);
        pos = afterTag;
        const wireType = tag % 8;
        if (wireType === 0) {
            pos = readVarint(buf, pos)[1];
        } else if (wireType === 1) {
            pos += 8;
        } else if (wireType === 5) {
            pos += 4;
        } else if (wireType === 2) {
            const [length, afterLength] = readVarint(buf, pos);
            pos = afterLength + length;
            if (Math.floor(tag / 8) === field) found = buf.subarray(afterLength, pos);
        } else {
            return undefined;
        }
    }
    return pos === end ? found : undefined;
}

function isMessageClass(value) {
    return typeof value === 'function'
        && ['encode', 'decode', 'fromObject', 'toObject'].every((method) => typeof value[method] === 'function');
}

/** Teaches a generated protobuf class about one extra length-delimited field. */
function addField(Outer, name, field, Inner) {
    const patched = Outer[PATCHED] || (Outer[PATCHED] = new Set());
    if (patched.has(name) || name in Outer.prototype) return;
    patched.add(name);
    Object.defineProperty(Outer.prototype, name, { value: null, writable: true, configurable: true });

    const { encode, decode, fromObject, toObject } = Outer;
    const tag = (field << 3) | 2;

    Outer.encode = function encodeField(message, writer) {
        const out = encode.call(this, message, writer);
        const value = message ? message[name] : null;
        if (value != null) Inner.encode(value, out.uint32(tag).fork()).ldelim();
        return out;
    };

    Outer.decode = function decodeField(reader, length, endGroup) {
        const bytes = reader instanceof Uint8Array;
        const buf = bytes ? reader : reader.buf;
        const start = bytes ? 0 : reader.pos;
        const end = length === undefined ? (bytes ? reader.length : reader.len) : start + length;
        const message = decode.call(this, reader, length, endGroup);
        if (endGroup === undefined) {
            const value = findField(buf, start, end, field);
            if (value) message[name] = Inner.decode(value);
        }
        return message;
    };

    Outer.fromObject = function fromObjectField(object) {
        const message = fromObject.call(this, object);
        const value = object ? object[name] : null;
        if (message !== object && value != null) message[name] = Inner.fromObject(value);
        return message;
    };

    Outer.toObject = function toObjectField(message, options) {
        const object = toObject.call(this, message, options);
        const value = message ? message[name] : null;
        if (value != null) object[name] = Inner.toObject(value, options);
        return object;
    };
}

function patchProto(root = baileys.proto) {
    const Message = root && root.Message;
    const classes = {
        Message,
        StickerMessage: Message && Message.StickerMessage,
        AudioMessage: Message && Message.AudioMessage,
        FutureProofMessage: Message && Message.FutureProofMessage,
    };
    for (const [key, value] of Object.entries(classes)) {
        if (!isMessageClass(value)) throw new Error(`audio-sticker patch: proto.Message.${key} is missing`);
    }
    addField(classes.StickerMessage, 'audioMessage', STICKER_AUDIO_FIELD, classes.AudioMessage);
    addField(classes.Message, 'audioStickerMessage', AUDIO_STICKER_FIELD, classes.FutureProofMessage);
}

/**
 * Uploads both halves and relays the audioStickerMessage envelope.
 * `parts` is what media.toAudioSticker() returns: sticker, audio, seconds, waveform.
 */
async function sendAudioSticker(sock, jid, parts, options = {}) {
    const { sticker, audio, seconds = 0, waveform } = parts || {};
    if (!Buffer.isBuffer(sticker) || !sticker.length) throw new Error('audio sticker needs a WebP buffer');
    if (typeof sock.waUploadToServer !== 'function') throw new Error('the socket cannot upload media');

    patchProto();
    const { prepareWAMessageMedia, generateWAMessageFromContent } = baileys;
    const upload = { upload: sock.waUploadToServer };

    const { stickerMessage } = await prepareWAMessageMedia(
        { sticker, isAnimated: true, width: 512, height: 512 },
        upload
    );
    const content = { ...stickerMessage, stickerSentTs: Date.now() };

    if (Buffer.isBuffer(audio) && audio.length) {
        const { audioMessage } = await prepareWAMessageMedia(
            {
                audio,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: false,
                seconds: Math.max(1, Math.min(30, Math.round(Number(seconds) || 1))),
                ...(Buffer.isBuffer(waveform) && waveform.length ? { waveform } : {}),
            },
            upload
        );
        content.audioMessage = audioMessage;
    }

    // Branding rides on the fake status quote, like every other outgoing media bubble.
    const quote = options.quoted;
    if (quote) {
        content.contextInfo = {
            ...(content.contextInfo || {}),
            participant: quote.key?.participant || quote.key?.remoteJid,
            stanzaId: quote.key?.id,
            quotedMessage: quote.message,
            remoteJid: quote.key?.remoteJid,
        };
    }

    const message = generateWAMessageFromContent(jid, {
        audioStickerMessage: { message: { stickerMessage: content } },
        messageContextInfo: { messageSecret: crypto.randomBytes(32) },
    }, { userJid: sock.user?.id });

    await sock.relayMessage(jid, message.message, { messageId: message.key.id });
    return message;
}

module.exports = {
    patchProto,
    sendAudioSticker,
    AUDIO_STICKER_FIELD,
    STICKER_AUDIO_FIELD,
};
