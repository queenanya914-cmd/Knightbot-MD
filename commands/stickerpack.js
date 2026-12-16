/**
 * Knight Bot - Sticker Pack Plugin
 *
 * Commands:
 *   .stickerpack <pack name>        - send every sticker in a saved pack
 *   .stickerpackadd <pack name>     - start collecting stickers for a new pack
 *   .stickerpackdone                - finish and save the pack being created
 *   .stickerpackcancel              - abort the pack being created
 *   .stickerpacklist / .list        - list every saved pack (original names)
 *   .stickerpackremove <pack name>  - delete a saved pack (owner/sudo only)
 *
 * Storage (persistent across restarts):
 *   data/stickerpacks/index.json          - metadata map (lowercased name -> pack)
 *   data/stickerpacks/<packDir>/<n>.webp  - raw sticker files
 *
 * Reuses the existing Baileys socket, downloadMediaMessage and the project's
 * data/ storage convention. No extra dependencies.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');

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
// 1. .stickerpack <pack name>  ->  send all stickers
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
    let files = [];
    try {
        files = fs.readdirSync(packDir)
            .filter(f => f.toLowerCase().endsWith('.webp'))
            .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    } catch (e) {
        files = [];
    }

    if (!files.length) {
        await reply(sock, chatId, message,
            `❌ Sticker pack "*${pack.name}*" is empty or its files are missing.`);
        return;
    }

    // Send each sticker directly - no menus, no buttons
    for (const file of files) {
        try {
            const buffer = fs.readFileSync(path.join(packDir, file));
            await sock.sendMessage(chatId, { sticker: buffer });
            await new Promise(res => setTimeout(res, 250));
        } catch (e) {
            console.error(`[stickerpack] Failed to send ${file}:`, e.message);
        }
    }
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
        `Send me the stickers one by one. I'll collect every sticker you send.\n\n` +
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
// Returns true when the message was consumed (a sticker was collected).
// ---------------------------------------------------------------------------
async function handleStickerPackCapture(sock, message, senderId) {
    const session = getSession(senderId);
    if (!session) return false;
    if (!message?.message?.stickerMessage) return false;

    try {
        const buffer = await downloadMediaMessage(message, 'buffer', {}, {
            logger: undefined,
            reuploadRequest: sock.updateMediaMessage
        });

        if (!buffer) return false;

        session.stickers.push(buffer);
        session.startedAt = Date.now(); // refresh TTL on activity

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

module.exports = {
    stickerPackCommand,
    stickerPackAddCommand,
    stickerPackDoneCommand,
    stickerPackCancelCommand,
    stickerPackListCommand,
    stickerPackRemoveCommand,
    handleStickerPackCapture
};
