/**
 * Knight Bot - Sticker Pack Plugin
 *
 * Commands:
 *   .stickerpack <pack name>        - send a saved pack as a native WhatsApp sticker pack
 *   .stickerpackadd <pack name>     - start collecting stickers for a new pack
 *   .stickerpackdone                - finish and save the pack being created
 *   .stickerpackcancel              - abort the pack being created
 *   .stickerpacklist / .list        - list every saved pack (original names)
 *   .stickerpackremove <pack name>  - delete a saved pack (owner/sudo only)
 *
 * Native packs:
 *   - .stickerpack <name> relays a real StickerPackMessage so WhatsApp shows the
 *     "View sticker pack" card (not single stickers).
 *   - While creating a pack you can forward a real WhatsApp sticker pack and all
 *     of its stickers are imported at once.
 *
 * Storage (persistent across restarts):
 *   data/stickerpacks/index.json          - metadata map (lowercased name -> pack)
 *   data/stickerpacks/<packDir>/<n>.webp  - raw sticker files
 *
 * Reuses the existing Baileys socket, download helpers and the project's data/
 * storage convention. ZIP packing/unpacking is done in-process (no new deps).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const sharp = require('sharp');
const { addExif } = require('../lib/sticker');

const baileys = require('@whiskeysockets/baileys');
const {
    downloadMediaMessage,
    downloadContentFromMessage,
    toBuffer,
    getMediaKeys,
    generateMessageID
} = baileys;

// ---------------------------------------------------------------------------
// Baileys does not know the "sticker-pack" media types out of the box, so the
// HKDF key names and CDN paths must be registered before uploading/downloading.
// The exported maps are plain (mutable) objects - patching them keeps the bot
// lightweight and touches no other file.
// ---------------------------------------------------------------------------
try {
    if (baileys.MEDIA_PATH_MAP) {
        baileys.MEDIA_PATH_MAP['sticker-pack'] = '/mms/sticker-pack';
        baileys.MEDIA_PATH_MAP['thumbnail-sticker-pack'] = '/mms/thumbnail-sticker-pack';
    }
    if (baileys.MEDIA_HKDF_KEY_MAPPING) {
        baileys.MEDIA_HKDF_KEY_MAPPING['sticker-pack'] = 'Sticker Pack';
        baileys.MEDIA_HKDF_KEY_MAPPING['thumbnail-sticker-pack'] = 'Sticker Pack Thumbnail';
    }
} catch (e) {
    console.error('[stickerpack] Could not register sticker-pack media types:', e.message);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, '..', 'data', 'stickerpacks');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');

// Command prefixes (kept in one place so slicing stays correct)
const CMD = {
    send: '.stickerpack',
    add: '.stickerpackadd',
    done: '.stickerpackdone',
    cancel: '.stickerpackcancel',
    remove: '.stickerpackremove'
};

const PACK_PUBLISHER = 'Knight Bot';
const MAX_STICKERS = 100;

// How long an add session stays alive without activity
const SESSION_TTL = 30 * 60 * 1000; // 30 minutes

// In-memory add sessions: senderId -> { name, chatId, stickers: [Buffer], startedAt }
const addSessions = new Map();

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------
function ensureDataDir() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (e) {
        console.error('[stickerpack] Cannot create data dir:', e.message);
    }
}

function loadIndex() {
    ensureDataDir();
    try {
        if (!fs.existsSync(INDEX_FILE)) return {};
        const parsed = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        console.error('[stickerpack] Failed to read index:', e.message);
        return {};
    }
}

function saveIndex(index) {
    ensureDataDir();
    try {
        fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 2));
        return true;
    } catch (e) {
        console.error('[stickerpack] Failed to write index:', e.message);
        return false;
    }
}

// Case-insensitive key used for lookups / duplicate detection
function normalizeName(name) {
    return String(name || '').toLowerCase().trim();
}

// Deterministic, filesystem-safe folder for a pack name
function dirForName(name) {
    const norm = normalizeName(name);
    const slug = norm.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'pack';
    const hash = crypto.createHash('md5').update(norm).digest('hex').slice(0, 8);
    return `${slug}-${hash}`;
}

// Returns the stored pack entry (with its lookup key) or null
function findPack(name) {
    const key = normalizeName(name);
    if (!key) return null;
    const index = loadIndex();
    const entry = index[key];
    if (!entry || !entry.dir) return null;
    return { key, ...entry };
}

// Sticker files of a pack, ordered numerically
function listPackFiles(pack) {
    try {
        return fs.readdirSync(path.join(DATA_DIR, pack.dir))
            .filter(f => f.toLowerCase().endsWith('.webp'))
            .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    } catch (e) {
        return [];
    }
}

function reply(sock, chatId, message, text) {
    return sock.sendMessage(chatId, { text }, { quoted: message }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------
function getSession(senderId) {
    const session = addSessions.get(senderId);
    if (!session) return null;
    if (Date.now() - session.startedAt > SESSION_TTL) {
        addSessions.delete(senderId);
        return null;
    }
    return session;
}

// ---------------------------------------------------------------------------
// Minimal ZIP writer / reader (deflate) - avoids pulling in a zip dependency
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
    }
    return table;
})();

function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function makeZip(entries) {
    const now = new Date();
    const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
    const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;

    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const data = entry.data;
        const compressed = zlib.deflateRawSync(data, { level: 9 });
        const crc = crc32(data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);          // version needed
        local.writeUInt16LE(0, 6);           // flags
        local.writeUInt16LE(8, 8);           // method: deflate
        local.writeUInt16LE(dosTime, 10);
        local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressed.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);          // extra length
        localParts.push(local, nameBuf, compressed);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);             // version made by
        cd.writeUInt16LE(20, 6);             // version needed
        cd.writeUInt16LE(0, 8);              // flags
        cd.writeUInt16LE(8, 10);             // method
        cd.writeUInt16LE(dosTime, 12);
        cd.writeUInt16LE(dosDate, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(compressed.length, 20);
        cd.writeUInt32LE(data.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);             // extra length
        cd.writeUInt16LE(0, 32);             // comment length
        cd.writeUInt16LE(0, 34);             // disk number start
        cd.writeUInt16LE(0, 36);             // internal attrs
        cd.writeUInt32LE(0, 38);             // external attrs
        cd.writeUInt32LE(offset, 42);        // local header offset
        centralParts.push(cd, nameBuf);

        offset += local.length + nameBuf.length + compressed.length;
    }

    const centralBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralBuf, eocd]);
}

function readZip(buffer) {
    const entries = [];
    const minEocd = Math.max(0, buffer.length - 65557);
    let eocd = -1;
    for (let i = buffer.length - 22; i >= minEocd; i--) {
        if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return entries;

    const total = buffer.readUInt16LE(eocd + 10);
    let ptr = buffer.readUInt32LE(eocd + 16);

    for (let i = 0; i < total && ptr + 46 <= buffer.length; i++) {
        if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
        const method = buffer.readUInt16LE(ptr + 10);
        const compSize = buffer.readUInt32LE(ptr + 20);
        const nameLen = buffer.readUInt16LE(ptr + 28);
        const extraLen = buffer.readUInt16LE(ptr + 30);
        const commentLen = buffer.readUInt16LE(ptr + 32);
        const localOffset = buffer.readUInt32LE(ptr + 42);
        const name = buffer.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
        ptr += 46 + nameLen + extraLen + commentLen;

        if (name.endsWith('/')) continue; // directory entry
        if (localOffset + 30 > buffer.length) continue;

        const lNameLen = buffer.readUInt16LE(localOffset + 26);
        const lExtraLen = buffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + lNameLen + lExtraLen;
        const raw = buffer.slice(dataStart, dataStart + compSize);

        let data;
        try {
            data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
        } catch (e) {
            continue; // skip a corrupt entry rather than failing the whole pack
        }
        entries.push({ name, data });
    }

    return entries;
}

// ---------------------------------------------------------------------------
// Media encryption / upload (WhatsApp media pipeline)
// ---------------------------------------------------------------------------
// Encrypts a buffer with the WhatsApp scheme (HKDF -> AES-256-CBC + HMAC-SHA256)
// and uploads it through the socket's media uploader. A caller may pass a
// mediaKey so a second asset (the thumbnail) can share the pack's key.
async function encryptAndUpload(sock, buffer, mediaType, mediaKey) {
    const key = mediaKey || crypto.randomBytes(32);
    const { cipherKey, iv, macKey } = await getMediaKeys(key, mediaType);

    const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
    const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
    const mac = crypto.createHmac('sha256', macKey).update(iv).update(ciphertext).digest().slice(0, 10);
    const encBuffer = Buffer.concat([ciphertext, mac]);

    const fileSha256 = crypto.createHash('sha256').update(buffer).digest();
    const fileEncSha256 = crypto.createHash('sha256').update(encBuffer).digest();

    const tmpFile = path.join(os.tmpdir(), `sp-${mediaType}-${crypto.randomBytes(6).toString('hex')}`);
    await fs.promises.writeFile(tmpFile, encBuffer);

    let uploaded;
    try {
        uploaded = await sock.waUploadToServer(tmpFile, {
            mediaType,
            fileEncSha256B64: fileEncSha256.toString('base64'),
            timeoutMs: 120000
        });
    } finally {
        fs.promises.unlink(tmpFile).catch(() => {});
    }

    return {
        mediaKey: key,
        fileSha256,
        fileEncSha256,
        fileLength: buffer.length,
        directPath: uploaded.directPath,
        timestamp: uploaded.ts
    };
}

// ---------------------------------------------------------------------------
// 1. .stickerpack <pack name>  ->  send a native WhatsApp sticker pack
// ---------------------------------------------------------------------------
async function stickerPackCommand(sock, chatId, message, rawText = '') {
    const name = String(rawText).slice(CMD.send.length).trim();

    if (!name) {
        await reply(sock, chatId, message,
            `⚠️ Please provide a pack name.\n\nExample:\n${CMD.send} straight love`);
        return;
    }

    const pack = findPack(name);
    if (!pack) {
        await reply(sock, chatId, message,
            `❌ Sticker pack "*${name}*" was not found.\n\nUse ${'.stickerpacklist'} to see all saved packs.`);
        return;
    }

    const packDir = path.join(DATA_DIR, pack.dir);
    const files = listPackFiles(pack);
    if (!files.length) {
        await reply(sock, chatId, message,
            `❌ Sticker pack "*${pack.name}*" is empty or its files are missing.`);
        return;
    }

    const buffers = files.map(f => {
        try {
            return fs.readFileSync(path.join(packDir, f));
        } catch (e) {
            return null;
        }
    }).filter(Boolean);

    if (!buffers.length) {
        await reply(sock, chatId, message,
            `❌ Sticker pack "*${pack.name}*" is empty or its files are missing.`);
        return;
    }

    try {
        await sendNativePack(sock, chatId, pack.name, buffers);
    } catch (e) {
        console.error('[stickerpack] Native pack send failed:', e.message);
        // Keep the command useful even if the pack card cannot be relayed.
        await reply(sock, chatId, message,
            '⚠️ Could not send as a single sticker pack, sending the stickers individually.');
        for (const buffer of buffers) {
            try {
                await sock.sendMessage(chatId, { sticker: buffer });
                await new Promise(res => setTimeout(res, 250));
            } catch (err) {
                console.error('[stickerpack] Failed to send a sticker:', err.message);
            }
        }
    }
}

// Builds and relays a real StickerPackMessage ("View sticker pack" card)
async function sendNativePack(sock, chatId, packName, stickerBuffers) {
    const id = crypto.randomUUID();
    const stickers = [];

    for (const source of stickerBuffers.slice(0, MAX_STICKERS)) {
        let buffer = source;
        const isAnimated = source.includes(Buffer.from('ANIM'));
        if (!isAnimated) {
            try {
                // Per-sticker pack metadata (skipped for animated stickers so the
                // animation is not lost in the EXIF rewrite).
                buffer = await addExif(source, packName, PACK_PUBLISHER, [], {
                    'sticker-pack-id': id,
                    'is-from-user-created-pack': 1
                });
            } catch (e) {
                buffer = source;
            }
        }
        const fileName = `${crypto.createHash('sha256').update(buffer).digest('base64').replace(/\//g, '-')}.webp`;
        stickers.push({ buffer, fileName, isAnimated });
    }

    const trayIconFileName = `${id}.png`;
    const trayIcon = await sharp(stickers[0].buffer)
        .resize(64, 64, { fit: 'contain', background: '#00000000' })
        .png()
        .toBuffer();

    const thumbnail = await sharp(stickers[0].buffer)
        .resize(252, 252, { fit: 'contain', background: '#ffffff' })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 79 })
        .toBuffer();

    const stickerPackSize = trayIcon.length + stickers.reduce((total, s) => total + s.buffer.length, 0);

    const zipBuffer = makeZip([
        ...stickers.map(s => ({ name: s.fileName, data: s.buffer })),
        { name: trayIconFileName, data: trayIcon }
    ]);

    const uploaded = await encryptAndUpload(sock, zipBuffer, 'sticker-pack');
    const thumb = await encryptAndUpload(sock, thumbnail, 'thumbnail-sticker-pack', uploaded.mediaKey);

    const stickerPackMessage = {
        stickerPackId: id,
        name: packName,
        publisher: PACK_PUBLISHER,
        stickers: stickers.map(s => ({
            fileName: s.fileName,
            isAnimated: s.isAnimated,
            emojis: [],
            accessibilityLabel: '',
            isLottie: false,
            mimetype: 'image/webp'
        })),
        fileLength: uploaded.fileLength,
        fileSha256: uploaded.fileSha256,
        fileEncSha256: uploaded.fileEncSha256,
        mediaKey: uploaded.mediaKey,
        directPath: uploaded.directPath,
        mediaKeyTimestamp: uploaded.timestamp || Math.floor(Date.now() / 1000),
        trayIconFileName,
        thumbnailDirectPath: thumb.directPath,
        thumbnailSha256: thumb.fileSha256,
        thumbnailEncSha256: thumb.fileEncSha256,
        thumbnailHeight: 252,
        thumbnailWidth: 252,
        stickerPackSize,
        stickerPackOrigin: 2 // USER_CREATED
    };

    // Baileys' getMediaType() has no `stickerPackMessage` case, so the pack is
    // classified as plain text. WhatsApp needs the media/sticker_pack
    // classification to render the pack inside groups. Direct chats already
    // render it, so the override is applied to groups only to avoid regressions.
    const isGroup = typeof chatId === 'string' && chatId.endsWith('@g.us');
    await sock.relayMessage(chatId, { stickerPackMessage }, {
        messageId: generateMessageID(),
        ...(isGroup ? { additionalAttributes: { type: 'media', mediatype: 'sticker_pack' } } : {})
    });
}

// ---------------------------------------------------------------------------
// 2. .stickerpackadd <pack name>  ->  start a new pack
// ---------------------------------------------------------------------------
async function stickerPackAddCommand(sock, chatId, message, rawText = '', senderId) {
    const name = String(rawText).slice(CMD.add.length).trim();

    if (!name) {
        await reply(sock, chatId, message,
            `⚠️ Please provide a name for the new pack.\n\nExample:\n${CMD.add} straight love`);
        return;
    }

    if (findPack(name)) {
        await reply(sock, chatId, message,
            `❌ A sticker pack named "*${name}*" already exists.\nRemove it first with ${CMD.remove} ${name}.`);
        return;
    }

    addSessions.set(senderId, {
        name,
        chatId,
        stickers: [],
        startedAt: Date.now()
    });

    await reply(sock, chatId, message,
        `📦 Creating sticker pack: *${name}*\n\n` +
        `Send me stickers one by one, or forward a whole WhatsApp sticker pack.\n\n` +
        `✅ Finish & save: ${CMD.done}\n` +
        `🛑 Cancel: ${CMD.cancel}`);
}

// ---------------------------------------------------------------------------
// 3. .stickerpackdone  ->  save the collected pack
// ---------------------------------------------------------------------------
async function stickerPackDoneCommand(sock, chatId, message, senderId) {
    const session = getSession(senderId);
    if (!session) {
        await reply(sock, chatId, message,
            `⚠️ You don't have a pack in progress.\nStart one with ${CMD.add} <pack name>.`);
        return;
    }

    if (!session.stickers.length) {
        await reply(sock, chatId, message,
            `⚠️ No stickers collected yet. Send me at least one sticker, then use ${CMD.done}.`);
        return; // keep the session open so the user can add stickers
    }

    // Guard against a pack created in the meantime
    if (findPack(session.name)) {
        addSessions.delete(senderId);
        await reply(sock, chatId, message,
            `❌ A pack named "*${session.name}*" already exists. Creation cancelled.`);
        return;
    }

    const dir = dirForName(session.name);
    const packDir = path.join(DATA_DIR, dir);

    let saved = 0;
    try {
        fs.mkdirSync(packDir, { recursive: true });
        session.stickers.forEach((buffer, i) => {
            try {
                fs.writeFileSync(path.join(packDir, `${i}.webp`), buffer);
                saved++;
            } catch (e) {
                console.error('[stickerpack] Failed to write sticker:', e.message);
            }
        });
    } catch (e) {
        console.error('[stickerpack] Failed to create pack dir:', e.message);
    }

    if (!saved) {
        await reply(sock, chatId, message, '❌ Failed to save the stickers. Please try again.');
        return;
    }

    const index = loadIndex();
    index[normalizeName(session.name)] = {
        name: session.name,      // original name exactly as the user typed it
        dir,
        count: saved,
        createdBy: senderId,
        createdAt: Date.now()
    };
    saveIndex(index);

    addSessions.delete(senderId);

    await reply(sock, chatId, message,
        `✅ Sticker pack *${session.name}* saved with ${saved} sticker${saved === 1 ? '' : 's'}.\n\n` +
        `Send it anytime with: ${CMD.send} ${session.name}`);
}

// ---------------------------------------------------------------------------
// 4. .stickerpackcancel  ->  abort the current session
// ---------------------------------------------------------------------------
async function stickerPackCancelCommand(sock, chatId, message, senderId) {
    const session = getSession(senderId);
    if (!session) {
        await reply(sock, chatId, message, '⚠️ You don\'t have a pack in progress.');
        return;
    }
    addSessions.delete(senderId);
    await reply(sock, chatId, message, `🛑 Cancelled creation of "*${session.name}*".`);
}

// ---------------------------------------------------------------------------
// 5. .stickerpacklist / .list  ->  show every saved pack
// ---------------------------------------------------------------------------
async function stickerPackListCommand(sock, chatId, message) {
    const index = loadIndex();
    const entries = Object.values(index)
        .filter(e => e && e.name)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    if (!entries.length) {
        await reply(sock, chatId, message,
            'Available Sticker Packs:\n\n_(no sticker packs saved yet)_');
        return;
    }

    let text = 'Available Sticker Packs:\n\n';
    entries.forEach((entry, i) => {
        text += `${i + 1}. ${entry.name}\n`;
    });

    await reply(sock, chatId, message, text.trimEnd());
}

// ---------------------------------------------------------------------------
// 6. .stickerpackremove <pack name>  ->  delete (owner/sudo enforced in main.js)
// ---------------------------------------------------------------------------
async function stickerPackRemoveCommand(sock, chatId, message, rawText = '') {
    const name = String(rawText).slice(CMD.remove.length).trim();

    if (!name) {
        await reply(sock, chatId, message,
            `⚠️ Please provide the pack name to remove.\n\nExample:\n${CMD.remove} straight love`);
        return;
    }

    const pack = findPack(name);
    if (!pack) {
        await reply(sock, chatId, message, `❌ Sticker pack "*${name}*" was not found.`);
        return;
    }

    // Delete the sticker files
    try {
        fs.rmSync(path.join(DATA_DIR, pack.dir), { recursive: true, force: true });
    } catch (e) {
        console.error('[stickerpack] Failed to delete pack files:', e.message);
    }

    const index = loadIndex();
    delete index[pack.key];
    saveIndex(index);

    await reply(sock, chatId, message, `🗑️ Sticker pack *${pack.name}* removed.`);
}

// ---------------------------------------------------------------------------
// Capture hook: called from main.js for incoming messages.
// Returns true when the message was consumed (stickers were collected).
// ---------------------------------------------------------------------------
async function handleStickerPackCapture(sock, message, senderId) {
    const session = getSession(senderId);
    if (!session) return false;

    const content = message?.message;
    if (!content) return false;

    // A whole forwarded WhatsApp sticker pack -> import every sticker at once
    if (content.stickerPackMessage) {
        const pack = content.stickerPackMessage;
        try {
            const stream = await downloadContentFromMessage(
                { mediaKey: pack.mediaKey, directPath: pack.directPath, url: pack.url },
                'sticker-pack'
            );
            const zipBuffer = await toBuffer(stream);
            const stickers = readZip(zipBuffer)
                .filter(e => e.name.toLowerCase().endsWith('.webp'))
                .map(e => e.data);

            if (!stickers.length) throw new Error('pack archive had no stickers');

            for (const buffer of stickers) {
                if (session.stickers.length >= MAX_STICKERS) break;
                session.stickers.push(buffer);
            }
            session.startedAt = Date.now();

            await sock.sendMessage(message.key.remoteJid, {
                react: { text: '✅', key: message.key }
            }).catch(() => {});
        } catch (e) {
            console.error('[stickerpack] Pack import error:', e.message);
            await reply(sock, message.key.remoteJid, message,
                '⚠️ Could not read that sticker pack. Please try forwarding it again.');
        }
        return true; // we own this pack message
    }

    // A single sticker -> collect it
    if (content.stickerMessage) {
        try {
            const buffer = await downloadMediaMessage(message, 'buffer', {}, {
                logger: undefined,
                reuploadRequest: sock.updateMediaMessage
            });

            if (!buffer) return false;
            if (session.stickers.length >= MAX_STICKERS) return true;

            session.stickers.push(buffer);
            session.startedAt = Date.now();

            // Lightweight acknowledgement (no text spam)
            await sock.sendMessage(message.key.remoteJid, {
                react: { text: '✅', key: message.key }
            }).catch(() => {});

            return true;
        } catch (e) {
            console.error('[stickerpack] Capture error:', e.message);
            return true; // we own this sticker message
        }
    }

    return false;
}

module.exports = {
    stickerPackCommand,
    stickerPackAddCommand,
    stickerPackDoneCommand,
    stickerPackCancelCommand,
    stickerPackListCommand,
    stickerPackRemoveCommand,
    handleStickerPackCapture
};
