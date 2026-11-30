'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const config = require('./config');

function tempPath(extension) {
    const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${extension}`;
    return path.join(config.paths.tmp, name);
}

function runFfmpeg(args, timeoutMs = 90_000) {
    return new Promise((resolve, reject) => {
        const child = spawn(ffmpegPath, args, { windowsHide: true });
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('media conversion timed out'));
        }, timeoutMs);
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
            if (stderr.length > 8000) stderr = stderr.slice(-8000);
        });
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(stderr);
            else reject(new Error(`ffmpeg exited with ${code}: ${stderr.split('\n').slice(-3).join(' ')}`));
        });
    });
}

async function withTempFiles(jobs, fn) {
    const created = [];
    try {
        return await fn(jobs);
    } finally {
        for (const file of created) {
            try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
        }
    }
}

async function toSticker(buffer) {
    const input = tempPath('input');
    const output = tempPath('webp');
    fs.writeFileSync(input, buffer);
    try {
        await runFfmpeg([
            '-y', '-i', input,
            '-t', '6',
            '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
            '-c:v', 'libwebp', '-lossless', '0', '-q:v', '72',
            '-preset', 'default', '-an', '-vsync', '0',
            output,
        ]);
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(input, { force: true });
        fs.rmSync(output, { force: true });
    }
}

const AUDIO_STICKER_MAX_SECONDS = 10;
const AUDIO_STICKER_MAX_BYTES = 1024 * 1024;

function ffmpegSeconds(stderr) {
    const matches = [...String(stderr || '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
    if (!matches.length) return 0;
    const [, hours, minutes, seconds] = matches[matches.length - 1];
    return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

/** WhatsApp expects a 64-byte waveform on the embedded Opus track. */
function waveformOf(buffer, length = 64) {
    const waveform = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
        const byte = buffer.length ? buffer[(i * 19 + 7) % buffer.length] : i * 11;
        waveform[i] = 18 + (byte % 76);
    }
    return waveform;
}

/**
 * Turns a video into the two halves of a WhatsApp sound sticker: an animated
 * 512px WebP (max 10s, under 1 MB) and a mono 16 kHz Ogg/Opus track clipped to
 * the same length. `audio` is null when the video has no sound.
 */
async function toAudioSticker(buffer, options = {}) {
    const maxSeconds = Math.min(
        AUDIO_STICKER_MAX_SECONDS,
        Math.max(1, Number(options.maxSeconds) || AUDIO_STICKER_MAX_SECONDS)
    );
    const input = tempPath('input');
    const stickerOut = tempPath('webp');
    const audioOut = tempPath('ogg');
    fs.writeFileSync(input, buffer);
    try {
        let sticker = null;
        // Quality then frame rate drop until WhatsApp's 1 MB sticker ceiling is met.
        for (const [fps, quality] of [[12, 55], [9, 35]]) {
            await runFfmpeg([
                '-y', '-i', input,
                '-t', String(maxSeconds),
                '-vf', `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1`,
                '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(quality),
                '-compression_level', '4', '-preset', 'default', '-loop', '0',
                '-an', '-vsync', '0', stickerOut,
            ]);
            sticker = fs.readFileSync(stickerOut);
            if (sticker.length <= AUDIO_STICKER_MAX_BYTES) break;
        }

        let audio = null;
        let seconds = 0;
        try {
            const stderr = await runFfmpeg([
                '-y', '-i', input,
                '-t', String(maxSeconds), '-vn', '-map', '0:a:0',
                '-c:a', 'libopus', '-b:a', '32k', '-ar', '16000', '-ac', '1',
                '-application', 'voip', '-avoid_negative_ts', 'make_zero',
                '-f', 'ogg', audioOut,
            ]);
            audio = fs.readFileSync(audioOut);
            seconds = Math.min(maxSeconds, ffmpegSeconds(stderr) || maxSeconds);
        } catch {
            // A silent video still makes a usable animated sticker.
            audio = null;
        }

        return { sticker, audio, seconds, waveform: audio ? waveformOf(audio) : null, width: 512, height: 512 };
    } finally {
        for (const file of [input, stickerOut, audioOut]) {
            try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
        }
    }
}

async function toImage(buffer) {
    const input = tempPath('input');
    const output = tempPath('png');
    fs.writeFileSync(input, buffer);
    try {
        await runFfmpeg(['-y', '-i', input, '-frames:v', '1', output]);
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(input, { force: true });
        fs.rmSync(output, { force: true });
    }
}

async function toMp3(buffer) {
    const input = tempPath('input');
    const output = tempPath('mp3');
    fs.writeFileSync(input, buffer);
    try {
        await runFfmpeg(['-y', '-i', input, '-vn', '-c:a', 'libmp3lame', '-q:a', '4', output]);
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(input, { force: true });
        fs.rmSync(output, { force: true });
    }
}

async function changeTempo(buffer, rate) {
    const input = tempPath('input');
    const output = tempPath('mp3');
    fs.writeFileSync(input, buffer);
    const clamped = Math.min(2, Math.max(0.5, rate));
    try {
        await runFfmpeg(['-y', '-i', input, '-filter:a', `atempo=${clamped}`, '-vn', '-c:a', 'libmp3lame', '-q:a', '4', output]);
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(input, { force: true });
        fs.rmSync(output, { force: true });
    }
}

async function uploadCatbox(buffer, filename = 'cortana-mini.bin') {
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('fileToUpload', new Blob([buffer]), filename);
    const response = await fetch('https://catbox.moe/user/api.php', {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(60_000),
    });
    const text = (await response.text()).trim();
    if (!response.ok || !/^https:\/\//i.test(text)) throw new Error(text || 'upload rejected');
    return text;
}

function cleanupTmp(maxAgeMs = 15 * 60_000) {
    try {
        const now = Date.now();
        for (const entry of fs.readdirSync(config.paths.tmp)) {
            const file = path.join(config.paths.tmp, entry);
            try {
                const stat = fs.statSync(file);
                if (now - stat.mtimeMs > maxAgeMs) fs.rmSync(file, { force: true });
            } catch { /* file may disappear mid-scan */ }
        }
    } catch { /* tmp cleanup is best effort */ }
}

module.exports = {
    tempPath,
    runFfmpeg,
    toSticker,
    toAudioSticker,
    toImage,
    toMp3,
    changeTempo,
    uploadCatbox,
    cleanupTmp,
};
